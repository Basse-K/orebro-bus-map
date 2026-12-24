"use strict";
// Turns the Trafiklab NeTEx zip (about 70 MB of XML) into one small JSON object for the web page.
// No npm packages needed: a tiny ZIP reader (zlib) and a tiny XML reader are included below.
const zlib = require("zlib");

// ---------- ZIP ----------
function readZip(buf) {
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error("Not a zip file");
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  const entries = new Map();
  for (let k = 0; k < count; k++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) throw new Error("Broken zip directory");
    const method = buf.readUInt16LE(p + 10);
    const compressedSize = buf.readUInt32LE(p + 20);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const localOffset = buf.readUInt32LE(p + 42);
    const name = buf.toString("utf8", p + 46, p + 46 + nameLen);
    p += 46 + nameLen + extraLen + commentLen;
    entries.set(name, () => {
      const start = localOffset + 30 + buf.readUInt16LE(localOffset + 26) + buf.readUInt16LE(localOffset + 28);
      const raw = buf.subarray(start, start + compressedSize);
      return (method === 8 ? zlib.inflateRawSync(raw) : raw).toString("utf8");
    });
  }
  return entries;
}

// ---------- XML ----------
function decodeEntities(text) {
  if (!text.includes("&")) return text;
  return text.replace(/&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos);/g, (m, e) => {
    if (e[0] === "#") return String.fromCodePoint(e[1] === "x" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10));
    return { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" }[e];
  });
}

// Small tree: { name (without prefix), attrs, children, text }
function parseXml(text) {
  const root = { name: "#root", attrs: {}, children: [], text: "" };
  const stack = [root];
  const attrRe = /([^\s=]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  const n = text.length;
  let i = 0;
  while (i < n) {
    const lt = text.indexOf("<", i);
    if (lt < 0) break;
    const top = stack[stack.length - 1];
    if (lt > i) {
      const chunk = text.slice(i, lt);
      if (chunk.trim()) top.text += decodeEntities(chunk);
    }
    if (text.startsWith("<!--", lt)) { i = text.indexOf("-->", lt) + 3; continue; }
    if (text.startsWith("<?", lt)) { i = text.indexOf("?>", lt) + 2; continue; }
    if (text.startsWith("<![CDATA[", lt)) {
      const end = text.indexOf("]]>", lt);
      top.text += text.slice(lt + 9, end);
      i = end + 3;
      continue;
    }
    let gt = lt + 1;
    let quote = "";
    for (; gt < n; gt++) { // find the closing ">" (a ">" inside quotes does not count)
      const ch = text[gt];
      if (quote) { if (ch === quote) quote = ""; } else if (ch === '"' || ch === "'") quote = ch; else if (ch === ">") break;
    }
    const inner = text.slice(lt + 1, gt);
    if (inner[0] === "/") {
      if (stack.length > 1) stack.pop();
    } else {
      const selfClosing = inner.endsWith("/");
      const body = selfClosing ? inner.slice(0, -1) : inner;
      const space = body.search(/\s/);
      const rawName = space < 0 ? body : body.slice(0, space);
      const attrs = {};
      if (space >= 0) {
        attrRe.lastIndex = 0;
        let m;
        const attrText = body.slice(space);
        while ((m = attrRe.exec(attrText))) attrs[m[1].slice(m[1].indexOf(":") + 1)] = decodeEntities(m[2] ?? m[3] ?? "");
      }
      const node = { name: rawName.slice(rawName.indexOf(":") + 1), attrs, children: [], text: "" };
      top.children.push(node);
      if (!selfClosing) stack.push(node);
    }
    i = gt + 1;
  }
  return root;
}

function descendants(node, name, out = []) {
  for (const child of node.children) {
    if (child.name === name) out.push(child);
    descendants(child, name, out);
  }
  return out;
}
function textOf(node) {
  return (node.text + node.children.map(textOf).join("")).trim();
}
function text(node, name) {
  const found = descendants(node, name)[0];
  return found ? textOf(found) : "";
}
function ref(node, name) {
  const found = descendants(node, name)[0];
  return (found && found.attrs.ref) || "";
}
function normalizeId(value) {
  const s = String(value || "").trim();
  return s.includes(":") ? s.split(":").pop() : s;
}

// ---------- Build ----------
function buildStaticData(zipBuffer) {
  const zip = readZip(zipBuffer);
  const lines = {};            // line id -> route number
  const routeToLine = {};      // normalized route id -> line id
  const patterns = {};         // journey pattern id -> { routeRef, destRef, links }
  const destinations = {};     // destination display id -> text
  const journeys = [];         // raw service journeys
  const serviceLinks = {};     // service link id -> [[lon, lat], ...]
  const stopPointOfPattern = {}; // stop-in-pattern id -> stop number (equals the quay number)
  const quays = {};            // quay number -> name
  const stopFeatures = new Map();
  const dayTypeDefs = {};

  for (const [fileName, read] of zip) {
    const base = fileName.split("/").pop();
    if (!/^(_shared_data|_stops|line_.*)\.xml$/i.test(base)) continue;
    const doc = parseXml(read());

    if (/^_shared_data\.xml$/i.test(base)) {
      descendants(doc, "ServiceLink").forEach(link => {
        const id = link.attrs.id || "";
        const nums = text(link, "posList").split(/\s+/).map(Number);
        if (!id || nums.length < 4 || nums.some(Number.isNaN)) return;
        const pts = [];
        for (let i = 0; i + 1 < nums.length; i += 2) pts.push([nums[i + 1], nums[i]]);
        serviceLinks[id] = pts;
      });
      const periods = {};
      descendants(doc, "OperatingPeriod").forEach(p => {
        periods[p.attrs.id || ""] = [text(p, "FromDate").slice(0, 10), text(p, "ToDate").slice(0, 10)];
      });
      descendants(doc, "DayType").forEach(dt => {
        dayTypeDefs[normalizeId(dt.attrs.id)] = { days: text(dt, "DaysOfWeek").split(/\s+/).filter(Boolean), periods: [], include: [], exclude: [] };
      });
      descendants(doc, "DayTypeAssignment").forEach(a => {
        const def = dayTypeDefs[normalizeId(ref(a, "DayTypeRef"))];
        if (!def) return;
        const periodRef = ref(a, "OperatingPeriodRef");
        const date = text(a, "Date").slice(0, 10);
        if (periodRef && periods[periodRef]) def.periods.push(periods[periodRef]);
        else if (date) (text(a, "isAvailable") === "false" ? def.exclude : def.include).push(date);
      });
      descendants(doc, "DestinationDisplay").forEach(d => {
        const id = d.attrs.id || "";
        const name = text(d, "FrontText") || text(d, "Name");
        if (id && name) destinations[id] = name;
      });
      continue;
    }

    if (/^_stops\.xml$/i.test(base)) {
      descendants(doc, "StopPlace").forEach(place => {
        const name = text(place, "Name");
        const lat = Number(text(place, "Latitude"));
        const lon = Number(text(place, "Longitude"));
        if (!name || !Number.isFinite(lat) || !Number.isFinite(lon)) return;
        const key = `${name}|${lat.toFixed(5)}|${lon.toFixed(5)}`;
        let stop = stopFeatures.get(key); // same stop listed for bus and rail: merge their quays
        if (!stop) { stop = { name, lon, lat, quays: new Set() }; stopFeatures.set(key, stop); }
        descendants(place, "Quay").forEach(quay => {
          const id = normalizeId(quay.attrs.id);
          if (!id) return;
          quays[id] = text(quay, "Name") || name;
          stop.quays.add(id);
        });
      });
      continue;
    }

    // line_*.xml
    descendants(doc, "Line").forEach(line => {
      const id = line.attrs.id || "";
      const shortName = text(line, "PublicCode") || text(line, "Name");
      if (id && shortName) { lines[id] = shortName; routeToLine[normalizeId(id)] = id; }
    });
    descendants(doc, "Route").forEach(route => {
      const id = route.attrs.id || "";
      const lineRef = ref(route, "LineRef");
      if (id && lineRef) routeToLine[normalizeId(id)] = lineRef;
    });
    descendants(doc, "DestinationDisplay").forEach(d => {
      const id = d.attrs.id || "";
      const name = text(d, "FrontText") || text(d, "Name");
      if (id && name) destinations[id] = name;
    });
    descendants(doc, "JourneyPattern").forEach(pattern => {
      const id = pattern.attrs.id || "";
      if (!id) return;
      descendants(pattern, "StopPointInJourneyPattern").forEach(sp => {
        const spId = sp.attrs.id || "";
        const stopRef = normalizeId(ref(sp, "ScheduledStopPointRef"));
        if (spId && stopRef) stopPointOfPattern[spId] = stopRef;
      });
      patterns[id] = {
        routeRef: ref(pattern, "RouteRef"),
        destRef: ref(pattern, "DestinationDisplayRef"),
        links: descendants(pattern, "ServiceLinkRef").map(r => r.attrs.ref || "")
      };
    });
    descendants(doc, "ServiceJourney").forEach(journey => {
      const id = journey.attrs.id || "";
      if (!id) return;
      const times = [];
      descendants(journey, "TimetabledPassingTime").forEach(t => {
        const stopPointRef = ref(t, "StopPointInJourneyPatternRef");
        const dep = text(t, "DepartureTime"); // the last stop of a trip has no departure
        if (!stopPointRef || !dep) return;
        const [h, m, s] = dep.split(":").map(Number);
        times.push([stopPointRef, h * 3600 + m * 60 + (s || 0) + 86400 * Number(text(t, "DepartureDayOffset") || 0)]);
      });
      journeys.push({
        id, patternRef: ref(journey, "JourneyPatternRef"), times,
        dayTypes: descendants(journey, "DayTypeRef").map(r => normalizeId(r.attrs.ref))
      });
    });
  }

  // Resolve every journey to a route number and destination
  const lineNames = [...new Set(Object.values(lines))].sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
  const lineIndex = Object.fromEntries(lineNames.map((n, i) => [n, i]));
  const destList = [];
  const destIndex = {};
  const dayTypeKeys = Object.keys(dayTypeDefs);
  const dayTypeIndex = Object.fromEntries(dayTypeKeys.map((k, i) => [k, i]));
  const lineOfPattern = pattern => lines[routeToLine[normalizeId(pattern && pattern.routeRef)] || (pattern && pattern.routeRef)] || "";

  const outJourneys = [];
  const deps = {};
  const bestLinks = {};
  Object.values(patterns).forEach(pattern => {
    const name = lineOfPattern(pattern);
    if (!name || !pattern.links.length) return;
    if (!bestLinks[name] || pattern.links.length > bestLinks[name].length) bestLinks[name] = pattern.links;
  });

  journeys.forEach(journey => {
    const pattern = patterns[journey.patternRef];
    const name = lineOfPattern(pattern);
    if (!name) return;
    const destText = destinations[pattern.destRef] || "";
    if (destIndex[destText] === undefined) { destIndex[destText] = destList.length; destList.push(destText); }
    const ji = outJourneys.length;
    outJourneys.push([normalizeId(journey.id), lineIndex[name], destIndex[destText], journey.dayTypes.map(k => dayTypeIndex[k]).filter(i => i !== undefined)]);
    journey.times.forEach(([stopPointRef, dep]) => {
      const quay = stopPointOfPattern[stopPointRef];
      if (quay) (deps[quay] ||= []).push([ji, dep]);
    });
  });
  Object.values(deps).forEach(list => list.sort((a, b) => a[1] - b[1]));

  // Route lines: the pattern with the most links per route number, link polylines joined
  const shapes = {};
  for (const [name, links] of Object.entries(bestLinks)) {
    const coords = [];
    links.forEach(linkId => {
      (serviceLinks[linkId] || []).forEach((pt, i) => {
        const last = coords[coords.length - 1];
        if (i === 0 && last && last[0] === pt[0] && last[1] === pt[1]) return;
        coords.push(pt);
      });
    });
    if (coords.length > 1) shapes[name] = coords;
  }

  return {
    builtAt: new Date().toISOString(),
    lines: lineNames,
    dests: destList,
    journeys: outJourneys,
    dayTypes: dayTypeKeys.map(k => dayTypeDefs[k]),
    shapes,
    stops: [...stopFeatures.values()].map(s => [s.name, s.lon, s.lat, [...s.quays].join(",")]),
    quays,
    deps
  };
}

module.exports = { buildStaticData, readZip, parseXml };
