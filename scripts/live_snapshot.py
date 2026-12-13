#!/usr/bin/env python3
"""Snapshot who is controlling on VATSIM right now and learn from it.

Run every few minutes by GitHub Actions:  live_snapshot.py PATH/TO/data/ref.json
Reads/writes, in the working folder:
  state.json    - controllers seen online last run (to notice when a session ends)
  stats.json    - finished session lengths in minutes: per controller (VATSIM ID, no names),
                  per callsign and per position type; plus [minutes, average traffic] pairs
  patterns.json - how often each callsign is online in each hour of the week (UTC),
                  and how busy each airport usually is in each hour of the week
  now.json      - the trimmed live controller list and airport traffic the web page reads
Standard library only.
"""
import json, math, os, re, sys, urllib.request, datetime

UA = {"User-Agent": "vatsim-coverage-planner (github.com/BulletTacos/vatsim-coverage)"}
KEEP_PER_CALLSIGN = 40
KEEP_PER_TYPE = 3000

def get(url):
    with urllib.request.urlopen(urllib.request.Request(url, headers=UA), timeout=60) as r:
        return json.load(r)

def load(path, default):
    try:
        with open(path) as f:
            return json.load(f)
    except Exception:
        return default

def iso_to_dt(s):
    return datetime.datetime.strptime(s, "%Y-%m-%dT%H:%M:%SZ")

def parse_time(s):
    # VATSIM gives e.g. 2026-12-11T01:02:03.1234567Z
    s = re.sub(r"\.(\d{6})\d*", r".\1", s.replace("Z", ""))
    return datetime.datetime.fromisoformat(s).replace(tzinfo=datetime.timezone.utc)

def nm(la1, lo1, la2, lo2):
    p1, p2 = math.radians(la1), math.radians(la2)
    a = math.sin((p2 - p1) / 2) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(math.radians(lo2 - lo1) / 2) ** 2
    return 2 * 3440.065 * math.asin(min(1, math.sqrt(a)))

# ---------- reference data (airports, Centers) ----------
ref = load(sys.argv[1], {}) if len(sys.argv) > 1 else {}
AP = {a[0]: (a[2], a[3]) for a in ref.get("airports", [])}
ALIAS = ref.get("alias", {})
GRID = {}
for icao, (la, lo) in AP.items():
    GRID.setdefault((int(math.floor(la)), int(math.floor(lo))), []).append(icao)
FIRC = {}
for fid, f in ref.get("firs", {}).items():
    xs = [x for poly in f["g"] for x in poly[0][0::2]]
    ys = [y for poly in f["g"] for y in poly[0][1::2]]
    if xs:
        FIRC[fid] = ((min(ys) + max(ys)) / 2, (min(xs) + max(xs)) / 2)

def find_ap(code):
    if code in AP: return code
    if code in ALIAS and ALIAS[code] in AP: return ALIAS[code]
    if len(code) == 3:
        for p in "KPC":
            if p + code in AP: return p + code
    return None

def nearest_ap(la, lo, within=3.0):
    best, bd = None, within
    for dy in (-1, 0, 1):
        for dx in (-1, 0, 1):
            for icao in GRID.get((int(math.floor(la)) + dy, int(math.floor(lo)) + dx), []):
                d = nm(la, lo, *AP[icao])
                if d < bd: best, bd = icao, d
    return best

SUFFIX = re.compile(r"_(DEL|GND|TWR|RMP|APP|DEP|CTR|FSS)$")
RADIUS = {"DEL": 30, "GND": 30, "TWR": 30, "RMP": 30, "APP": 60, "DEP": 60, "CTR": 250, "FSS": 400}

def locate(cs):
    parts = cs.split("_")
    mid = "_".join(parts[:-1])
    if parts[-1] in ("CTR", "FSS"):
        for k in (mid, parts[0]):
            for fid in ref.get("firPrefix", {}).get(k, []):
                if fid in FIRC: return FIRC[fid]
        return None
    a = find_ap(parts[0])
    return AP[a] if a else None

FIRB = {}
for fid, f in ref.get("firs", {}).items():
    xs = [x for poly in f["g"] for x in poly[0][0::2]]
    ys = [y for poly in f["g"] for y in poly[0][1::2]]
    if xs: FIRB[fid] = (min(xs), min(ys), max(xs), max(ys))

# ---------- events (sessions worked for an event are kept out of the habit data) ----------
DATA = os.path.dirname(sys.argv[1]) if len(sys.argv) > 1 else "."
def _t(s):
    return datetime.datetime.strptime(str(s)[:19].replace(" ", "T"), "%Y-%m-%dT%H:%M:%S").replace(tzinfo=datetime.timezone.utc)

def event_context(now):
    aps, booked = [], set()
    for e in load(os.path.join(DATA, "events.json"), {}).get("events", []):
        try:
            if not (_t(e["start_time"]) <= now < _t(e["end_time"])): continue
        except Exception:
            continue
        for a in e.get("airports") or []:
            icao = find_ap(str(a.get("icao", "")).upper())
            if icao: aps.append(icao)
    for b in load(os.path.join(DATA, "bookings.json"), {}).get("bookings", []):
        try:
            if b.get("type") == "event" and _t(b["start"]) <= now < _t(b["end"]):
                booked.add(str(b.get("callsign", "")).upper())
        except Exception:
            continue
    return aps, booked

def in_ring(x, y, r):
    inside, j = False, len(r) - 2
    for i in range(0, len(r), 2):
        xi, yi, xj, yj = r[i], r[i + 1], r[j], r[j + 1]
        if (yi > y) != (yj > y) and x < (xj - xi) * (y - yi) / (yj - yi) + xi:
            inside = not inside
        j = i
    return inside

def in_fir(fid, lat, lon):
    b = FIRB.get(fid)
    if not b or not (b[0] <= lon <= b[2] and b[1] <= lat <= b[3]): return False
    for poly in ref["firs"][fid]["g"]:
        if in_ring(lon, lat, poly[0]) and not any(in_ring(lon, lat, h) for h in poly[1:]):
            return True
    return False

def in_event(cs, aps, booked):
    if cs in booked: return True
    if not aps: return False
    parts = cs.split("_"); typ = parts[-1]; mid = "_".join(parts[:-1])
    if typ in ("CTR", "FSS"):
        for k in (mid, parts[0]):
            for fid in ref.get("firPrefix", {}).get(k, []):
                if any(in_fir(fid, *AP[a]) for a in aps): return True
        return False
    a = find_ap(parts[0])
    if not a: return False
    if typ in ("APP", "DEP"):
        return any(nm(*AP[a], *AP[x]) <= 60 for x in aps)
    return a in aps

# ---------- fetch ----------
try:
    feed_url = get("https://status.vatsim.net/status.json")["data"]["v3"][0]
except Exception:
    feed_url = "https://data.vatsim.net/v3/vatsim-data.json"
feed = get(feed_url)
now = datetime.datetime.now(datetime.timezone.utc)
now_s = now.strftime("%Y-%m-%dT%H:%M:%SZ")
slot = str(now.weekday() * 24 + now.hour)   # hour of the week, UTC, Monday 00Z = 0

# ---------- pilots and airport traffic ----------
pilots, ground, inbound = [], {}, {}
for p in feed.get("pilots", []):
    la, lo, gs = p.get("latitude"), p.get("longitude"), p.get("groundspeed") or 0
    if la is None or lo is None: continue
    pilots.append((la, lo))
    fp = p.get("flight_plan") or {}
    if gs < 50:
        a = nearest_ap(la, lo)
        if a: ground[a] = ground.get(a, 0) + 1
    elif fp.get("arrival"):
        arr = fp["arrival"].upper()
        inbound[arr] = inbound.get(arr, 0) + 1
traffic = {a: [ground.get(a, 0), inbound.get(a, 0)] for a in set(ground) | set(inbound)}

def traffic_near(loc, r):
    if not loc: return None
    return sum(1 for la, lo in pilots if abs(la - loc[0]) < r / 50 + 1 and nm(la, lo, *loc) <= r)

# ---------- controllers ----------
current, out = {}, []
state = load("state.json", {})
EV_APS, EV_BOOKED = event_context(datetime.datetime.now(datetime.timezone.utc))
for c in feed.get("controllers", []):
    cs = (c.get("callsign") or "").upper()
    m = SUFFIX.search(cs)
    if c.get("facility", 0) == 0 or not m or c.get("frequency") == "199.998":
        continue
    try:
        logon = parse_time(c["logon_time"])
    except Exception:
        continue
    key = f'{c.get("cid")}|{cs}|{logon.strftime("%Y-%m-%dT%H:%M:%SZ")}'
    prev = state.get(key)
    prev = prev if isinstance(prev, dict) else {"t": 0, "n": 0}
    t = traffic_near(locate(cs), RADIUS[m.group(1)])
    current[key] = {"s": now_s, "t": prev["t"] + (t or 0), "n": prev["n"] + (1 if t is not None else 0),
                    "ev": bool(prev.get("ev")) or in_event(cs, EV_APS, EV_BOOKED)}
    out.append({"cid": c.get("cid"), "freq": c.get("frequency"), "callsign": cs, "logon": logon.strftime("%Y-%m-%dT%H:%M:%SZ"),
                "atis": " ".join(c.get("text_atis") or [])[:400], "traffic": t})

# ---------- finished sessions ----------
stats = load("stats.json", {})
for k in ("callsign", "type", "cid", "traffic", "event"):
    stats.setdefault(k, {})
ended = 0
for key, v in state.items():
    if key in current:
        continue
    last_seen = v["s"] if isinstance(v, dict) else v
    cid, cs, logon = key.split("|", 2)
    try:
        mins = (iso_to_dt(last_seen) - iso_to_dt(logon)).total_seconds() / 60
    except Exception:
        continue
    if mins < 10 or mins > 16 * 60:   # ignore blips and runaway connections
        continue
    mm = round(mins)
    typ = SUFFIX.search(cs).group(1)
    if isinstance(v, dict) and v.get("ev"):
        # event sessions run longer than everyday ones; keep them apart so they don't skew habits
        el = stats["event"].setdefault(typ, [])
        el.append(mm)
        del el[:-1000]
        ended += 1
        continue
    for bucket, k, keep in (("callsign", cs, KEEP_PER_CALLSIGN), ("cid", cid, KEEP_PER_CALLSIGN), ("type", typ, KEEP_PER_TYPE)):
        lst = stats[bucket].setdefault(k, [])
        lst.append(mm)
        del lst[:-keep]
    # session length vs. how busy it was, to learn whether busy controllers stay longer
    if isinstance(v, dict) and v.get("n"):
        tl = stats["traffic"].setdefault(typ, [])
        tl.append([mm, round(v["t"] / v["n"], 1)])
        del tl[:-KEEP_PER_TYPE]
    ended += 1
stats["updated"] = now_s

# airports with an ATIS up (shown on the map like VATSIM Radar)
atis_aps = sorted({x for x in (find_ap(str(a.get("callsign", "")).upper().split("_")[0]) for a in feed.get("atis", [])) if x})

# ---------- weekly patterns ----------
pat = load("patterns.json", {})
pat.setdefault("samples", {}); pat.setdefault("cs", {}); pat.setdefault("ap", {})
pat["samples"][slot] = pat["samples"].get(slot, 0) + 1
ev_now = {k.split("|")[1] for k, v in current.items() if v.get("ev")}
for cs in {o["callsign"] for o in out} - ev_now:
    d = pat["cs"].setdefault(cs, {})
    d[slot] = d.get(slot, 0) + 1
for a, (g, i) in traffic.items():
    if a in AP:
        d = pat["ap"].setdefault(a, {})
        d[slot] = d.get(slot, 0) + g + i
pat.setdefault("seen", {})
for cs in {o["callsign"] for o in out}:
    pat["seen"][cs] = now_s[:10]
# Keep the patterns current: once a week every count (and the sample totals) shrinks by a quarter,
# so recent weeks matter most and someone who stops controlling fades below "usually on" in about
# 3 weeks. Positions nobody has used in 6 weeks are removed outright.
DECAY, FORGET_DAYS = 0.75, 42
last = pat.get("decayed")
if not last:
    pat["decayed"] = now_s
elif (now - datetime.datetime.strptime(last, "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=datetime.timezone.utc)).days >= 7:
    cutoff = (now - datetime.timedelta(days=FORGET_DAYS)).strftime("%Y-%m-%d")
    for cs in [c for c, d in pat["seen"].items() if d < cutoff]:
        pat["cs"].pop(cs, None); pat["seen"].pop(cs, None)
    for group in (pat["cs"], pat["ap"]):
        for k in list(group):
            d = {sl: round(v * DECAY, 2) for sl, v in group[k].items() if v * DECAY >= 0.5}
            if d: group[k] = d
            else: group.pop(k)
    pat["samples"] = {sl: round(v * DECAY, 2) for sl, v in pat["samples"].items()}
    pat["decayed"] = now_s
pat["updated"] = now_s

for name, obj in (("state.json", current), ("stats.json", stats), ("patterns.json", pat),
                  ("now.json", {"fetched": now_s, "controllers": out, "traffic": traffic, "atis": atis_aps})):
    with open(name, "w") as f:
        json.dump(obj, f, separators=(",", ":"))
print(f"{len(out)} controllers ({len(ev_now)} working events), {len(pilots)} pilots online; {ended} sessions recorded; slot {slot}")
