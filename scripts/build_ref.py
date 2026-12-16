#!/usr/bin/env python3
"""Build data/ref.json: airports, Center (FIR) boundaries and TRACON boundaries.

Sources (all public, cloned by the weekly GitHub Action):
  vatsimnetwork/vatspy-data-project   -> airports, Center callsign prefixes, Center boundaries
  vatsimnetwork/simaware-tracon-project -> Approach/Departure boundaries
  davidmegginson/ourairports-data     -> airport size and runway lengths

Usage: build_ref.py VATSPY_DIR TRACON_DIR OURAIRPORTS_DIR OUT_FILE
Uses only the Python standard library.
"""
import csv, glob, json, os, re, sys, datetime

vatspy_dir, tracon_dir, oa_dir, out_file = sys.argv[1:5]

# ---------- geometry helpers ----------
def _perp(p, a, b):
    (x, y), (x1, y1), (x2, y2) = p, a, b
    dx, dy = x2 - x1, y2 - y1
    if dx == 0 and dy == 0:
        return ((x - x1) ** 2 + (y - y1) ** 2) ** 0.5
    t = max(0, min(1, ((x - x1) * dx + (y - y1) * dy) / (dx * dx + dy * dy)))
    return ((x - x1 - t * dx) ** 2 + (y - y1 - t * dy) ** 2) ** 0.5

def simplify(pts, tol):
    if len(pts) < 5:
        return pts
    keep = [False] * len(pts)
    keep[0] = keep[-1] = True
    stack = [(0, len(pts) - 1)]
    while stack:
        s, e = stack.pop()
        best, idx = 0, None
        for i in range(s + 1, e):
            d = _perp(pts[i], pts[s], pts[e])
            if d > best:
                best, idx = d, i
        if idx is not None and best > tol:
            keep[idx] = True
            stack += [(s, idx), (idx, e)]
    out = [p for p, k in zip(pts, keep) if k]
    return out if len(out) >= 4 else pts

def pack_geom(geom, tol):
    """GeoJSON (Multi)Polygon -> list of polygons, each a list of flat rings [lon,lat,lon,lat,...]."""
    if not geom:
        return []
    polys = geom["coordinates"] if geom["type"] == "MultiPolygon" else [geom["coordinates"]]
    out = []
    for poly in polys:
        rings = []
        for ring in poly:
            r = simplify([(float(x), float(y)) for x, y, *_ in ring], tol)
            flat = []
            for x, y in r:
                flat += [round(x, 3), round(y, 3)]
            rings.append(flat)
        if rings:
            out.append(rings)
    return out

# ---------- VATSpy.dat ----------
sections = {}
cur = None
with open(os.path.join(vatspy_dir, "VATSpy.dat"), encoding="utf-8", errors="replace") as f:
    for line in f:
        line = line.rstrip("\n\r")
        if not line or line.startswith(";"):
            continue
        m = re.match(r"^\[(\w+)\]", line)
        if m:
            cur = m.group(1)
            sections[cur] = []
            continue
        if cur:
            sections[cur].append(line.split("|"))

# ---------- OurAirports ----------
# military fields aren't somewhere you can fly a civil flight into on VATSIM, so they're skipped
MIL = re.compile(r"\b(AFB|AB|AAF|ANGB|NAS|NAF|MCAS|JRB|Air Force|Air Base|Airbase|Air National Guard|Naval|Navy|Army|Military|Marine Corps|RAF|Base A[eé]rea|Fliegerhorst|Air Station|Militar|Militaire|Base a[eé]rienne|BA \d+)\b", re.I)
oa = {}
with open(os.path.join(oa_dir, "airports.csv"), encoding="utf-8") as f:
    for r in csv.DictReader(f):
        if r["type"] in ("heliport", "closed", "balloonport", "seaplane_base"):
            continue
        rec = {"ref": r["id"], "type": r["type"], "cont": r["continent"], "country": r["iso_country"], "sched": r.get("scheduled_service") == "yes",
               # military if its name says so and it has no airline service (joint civil/military
               # airports like Saigon or Taichung stay in)
               "mil": bool(MIL.search(r["name"])) and r.get("scheduled_service") != "yes"}
        for k in ("ident", "icao_code", "gps_code"):
            code = r[k].strip().upper()
            if code and code not in oa:
                oa[code] = rec

PAVED = re.compile(r"ASP|CON|PEM|BIT|TAR|PAV|ASPH|CONC|MAC|TARMAC", re.I)
rwy = {}
with open(os.path.join(oa_dir, "runways.csv"), encoding="utf-8") as f:
    for r in csv.DictReader(f):
        if r["closed"] == "1":
            continue
        try:
            length = int(float(r["length_ft"] or 0))
        except ValueError:
            continue
        a = rwy.setdefault(r["airport_ref"], [0, 0])
        a[1] = max(a[1], length)
        if PAVED.search(r["surface"] or ""):
            a[0] = max(a[0], length)

towered = set()
with open(os.path.join(oa_dir, "airport-frequencies.csv"), encoding="utf-8") as f:
    for r in csv.DictReader(f):
        t = (r["type"] or "").upper()
        if t in ("TWR", "GND", "ATCT") or "TOWER" in (r["description"] or "").upper():
            towered.add(r["airport_ref"])

TYPE = {"small_airport": 0, "medium_airport": 1, "large_airport": 2}

airports, seen, alias = [], set(), {}
for row in sections.get("Airports", []):
    if len(row) < 7:
        continue
    icao, name, lat, lon, lid, fir, pseudo = row[:7]
    icao = icao.strip().upper()
    lid = lid.strip().upper()
    if pseudo.strip() == "1":
        # pseudo rows map extra callsign prefixes (e.g. SCT, SOCAL) to a real airport
        if lid and lid not in alias:
            alias[lid] = icao
        continue
    if icao in seen:
        continue
    try:
        la, lo = float(lat), float(lon)
    except ValueError:
        continue
    seen.add(icao)
    o = oa.get(icao)
    t = TYPE.get(o["type"], 3) if o else 3
    paved, anylen = rwy.get(o["ref"], [0, 0]) if o else (0, 0)
    cont = o["cont"] if o else ""
    twr = 1 if o and (o["ref"] in towered or t == 2) else 0
    # military: named as an air base (in OurAirports or VAT-Spy) and no airline service
    mil = 1 if o and (o.get("mil") or (MIL.search(name) and not o.get("sched"))) else 0
    airports.append([icao, name.strip(), round(la, 4), round(lo, 4), t, paved, anylen, cont, twr, mil])
    if lid and lid != icao and lid not in alias:
        alias[lid] = icao

# ---------- Centers (FIRs) ----------
bounds = {}
with open(os.path.join(vatspy_dir, "Boundaries.geojson"), encoding="utf-8") as f:
    gj = json.load(f)
for feat in gj["features"]:
    p = feat["properties"]
    rec = {"g": pack_geom(feat["geometry"], 0.02), "o": p.get("oceanic") == "1"}
    bid = p["id"]
    # Some Centers (e.g. New York) have a domestic AND an oceanic boundary under the same id.
    # Keep the domestic one under the id (that's what _CTR controllers work) and the oceanic
    # one as "<id>-OCN" (used for _FSS / oceanic callsigns).
    if bid in bounds and (rec["o"] or bounds[bid]["o"]):
        if rec["o"]:
            bounds[bid + "-OCN"] = rec
        else:
            bounds[bid + "-OCN"] = bounds[bid]; bounds[bid] = rec
        continue
    bounds[bid] = rec

fir_names, fir_prefix, sec_freq = {}, {}, {}
FREQ = re.compile(r"(\d{3}\.\d{1,3})\*?\s*(?:\((\d{3}\.\d{1,3})\))?\s*$")
def add_prefix(prefix, bid):
    if not prefix or bid not in bounds:
        return
    lst = fir_prefix.setdefault(prefix.upper(), [])
    if bid not in lst:
        lst.append(bid)

for row in sections.get("FIRs", []):
    if len(row) < 4:
        continue
    icao, name, prefix, bid = (x.strip() for x in row[:4])
    bid = bid or icao
    if bid in bounds and bid not in fir_names:
        fir_names[bid] = name
        # Some regions (e.g. Australia) put the sector frequency in the name, and "123.75* (132.2)"
        # means: when nobody staffs this sector, it is worked on 132.2 by its parent sector.
        fm = FREQ.search(name)
        if fm:
            sec_freq[bid] = [float(fm.group(1)), float(fm.group(2)) if fm.group(2) else None]
    add_prefix(prefix, bid)
    add_prefix(icao, bid)
    add_prefix(icao.replace("-", "_"), bid)

fir_icao_to_bounds = {}
for row in sections.get("FIRs", []):
    if len(row) >= 4:
        fir_icao_to_bounds.setdefault(row[0].strip(), set()).add((row[3].strip() or row[0].strip()))
for row in sections.get("UIRs", []):
    if len(row) < 3:
        continue
    uid, name, firs = row[0].strip(), row[1].strip(), row[2].strip()
    for fi in firs.split(","):
        for bid in fir_icao_to_bounds.get(fi.strip(), {fi.strip()}):
            add_prefix(uid, bid)

used = {b for lst in fir_prefix.values() for b in lst} | {b for b in bounds if b.endswith("-OCN")}
firs = {bid: {"n": fir_names.get(bid, fir_names.get(bid[:-4], bid) + (" Oceanic" if bid.endswith("-OCN") else "")), "g": bounds[bid]["g"]} for bid in used}

# ---------- TRACONs ----------
tracons = []
for path in sorted(glob.glob(os.path.join(tracon_dir, "Boundaries", "*", "*.json"))):
    try:
        with open(path, encoding="utf-8") as f:
            feat = json.load(f)
    except Exception:
        continue
    feats = feat["features"] if feat.get("type") == "FeatureCollection" else [feat]
    for ft in feats:
        p = ft.get("properties", {})
        prefixes = p.get("prefix") or []
        if isinstance(prefixes, str):
            prefixes = [prefixes]
        g = pack_geom(ft.get("geometry"), 0.01)
        if not g or not prefixes:
            continue
        tracons.append({"p": [x.upper() for x in prefixes], "s": p.get("suffix") or None,
                        "n": p.get("name") or p.get("id"), "g": g})

out = {
    "built": datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
    "airports": airports,
    "alias": alias,
    "firs": firs,
    "firPrefix": fir_prefix,
    "tracons": tracons,
    "secFreq": sec_freq,
}
os.makedirs(os.path.dirname(out_file) or ".", exist_ok=True)
with open(out_file, "w", encoding="utf-8") as f:
    json.dump(out, f, separators=(",", ":"), ensure_ascii=False)
print(f"airports={len(airports)} aliases={len(alias)} firs={len(firs)} prefixes={len(fir_prefix)} tracons={len(tracons)} "
      f"size={os.path.getsize(out_file)/1e6:.2f} MB")
