/* VATSIM coverage planner – core logic (no DOM). Works in the browser and in Node for testing. */
(function (root) {
  "use strict";
  const NM = 3440.065; // earth radius in nautical miles
  const rad = d => d * Math.PI / 180;

  function distNm(la1, lo1, la2, lo2) {
    const a = Math.sin(rad(la2 - la1) / 2) ** 2 +
      Math.cos(rad(la1)) * Math.cos(rad(la2)) * Math.sin(rad(lo2 - lo1) / 2) ** 2;
    return 2 * NM * Math.asin(Math.min(1, Math.sqrt(a)));
  }
  // point at fraction f along the great circle
  function interp(la1, lo1, la2, lo2, f) {
    const p1 = rad(la1), l1 = rad(lo1), p2 = rad(la2), l2 = rad(lo2);
    const d = distNm(la1, lo1, la2, lo2) / NM;
    if (d < 1e-9) return [la1, lo1];
    const A = Math.sin((1 - f) * d) / Math.sin(d), B = Math.sin(f * d) / Math.sin(d);
    const x = A * Math.cos(p1) * Math.cos(l1) + B * Math.cos(p2) * Math.cos(l2);
    const y = A * Math.cos(p1) * Math.sin(l1) + B * Math.cos(p2) * Math.sin(l2);
    const z = A * Math.sin(p1) + B * Math.sin(p2);
    return [Math.atan2(z, Math.hypot(x, y)) * 180 / Math.PI, Math.atan2(y, x) * 180 / Math.PI];
  }

  // ---- polygons: g = [ polygon = [ ring = [lon,lat,lon,lat,...], hole, ... ], ... ] ----
  function bboxOf(g) {
    let a = 180, b = 90, c = -180, d = -90;
    for (const poly of g) { const r = poly[0]; for (let i = 0; i < r.length; i += 2) {
      if (r[i] < a) a = r[i]; if (r[i] > c) c = r[i]; if (r[i + 1] < b) b = r[i + 1]; if (r[i + 1] > d) d = r[i + 1]; } }
    return [a, b, c, d];
  }
  function inRing(x, y, r) {
    let inside = false;
    for (let i = 0, j = r.length - 2; i < r.length; j = i, i += 2) {
      const xi = r[i], yi = r[i + 1], xj = r[j], yj = r[j + 1];
      if ((yi > y) !== (yj > y) && x < (xj - xi) * (y - yi) / (yj - yi) + xi) inside = !inside;
    }
    return inside;
  }
  function inGeom(lon, lat, geo) {
    const b = geo.bbox;
    if (lon < b[0] || lon > b[2] || lat < b[1] || lat > b[3]) return false;
    for (const poly of geo.g) {
      if (!inRing(lon, lat, poly[0])) continue;
      let hole = false;
      for (let k = 1; k < poly.length; k++) if (inRing(lon, lat, poly[k])) { hole = true; break; }
      if (!hole) return true;
    }
    return false;
  }

  // ---- reference data ----
  function prepare(ref) {
    const ap = new Map();
    for (const a of ref.airports) ap.set(a[0], { icao: a[0], name: a[1], lat: a[2], lon: a[3], type: a[4], paved: a[5], rwy: a[6], cont: a[7], twr: a[8] === 1, mil: a[9] === 1 });
    const firs = {};
    for (const [id, f] of Object.entries(ref.firs)) firs[id] = { id, name: f.n, g: f.g, bbox: bboxOf(f.g) };
    const tracon = new Map();
    for (const t of ref.tracons) {
      const geo = { name: t.n, g: t.g, bbox: bboxOf(t.g), suffix: t.s };
      for (const p of t.p) { if (!tracon.has(p)) tracon.set(p, []); tracon.get(p).push(geo); }
    }
    // sector -> callsign group ("ML" for ML-BLA), for sectors that list their frequency
    const secGroup = {};
    for (const [k, ids] of Object.entries(ref.firPrefix)) { const m = k.match(/^([A-Z]{2,4})-[A-Z]{2,4}$/); if (m) for (const id of ids) secGroup[id] = secGroup[id] || m[1]; }
    return { ap, alias: ref.alias, firs, firPrefix: ref.firPrefix, tracon, built: ref.built, list: [...ap.values()], secFreq: ref.secFreq || {}, secGroup };
  }

  function findAirport(code, P) {
    if (!code) return null;
    if (P.ap.has(code)) return P.ap.get(code);
    if (P.alias[code] && P.ap.has(P.alias[code])) return P.ap.get(P.alias[code]);
    if (/^[A-Z0-9]{3}$/.test(code)) for (const pre of ["K", "P", "C"]) if (P.ap.has(pre + code)) return P.ap.get(pre + code);
    return null;
  }

  const POS = { DEL: "local", GND: "local", TWR: "local", RMP: "local", APP: "app", DEP: "app", CTR: "ctr", FSS: "ctr" };
  const POS_NAME = { DEL: "Clearance", GND: "Ground", TWR: "Tower", RMP: "Ramp", APP: "Approach", DEP: "Departure", CTR: "Center", FSS: "Oceanic" };

  function parseUTC(s) {
    if (!s) return NaN;
    let t = String(s).trim().replace(" ", "T");
    if (!/Z$|[+-]\d\d:?\d\d$/.test(t)) t += "Z";
    return Date.parse(t);
  }

  // Turn one booking into something we can test positions against.
  function resolveBooking(b, P) {
    const cs = String(b.callsign || "").toUpperCase().trim();
    const parts = cs.split("_");
    const suf = parts[parts.length - 1];
    const kind = POS[suf];
    const start = parseUTC(b.start), end = parseUTC(b.end);
    if (!kind || !(end > start)) return null;
    const pre = parts[0], mid = parts.slice(0, -1).join("_");
    const base = { cs, kind, suf, pos: POS_NAME[suf], start, end, type: b.type || "booking", division: b.division, subdivision: b.subdivision };

    if (kind === "local") {
      const a = findAirport(pre, P);
      return a ? { ...base, icao: a.icao, lat: a.lat, lon: a.lon, label: a.name } : { ...base, unresolved: true };
    }
    if (kind === "app") {
      for (const key of [mid, pre]) {
        const list = P.tracon.get(key);
        if (!list) continue;
        const pick = list.find(t => t.suffix === suf) || list.find(t => !t.suffix) || list[0];
        const c = pick.bbox;
        return { ...base, geo: pick, label: pick.name, lat: (c[1] + c[3]) / 2, lon: (c[0] + c[2]) / 2 };
      }
      const a = findAirport(pre, P);
      if (a) return { ...base, circle: { lat: a.lat, lon: a.lon, r: 35 }, icao: a.icao, label: a.name + " Approach", lat: a.lat, lon: a.lon };
      return { ...base, unresolved: true };
    }
    // ctr / fss
    for (const key of [mid, pre]) {
      const ids = P.firPrefix[key];
      if (!ids) continue;
      // oceanic callsigns (_FSS) work the oceanic boundary when a Center has both
      const geos = ids.map(id => (suf === "FSS" && P.firs[id + "-OCN"]) || P.firs[id]).filter(Boolean);
      // Approach areas that belong to this Center but stick out past its edge (like Fort Smith or
      // Meridian under Memphis Center): with no Approach online, the Center works those too.
      for (const id of ids) for (const t of ownedTracons(id, P)) if (!geos.includes(t)) geos.push(t);
      if (!geos.length) continue;
      const c = geos[0].bbox;
      return { ...base, geos, label: geos[0].name, lat: (c[1] + c[3]) / 2, lon: (c[0] + c[2]) / 2 };
    }
    return { ...base, unresolved: true };
  }

  /* A Center controller often works neighbouring sectors too ("Extending BLA 132.2, MUN 132.6").
     Adds: sectors named (by code or frequency) after words like "extending/covering", and sectors whose
     fallback frequency is one this controller is working (e.g. "135.3* (122.6)" goes to whoever has 122.6). */
  function extendCenter(cov, freq, atis, P) {
    if (!cov || !cov.geos || !P.secFreq) return cov;
    const group = cov.cs.split(/[-_]/)[0];
    const keep = cov.geos.filter(g => !g.id);            // owned Approach areas (no sector id)
    const ids = new Set(cov.geos.filter(g => g.id).map(g => g.id));
    const f3 = x => Math.round(parseFloat(x) * 1000);
    const freqs = new Set();
    if (freq) freqs.add(f3(freq));
    for (const id of ids) if (P.secFreq[id]) freqs.add(f3(P.secFreq[id][0]));
    const text = String(atis || "");
    for (const m of text.matchAll(/\b(?:extend(?:ing|ed)?|covering|also covering|incl(?:uding)?|plus|top[- ]down)\b([^|]*)/gi)) {
      for (const code of m[1].match(/\b[A-Z]{3}\b/g) || []) for (const id of P.firPrefix[group + "-" + code] || []) ids.add(id);
      for (const fr of m[1].match(/\b1[1-3]\d\.\d{1,3}\b/g) || []) freqs.add(f3(fr));
    }
    for (let loop = 0; loop < 4; loop++) {
      let added = false;
      for (const [id, [prim, fb]] of Object.entries(P.secFreq)) {
        if (ids.has(id) || P.secGroup[id] !== group) continue;
        if (freqs.has(f3(prim)) || (fb && freqs.has(f3(fb)))) { ids.add(id); freqs.add(f3(prim)); added = true; }
      }
      for (const id of ids) if (P.secFreq[id]) freqs.add(f3(P.secFreq[id][0]));
      if (!added) break;
    }
    const geos = [...ids].map(id => P.firs[id]).filter(Boolean).concat(keep);
    if (geos.length > cov.geos.length) { cov.geos = geos; cov.extra = geos.length - 1; }
    return cov;
  }

  function ownedTracons(firId, P) {
    P._owned = P._owned || {};
    if (P._owned[firId]) return P._owned[firId];
    const f = P.firs[firId], out = [];
    if (f) {
      const seen = new Set();
      for (const [pfx, list] of P.tracon) for (const t of list) {
        if (seen.has(t)) continue; seen.add(t);
        const ap = findAirport(pfx, P);
        if (!ap || !inGeom(ap.lon, ap.lat, f)) continue;
        let outside = 0, n = 0;
        for (const poly of t.g) for (let i = 0; i < poly[0].length; i += 2) { n++; if (!inGeom(poly[0][i], poly[0][i + 1], f)) outside++; }
        if (n && outside / n > 0.05) out.push(t);
      }
    }
    return (P._owned[firId] = out);
  }

  // Events: their airports count as staffed for the event window.
  function resolveEvent(e, P) {
    const start = parseUTC(e.start_time), end = parseUTC(e.end_time);
    if (!(end > start)) return [];
    return (e.airports || []).map(x => findAirport(String(x.icao || "").toUpperCase(), P)).filter(Boolean).map(a => ({
      cs: a.icao + " event", kind: "local", event: e.name, link: e.link, pos: "Event", start, end, icao: a.icao, lat: a.lat, lon: a.lon, label: e.name
    }));
  }

  /* Coverage at a position and time. Returns {lvl 0..1, who:[covs]}
     At an airport: its own Tower/Ground/Clearance (or an event) = 1.0.
     Approach or Center working "top-down" over it: they act as the missing tower, but only where
     the airport has a tower in real life. At a non-towered field they can only give an IFR
     clearance and release, and you self-announce on CTAF, so it counts for less. */
  const TOPDOWN = { app: [0.85, 0.55], ctr: [0.7, 0.45] };
  function coverageAt(lat, lon, icao, t, covs, enroute, towered) {
    const ti = towered === false ? 1 : 0;
    let lvl = 0; const who = [];
    for (const c of covs) {
      if (t < c.start || t >= c.end) continue;
      let v = 0;
      if (c.kind === "local") { if (!enroute && icao && c.icao === icao) v = 1; }
      else if (c.kind === "app") {
        const hit = c.geo ? inGeom(lon, lat, c.geo) : distNm(lat, lon, c.circle.lat, c.circle.lon) <= c.circle.r;
        if (hit) v = enroute ? 1 : TOPDOWN.app[ti];
      } else if (c.geos) {
        for (const g of c.geos) if (inGeom(lon, lat, g)) { v = enroute ? 1 : TOPDOWN.ctr[ti]; break; }
      }
      if (v > 0 && c.p != null) v *= c.p;   // "usually on" controllers count by how likely they are
      if (v > 0) { who.push(c); if (v > lvl) lvl = v; }
    }
    return { lvl, who };
  }

  // Real flight plans follow airways and procedures, so the distance flown is about 8% longer than
  // the straight line (checked against SimBrief). Times and ranges use that, plus half the
  // aircraft's climb/descent allowance (time lost going slower than cruise).
  const ROUTE = 1.08;
  function rangeNm(tas, minutes, overhead) { return Math.max(0, tas * (minutes - overhead / 2) / 60 / ROUTE); }
  function estMinutes(dist, tas, overhead) { return dist * ROUTE / tas * 60 + overhead / 2; }

  const MIL = /\b(AFB|AAF|ANGB|NAS|NAF|MCAS|JRB|Air Force|Air Base|Air National Guard|Naval|Navy|Army|Military|Marine Corps|RAF|Base Aérea|Fliegerhorst)\b/i;
  function suitable(a, o) {
    if (a.mil) return false;   // flagged when the reference data is built (air bases without airline service)
    if (!o.minRwy) return true;
    const len = o.paved ? a.paved : a.rwy;
    return len >= o.minRwy;
  }

  /* o = { t0 (ms UTC), minutes, tas, overhead, minRwy, paved, dep, region, minFrac, max } */
  function findRoutes(o, P, covs) {
    const range = rangeNm(o.tas, o.minutes, o.overhead);
    // Look a bit shorter and longer than asked (25%-125% of the distance); routes far from the
    // chosen flight time pay a penalty, so they only win when the coverage is clearly better.
    // never longer than the airplane can fly (o.maxRange, nm)
    const hi = o.maxRange ? Math.min(range * (o.maxFrac ?? 1.25), o.maxRange / ROUTE) : range * (o.maxFrac ?? 1.25);
    const lo = Math.min(Math.max(10, range * (o.minFrac ?? 0.15)), hi * 0.9);
    const tEnd = o.t0 + (o.minutes + 30) * 60000;
    // Which kinds of controller count (o.kinds = {ctr, app, local, event}; all on by default)
    const K = Object.assign({ ctr: true, app: true, local: true, event: true }, o.kinds || {});
    const active = covs.filter(c => c.end > o.t0 - 30 * 60000 && c.start < tEnd && (c.event ? K.event : K[c.kind]));
    // Best an airport can score with the chosen kinds, so "Center only" can still reach 100%
    const top = (K.local || K.event) ? 1 : K.app ? TOPDOWN.app[0] : TOPDOWN.ctr[0];
    const norm = v => Math.min(1, v / top);
    const inRegion = a => !o.region || a.cont === o.region;

    let deps;
    if (o.dep) {
      const d = findAirport(o.dep, P);
      if (!d) return { error: `Couldn't find airport ${o.dep}.`, range, routes: [] };
      deps = [{ a: d, cov: coverageAt(d.lat, d.lon, d.icao, o.t0, active, false, d.twr) }];
    } else {
      deps = [];
      for (const a of P.list) {
        if (!inRegion(a) || !suitable(a, o)) continue;
        const cov = coverageAt(a.lat, a.lon, a.icao, o.t0, active, false, a.twr);
        if (cov.lvl > 0) deps.push({ a, cov });
      }
      deps.sort((x, y) => (y.cov.lvl - x.cov.lvl) || (y.a.type % 3 - x.a.type % 3) || (y.cov.who.length - x.cov.who.length));
      deps = deps.slice(0, 500);
    }

    // You need ATC when you land AND while you exit and taxi in, so arrivals are checked
    // 10 minutes after touchdown. Candidates: covered at either the shortest or longest arrival time.
    const BUF = 10 * 60000;
    const tA1 = o.t0 + estMinutes(lo, o.tas, o.overhead) * 60000 + BUF, tA2 = o.t0 + estMinutes(hi, o.tas, o.overhead) * 60000 + BUF;
    const arrs = [];
    for (const a of P.list) {
      if (!suitable(a, o) || (!o.dep && !inRegion(a))) continue;
      const c1 = coverageAt(a.lat, a.lon, a.icao, tA1, active, false, a.twr);
      const c2 = coverageAt(a.lat, a.lon, a.icao, tA2, active, false, a.twr);
      const cov = c1.lvl >= c2.lvl ? c1 : c2;
      if (cov.lvl > 0) arrs.push({ a, cov });
    }

    // quick pass on endpoints, then detailed scoring of the best
    const pairs = [];
    for (const d of deps) for (const r of arrs) {
      if (r.a.icao === d.a.icao) continue;
      const dist = distNm(d.a.lat, d.a.lon, r.a.lat, r.a.lon);
      if (dist < lo || dist > hi) continue;
      pairs.push({ d, r, dist, q: d.cov.lvl + r.cov.lvl + (r.a.type % 3) * 0.02 + d.cov.who.length * 0.01 + r.cov.who.length * 0.01 + dist / hi * 0.05 });
    }
    pairs.sort((x, y) => y.q - x.q);

    const scored = [];
    for (const p of pairs.slice(0, 4000)) {
      const mins = estMinutes(p.dist, o.tas, o.overhead);
      const tArr = o.t0 + mins * 60000;
      const arr = coverageAt(p.r.a.lat, p.r.a.lon, p.r.a.icao, tArr + BUF, active, false, p.r.a.twr);
      const n = Math.max(4, Math.min(24, Math.round(p.dist / 20)));
      let hit = 0; const enWho = new Map();
      for (let i = 1; i <= n; i++) {
        const f = i / (n + 1);
        const [la, lo2] = interp(p.d.a.lat, p.d.a.lon, p.r.a.lat, p.r.a.lon, f);
        const c = coverageAt(la, lo2, null, o.t0 + f * mins * 60000, active, true);
        if (c.lvl > 0) { hit += c.lvl; for (const w of c.who) enWho.set(w.cs, w); }
      }
      const en = hit / n;
      const score = Math.round(100 * (0.3 * norm(p.d.cov.lvl) + 0.3 * norm(arr.lvl) + 0.4 * en));
      const ncs = new Set([...p.d.cov.who, ...arr.who, ...enWho.values()].map(w => w.cs)).size;
      scored.push({ dep: p.d.a, arr: p.r.a, dist: p.dist, mins, t0: o.t0, tArr, depCov: p.d.cov, arrCov: arr, enroute: en, enWho: [...enWho.values()], score, ncs });
    }
    // o.extra(route) lets the page nudge the order (weather, traffic preferences) without changing the coverage %
    for (const r of scored) {
      r.timeDev = (r.mins - o.minutes) / o.minutes;                 // -0.4 = 40% shorter than asked
      r.timePenalty = Math.round(Math.max(0, Math.abs(r.timeDev) - 0.25) * 50);
    }
    if (o.extra) for (const r of scored) r.bonus = o.extra(r) || 0;
    for (const r of scored) r.bonus = (r.bonus || 0) - r.timePenalty;
    scored.sort((x, y) => ((y.score + (y.bonus || 0)) - (x.score + (x.bonus || 0))) || (y.ncs - x.ncs) || ((y.dep.type % 3 + y.arr.type % 3) - (x.dep.type % 3 + x.arr.type % 3)) || (y.dist - x.dist));

    // One card per area of the world, so the list shows the best spots around the globe instead of
    // ten variations on one well-staffed region. A route belongs to an existing card's area when its
    // midpoint is near that card's midpoint; it then becomes one of that card's alternates.
    // With a departure typed in, each destination gets its own card instead.
    const mid = r => interp(r.dep.lat, r.dep.lon, r.arr.lat, r.arr.lon, 0.5);
    const near = Math.max(120, Math.min(300, range * 0.75));
    // the main Center the route flies under (a big Center like Atlanta counts as one area)
    const mainCtr = r => { const c = [...r.enWho, ...r.depCov.who, ...r.arrCov.who].find(w => w.kind === "ctr" && !w.event); return c ? c.cs.split("_")[0] : null; };
    const out = [];
    for (const s of scored) {
      const same = x => (x.dep.icao === s.dep.icao && x.arr.icao === s.arr.icao) || (x.dep.icao === s.arr.icao && x.arr.icao === s.dep.icao);
      const m = mid(s), c = mainCtr(s);
      const g = o.dep ? out.find(x => x.arr.icao === s.arr.icao)
        : out.find(x => (c && x._ctr === c) || distNm(m[0], m[1], x._mid[0], x._mid[1]) <= near);
      if (!g) { if (out.length >= (o.max || 10)) continue; s._mid = m; s._ctr = c; s.alts = []; out.push(s); continue; }
      if (g.alts.length >= 12 || same(g) || g.alts.some(same)) continue;
      g.alts.push(s);
    }
    return { range, lo, hi, routes: out, depCount: deps.length, arrCount: arrs.length, active };
  }


  // ---- live controllers: how much longer will they likely stay? ----
  const DEFAULT_MIN = { CTR: 150, FSS: 150, APP: 120, DEP: 120, TWR: 120, GND: 90, DEL: 90, RMP: 90 };
  const median = a => { const b = [...a].sort((x, y) => x - y), m = b.length >> 1; return b.length % 2 ? b[m] : (b[m - 1] + b[m]) / 2; };

  // "online until 2300z", "till 23:30 UTC", "until 0200Z" in the controller info
  function parseUntil(text, now) {
    if (!text) return null;
    const m = String(text).match(/\b(?:until|till|til|thru|through|to)\s+(\d{1,2})[:.]?(\d{2})?\s*(?:z|utc|zulu)\b/i);
    if (!m) return null;
    const d = new Date(now), h = +m[1], mi = +(m[2] || 0);
    if (h > 24 || mi > 59) return null;
    let t = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), h, mi);
    if (t < now - 10 * 60000) t += 86400000;
    return t - now > 10 * 3600000 ? null : t;
  }

  /* c = {callsign, logon, atis}; stats = {callsign:{cs:[mins]}, type:{TWR:[mins]}}; bookingEnd = ms or null */
  /* traffic = aircraft near this controller right now (null if unknown). Busy sessions run longer
     (+15 to +40 min in the data), so when it's known, compare against sessions at a similar traffic level. */
  function estimateEnd(c, stats, now, bookingEnd, eventEnd, traffic) {
    const cs = String(c.callsign).toUpperCase(), suf = cs.split("_").pop();
    const logon = parseUTC(c.logon), elapsed = Math.max(0, (now - logon) / 60000);
    const until = parseUntil(c.atis, now);
    if (until) return { end: until, src: "says so in their controller info", elapsed };
    if (bookingEnd && bookingEnd > now) return { end: bookingEnd, src: "their booking", elapsed };
    // working an event: they'll most likely stay until it ends (their everyday habits don't apply)
    if (eventEnd && eventEnd > now) return { end: eventEnd, src: "the event they're working", elapsed };
    const mine = c.cid != null && stats && stats.cid && stats.cid[c.cid] || [];
    const own = stats && stats.callsign && stats.callsign[cs] || [];
    const typ = stats && stats.type && stats.type[suf] || [];
    // sessions of this position type at a similar traffic level (quiet / medium / busy thirds)
    let byTraffic = null, level = "";
    const pairs = stats && stats.traffic && stats.traffic[suf] || [];
    if (traffic != null && pairs.length >= 60) {
      const ts = pairs.map(p => p[1]).sort((a, b) => a - b), q1 = ts[Math.floor(ts.length / 3)], q2 = ts[Math.floor(ts.length * 2 / 3)];
      const band = traffic <= q1 ? 0 : traffic <= q2 ? 1 : 2;
      byTraffic = pairs.filter(p => (p[1] <= q1 ? 0 : p[1] <= q2 ? 1 : 2) === band).map(p => p[0]);
      level = ["quiet", "moderately busy", "busy"][band];
    }
    let list, src;
    // a controller's own history only beats the network average once there are 6+ sessions
    if (mine.length >= 6) { list = mine; src = `this controller's last ${mine.length} sessions`; }
    else if (own.length >= 8) { list = own; src = `${own.length} past sessions on ${cs}`; }
    else if (byTraffic && byTraffic.length >= 20) { list = byTraffic; src = `${byTraffic.length} past ${level} ${POS_NAME[suf] || suf} sessions (it's ${level} right now)`; }
    else if (typ.length >= 20) { list = typ; src = `${typ.length} past ${POS_NAME[suf] || suf} sessions network-wide`; }
    else {
      // Session lengths are long-tailed: someone who has already been on a long time
      // often stays a while longer, so never assume they are about to leave.
      const rem = Math.max(45, (DEFAULT_MIN[suf] || 120) - elapsed);
      return { end: now + rem * 60000, src: "a typical session length (still learning)", elapsed };
    }
    const longer = list.filter(d => d > elapsed).map(d => d - elapsed);
    const rem = longer.length >= 3 ? Math.max(20, median(longer)) : 40;
    return { end: now + rem * 60000, src, elapsed };
  }

  /* Closed traffic: one airport, staffed for the session. Coverage is the average over the session
     (5 checks from start to end), so a Tower leaving halfway scores about half; it must be on at the start. Only airports with a
     Tower online, or a real-world tower worked top-down by Approach/Center, qualify. */
  function findPatternSpots(o, P, covs) {
    const K = Object.assign({ ctr: true, app: true, local: true, event: true }, o.kinds || {});
    const tEnd = o.t0 + (o.minutes + 15) * 60000;
    const active = covs.filter(c => c.end > o.t0 - 30 * 60000 && c.start < tEnd && (c.event ? K.event : K[c.kind]));
    const top = (K.local || K.event) ? 1 : K.app ? TOPDOWN.app[0] : TOPDOWN.ctr[0];
    let cands;
    if (o.dep) { const d = findAirport(o.dep, P); if (!d) return { error: `Couldn't find airport ${o.dep}.`, routes: [] }; cands = [d]; }
    else cands = P.list.filter(a => (!o.region || a.cont === o.region) && suitable(a, o));
    const times = [0, 0.25, 0.5, 0.75, 1].map(f => o.t0 + f * o.minutes * 60000);
    const out = [];
    for (const a of cands) {
      const cs = times.map(t => coverageAt(a.lat, a.lon, a.icao, t, active, false, a.twr));
      const hasLocal = cs[0].who.some(w => w.kind === "local");
      if (!o.dep && !a.twr && !hasLocal) continue;          // no tower = no pattern clearances
      if (cs[0].lvl <= 0) continue;
      const lvl = cs.reduce((n, c) => n + c.lvl, 0) / cs.length;
      const who = new Map(); for (const c of cs) for (const w of c.who) who.set(w.cs, w);
      const cov = { lvl, who: [...who.values()] };
      // a real Tower for at least half the session ranks ahead of Center/Approach working top-down
      const towerFrac = cs.filter(c => c.who.some(w => w.kind === "local")).length / cs.length;
      out.push({ dep: a, arr: a, dist: 0, mins: o.minutes, t0: o.t0, tArr: o.t0 + o.minutes * 60000, depCov: cov, arrCov: cov,
                 enroute: 1, enWho: [], score: Math.round(100 * Math.min(1, lvl / top)), ncs: who.size, pattern: true, towerFrac });
    }
    if (o.extra) for (const r of out) r.bonus = o.extra(r) || 0;
    for (const r of out) r.bonus = (r.bonus || 0) + (r.towerFrac >= 0.5 ? 25 : 0);
    out.sort((x, y) => ((y.score + y.bonus) - (x.score + x.bonus)) || (y.towerFrac - x.towerFrac) || (y.dep.type % 3 - x.dep.type % 3));
    return { routes: out.slice(0, o.max || 10), active };
  }

  // local wall time in a time zone -> UTC ms
  function zonedToUtc(y, mo, d, h, mi, tz) {
    let guess = Date.UTC(y, mo - 1, d, h, mi);
    for (let i = 0; i < 3; i++) {
      const p = {};
      for (const x of new Intl.DateTimeFormat("en-US", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(new Date(guess))) p[x.type] = x.value;
      const asLocal = Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute);
      guess += Date.UTC(y, mo - 1, d, h, mi) - asLocal;
    }
    return guess;
  }

  /* Learned weekly patterns -> "usually on" controllers around time t0.
     pat = {samples:{slot:n}, cs:{callsign:{slot:n}}}; slot = hour of week UTC (Mon 00Z = 0).
     Returns hourly coverage entries with p = share of past snapshots that controller was online. */
  const slotOf = t => { const d = new Date(t); return ((d.getUTCDay() + 6) % 7) * 24 + d.getUTCHours(); };
  function likelyCovs(pat, P, t0, o) {
    o = Object.assign({ before: 2, after: 4, minP: 0.35, minSamples: 12, skip: new Set() }, o || {});
    if (!pat || !pat.cs) return [];
    const out = [], cache = new Map();
    const h0 = Math.floor(t0 / 3600000) * 3600000;
    for (let h = -o.before; h <= o.after; h++) {
      const start = h0 + h * 3600000, slot = String(slotOf(start)), n = (pat.samples || {})[slot] || 0;
      if (n < o.minSamples) continue;
      for (const [cs, d] of Object.entries(pat.cs)) {
        const p = (d[slot] || 0) / n;
        if (p < o.minP || o.skip.has(cs + "@" + start)) continue;
        if (!cache.has(cs)) cache.set(cs, resolveBooking({ callsign: cs, start: new Date(0).toISOString(), end: new Date(1).toISOString() }, P) || { unresolved: true });
        const base = cache.get(cs);
        if (base.unresolved) continue;
        out.push({ ...base, start, end: start + 3600000, p: Math.min(1, p), likely: true, type: "usual" });
      }
    }
    return out;
  }
  // average traffic (aircraft on the ground + inbound) at an airport in that hour of the week
  function usualTraffic(pat, icao, t) {
    const slot = String(slotOf(t)), n = pat && pat.samples && pat.samples[slot];
    const v = pat && pat.ap && pat.ap[icao] && pat.ap[icao][slot];
    return n && n >= 12 ? (v || 0) / n : null;
  }

  const api = { distNm, interp, inGeom, prepare, findAirport, resolveBooking, resolveEvent, coverageAt, rangeNm, estMinutes, ROUTE, findRoutes, findPatternSpots, zonedToUtc, parseUTC, POS_NAME, estimateEnd, parseUntil, extendCenter, likelyCovs, usualTraffic, slotOf };
  if (typeof module !== "undefined" && module.exports) module.exports = api; else root.VC = api;
})(typeof window !== "undefined" ? window : globalThis);
