#!/usr/bin/env python3
"""Snapshot who is controlling on VATSIM right now and learn how long sessions last.

Run every few minutes by GitHub Actions. Reads/writes, in the working folder:
  state.json  - controllers seen online last run (to notice when a session ends)
  stats.json  - finished session lengths in minutes, per callsign and per position type
  now.json    - the trimmed live controller list the web page reads
Standard library only.
"""
import json, os, re, sys, urllib.request, datetime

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
    dt = datetime.datetime.fromisoformat(s)
    return dt.replace(tzinfo=datetime.timezone.utc)

try:
    status = get("https://status.vatsim.net/status.json")
    feed_url = status["data"]["v3"][0]
except Exception:
    feed_url = "https://data.vatsim.net/v3/vatsim-data.json"
feed = get(feed_url)

now = datetime.datetime.now(datetime.timezone.utc)
now_s = now.strftime("%Y-%m-%dT%H:%M:%SZ")
SUFFIX = re.compile(r"_(DEL|GND|TWR|RMP|APP|DEP|CTR|FSS)$")

current, out = {}, []
for c in feed.get("controllers", []):
    cs = (c.get("callsign") or "").upper()
    if c.get("facility", 0) == 0 or not SUFFIX.search(cs) or c.get("frequency") == "199.998":
        continue
    try:
        logon = parse_time(c["logon_time"])
    except Exception:
        continue
    key = f'{c.get("cid")}|{cs}|{logon.strftime("%Y-%m-%dT%H:%M:%SZ")}'
    current[key] = now_s
    out.append({"cid": c.get("cid"), "callsign": cs, "logon": logon.strftime("%Y-%m-%dT%H:%M:%SZ"),
                "atis": " ".join(c.get("text_atis") or [])[:400]})

state = load("state.json", {})
stats = load("stats.json", {"callsign": {}, "type": {}})
stats.setdefault("cid", {})
ended = 0
for key, last_seen in state.items():
    if key in current:
        continue
    cid, cs, logon = key.split("|", 2)
    try:
        mins = (iso_to_dt(last_seen) - iso_to_dt(logon)).total_seconds() / 60
    except Exception:
        continue
    # ignore blips and runaway connections
    if mins < 10 or mins > 16 * 60:
        continue
    m = round(mins)
    lst = stats["callsign"].setdefault(cs, [])
    lst.append(m)
    del lst[:-KEEP_PER_CALLSIGN]
    # per controller (VATSIM ID only, no names): their own habits are the best predictor
    pl = stats["cid"].setdefault(cid, [])
    pl.append(m)
    del pl[:-KEEP_PER_CALLSIGN]
    t = SUFFIX.search(cs).group(1)
    tl = stats["type"].setdefault(t, [])
    tl.append(m)
    del tl[:-KEEP_PER_TYPE]
    ended += 1

stats["updated"] = now_s
with open("state.json", "w") as f:
    json.dump(current, f, separators=(",", ":"))
with open("stats.json", "w") as f:
    json.dump(stats, f, separators=(",", ":"))
with open("now.json", "w") as f:
    json.dump({"fetched": now_s, "controllers": out}, f, separators=(",", ":"))
print(f"{len(out)} controllers online, {ended} sessions ended and recorded")
