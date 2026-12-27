const express = require("express");
const path = require("path");
require("dotenv").config();

const app = express();
const PORT = Number(process.env.PORT) || 3000;
const NETEX_CACHE_FILE = process.env.NETEX_CACHE_FILE || path.join(__dirname, "netex-cache.zip");

const netexKey = process.env.TRAFIKLAB_NETEX_KEY;
const siriKey = process.env.TRAFIKLAB_SIRI_KEY;
const fs = require("fs");
const zlib = require("zlib");
const { buildStaticData } = require("./netex-build.js");

// Trafiklab Bronze limits: NeTEx 65 downloads/month, SIRI 30,000 requests/month.
// So: keep NeTEx on disk (survives restarts), cache SIRI for a while, and back off after errors.
// Bus positions: refresh every N seconds (default 10, minimum 2). Each refresh = 1 request of your monthly SIRI quota.
const SIRI_SECONDS = Math.max(2, Number(process.env.SIRI_CACHE_SECONDS || 10));
// Delays / next stop feed: refresh every N seconds (default 20, minimum 10). Also 1 request of the SIRI quota each.
const ET_SECONDS = Math.max(10, Number(process.env.SIRI_ET_SECONDS || 20));
const ET_CACHE_MS = (ET_SECONDS * 1000) - 500;
const SIRI_CACHE_MS = (SIRI_SECONDS * 1000) - 500; // a bit shorter than the page's poll so every poll gets fresh data
// How long a downloaded NeTEx file is reused. Free hosts wipe the disk now and then, so they can set a longer time.
const NETEX_CACHE_MS = Math.max(1, Number(process.env.NETEX_CACHE_HOURS) || 24) * 60 * 60 * 1000;
const ERROR_BACKOFF_MS = 60 * 1000;
const SIRI_VEHICLES_URL = `https://opendata.samtrafiken.se/siri/orebro/VehicleMonitoring.xml?key=${siriKey}`;
const SIRI_ESTIMATED_URL = `https://opendata.samtrafiken.se/siri/orebro/EstimatedTimetable.xml?key=${siriKey}`;
const feedCache = new Map();
const upstreamCalls = {};

// Sends text data gzipped when the browser supports it (the SIRI feeds are large XML files).
// The compressed copy is remembered per data buffer, so each feed update is compressed only once.
const gzMemo = new WeakMap();
function sendCompressed(res, type, buf) {
  res.type(type);
  const accepts = /\bgzip\b/.test(String((res.req && res.req.headers && res.req.headers["accept-encoding"]) || ""));
  if (!accepts || buf.length < 1024) return res.send(buf);
  let gz = gzMemo.get(buf);
  if (!gz) { gz = zlib.gzipSync(buf); gzMemo.set(buf, gz); }
  res.set({ "Content-Encoding": "gzip", Vary: "Accept-Encoding" });
  return res.send(gz);
}

// Returns the (cached) upstream data as a Buffer. Shared by every route.
async function getCached(url, cacheKey, maxAgeMs, diskFile) {
  let c = feedCache.get(cacheKey);
  if (!c) {
    c = { data: null, fetchedAt: 0, failedAt: 0, request: null };
    if (diskFile && fs.existsSync(diskFile)) {
      c.data = fs.readFileSync(diskFile);
      c.fetchedAt = fs.statSync(diskFile).mtimeMs;
    }
    feedCache.set(cacheKey, c);
  }

  const now = Date.now();
  if (c.data && now - c.fetchedAt < maxAgeMs) return c;

  // Recently failed (e.g. quota exceeded): do not hammer the API, serve old data if we have any
  if (now - c.failedAt < ERROR_BACKOFF_MS) {
    if (c.data) return c;
    throw new Error("upstream failed recently, waiting before retrying");
  }

  if (!c.request) {
    upstreamCalls[cacheKey] = (upstreamCalls[cacheKey] || 0) + 1;
    console.log(`[trafiklab] upstream request #${upstreamCalls[cacheKey]} for ${cacheKey}`);
    c.request = fetch(url, { headers: { Accept: "*/*", "Accept-Encoding": "gzip, deflate" } })
      .then(async response => {
        if (!response.ok) throw new Error(`Upstream HTTP ${response.status}`);
        const data = Buffer.from(await response.arrayBuffer());
        c.data = data;
        c.fetchedAt = Date.now();
        c.failedAt = 0;
        if (diskFile) fs.writeFileSync(diskFile, data);
      })
      .catch(err => { c.failedAt = Date.now(); console.error(`[trafiklab] ${cacheKey}: ${err.message}`); })
      .finally(() => { c.request = null; });
  }

  await c.request;
  if (c.data) return c;
  throw new Error("no data available from upstream");
}

async function getFeed(url, res, type, cacheKey, maxAgeMs, diskFile) {
  const c = await getCached(url, cacheKey, maxAgeMs, diskFile);
  return sendCompressed(res, type, c.data);
}

// The timetable/stops/route lines are boiled down ONCE here (about 1 MB gzipped), so visitors
// do not have to download and parse 70 MB of XML in their browser.
let staticBuilt = null; // { fromFetchedAt, gz }
let staticBuilding = null;
async function getStaticData() {
  const url = `https://opendata.samtrafiken.se/netex/orebro/orebro.zip?key=${netexKey}`;
  const c = await getCached(url, "netex-static", NETEX_CACHE_MS, NETEX_CACHE_FILE);
  if (staticBuilt && staticBuilt.fromFetchedAt === c.fetchedAt) return staticBuilt.gz;
  if (!staticBuilding) {
    staticBuilding = Promise.resolve().then(() => {
      const started = Date.now();
      const gz = zlib.gzipSync(JSON.stringify(buildStaticData(c.data)));
      console.log(`[static] built timetable data in ${Date.now() - started} ms (${Math.round(gz.length / 1024)} KB gzipped)`);
      staticBuilt = { fromFetchedAt: c.fetchedAt, gz };
      return gz;
    }).finally(() => { staticBuilding = null; });
  }
  return staticBuilding;
}

app.get("/api/static-data", (req, res) => {
  if (!netexKey) return res.status(500).send("TRAFIKLAB_NETEX_KEY is not configured");
  getStaticData()
    .then(gz => {
      res.set({ "Content-Type": "application/json", "Content-Encoding": "gzip", "Cache-Control": "public, max-age=3600" });
      res.send(gz);
    })
    .catch(err => res.status(502).send(`Could not prepare NeTEx data: ${err.message}`));
});

// SIRI EstimatedTimetable = delays / expected times. Cached longer to save quota.
// Tiny address for an uptime pinger (keeps a free host awake). Does not touch the Trafiklab quota.
app.get("/health", (req, res) => res.type("text/plain").send("ok"));

app.get("/api/config", (req, res) => res.json({ pollMs: SIRI_SECONDS * 1000, etPollMs: ET_SECONDS * 1000 }));

app.get("/api/siri-estimated", (req, res) => {
  if (!siriKey) return res.status(500).send("TRAFIKLAB_SIRI_KEY is not configured");

  const url = SIRI_ESTIMATED_URL;
  getFeed(url, res, "application/xml", "siri-estimated", ET_CACHE_MS)
    .catch(err => res.status(502).send(`Trafiklab SIRI ET request failed: ${err.message}`));
});

app.get("/api/siri-vehicles", (req, res) => {
  if (!siriKey) return res.status(500).send("TRAFIKLAB_SIRI_KEY is not configured");

  const url = SIRI_VEHICLES_URL;
  getFeed(url, res, "application/xml", "siri-vehicles", SIRI_CACHE_MS)
    .catch(err => res.status(502).send(`Trafiklab SIRI request failed: ${err.message}`));
});

// Only expose the front-end files. Never serve "." because that would leak .env (API keys) and server.js.
const fileCache = new Map();
function readPublic(name) {
  const file = path.join(__dirname, name);
  const mtime = fs.statSync(file).mtimeMs; // re-read when the file changes
  let c = fileCache.get(name);
  if (!c || c.mtime !== mtime) { c = { mtime, buf: fs.readFileSync(file) }; fileCache.set(name, c); }
  return c.buf;
}
const textFiles = {
  "index.html": "text/html; charset=utf-8",
  "fleet-operators.json": "application/json",
  "manifest.webmanifest": "application/manifest+json",
  "sw.js": "application/javascript"
};
function serveText(name) {
  return (req, res) => {
    try {
      res.set("Cache-Control", name === "index.html" || name === "sw.js" ? "no-cache" : "public, max-age=3600");
      sendCompressed(res, textFiles[name], readPublic(name));
    } catch (err) {
      res.status(404).send("Not found");
    }
  };
}
Object.keys(textFiles).forEach(name => app.get("/" + name, serveText(name)));
app.get("/", serveText("index.html"));
["icon-192.png", "icon-512.png", "icon-maskable-512.png", "apple-touch-icon.png"].forEach(name =>
  app.get("/" + name, (req, res) => res.sendFile(path.join(__dirname, name), { maxAge: "1d" })));

app.listen(PORT, () => {
  console.log(`Running at http://localhost:${PORT}`);
  // Get everything ready before the first visitor asks, so the first page load is fast
  if (netexKey) getStaticData().catch(err => console.error(`[static] ${err.message}`));
  if (siriKey) {
    getCached(SIRI_VEHICLES_URL, "siri-vehicles", SIRI_CACHE_MS).catch(() => {});
    getCached(SIRI_ESTIMATED_URL, "siri-estimated", ET_CACHE_MS).catch(() => {});
  }
  console.log(`Bus positions refresh every ${SIRI_SECONDS}s = about ${Math.round(3600 / SIRI_SECONDS)} SIRI requests per hour while a page is open (Bronze limit: 30,000 per month)`);
  console.log(`Delays and next stops refresh every ${ET_SECONDS}s = about ${Math.round(3600 / ET_SECONDS)} more requests per hour`);
});
