"""Generate differential inputs and expected values using only the locked solver."""

import hashlib
import json
import runpy
import sys
from contextlib import redirect_stdout
from datetime import date, timedelta
from pathlib import Path
from random import Random


ROOT = Path(__file__).resolve().parents[1]
LOCK = "89ae2ce1f4e32e9cd66538b6abd006721ce4a29297410ae61ef451614e6859e8"
SEEDS = (9241, 33049, 51803, 78317, 102913)


def load():
    data = (ROOT / "lock.json").read_bytes()
    if hashlib.sha256(data).hexdigest() != LOCK:
        raise ValueError("stage 0 lock changed")
    verifier = ROOT / "verify.py"
    if hashlib.sha256(verifier.read_bytes()).hexdigest() != json.loads(data)["files"]["verify.py"]:
        raise ValueError("stage 0 verifier changed")
    with redirect_stdout(sys.stderr):
        api = runpy.run_path(str(verifier))
        return api["load"](), api["read"], api["same"]


def calendar(rng, number):
    year = rng.randint(2024, 2032)
    season = number % 5
    anchor = date(year, (3, 11, 1, 6, 9)[season], 8 if season == 0 else 1)
    sunday = anchor + timedelta(days=6 - anchor.weekday())
    first = sunday - timedelta(days=2)
    split = [[480, 720], [780, 1020]]
    shifts = rng.choice([split, [[540, 1020]], [[420, 660], [690, 930]]])
    start = rng.choice(["07:00", "09:45", "12:15", "15:30", "17:30"])
    return {
        "zone": "America/Chicago" if season < 3 else "UTC",
        "start": f"{first}T{start}",
        "until": str(first + timedelta(days=21)),
        "minutesPerDay": 480,
        "week": [shifts] * 5 + [[], []],
        "overrides": {
            str(sunday + timedelta(days=1)): [],
            str(sunday + timedelta(days=2)): [[570, 690], [750, 900]],
            str(sunday + timedelta(days=6)): rng.choice([[], [[540, 720]]]),
        },
    }


def networks():
    for seed in SEEDS:
        rng = Random(seed)
        for number in range(50):
            cal = calendar(rng, number)
            ids = rng.sample(list("AEFGL_abdeghjkmnopqrs"), rng.randint(5, 14))
            tasks, links = [], []
            for i, key in enumerate(ids):
                duration = rng.choice([0, 0, 15, 45, 90, 120, 240, 360, 480, 720, 960])
                task = {"id": key, "duration": duration if i else 960}
                if rng.randrange(3) == 0:
                    task["floor"] = rng.choice([0, 60, 180, 480, 960, 1440])
                tasks.append(task)
                for source in rng.sample(ids[:i], rng.randint(0, min(i, 3))):
                    links.append({
                        "id": f"dep-{len(links)}", "from": source, "to": key,
                        "type": rng.choice(["FS", "FS", "SS", "FF", "SF"]),
                        "lag": rng.choice([-240, -60, -15, 0, 0, 0, 30, 90, 240]),
                    })
            rng.shuffle(tasks)
            rng.shuffle(links)
            yield f"{seed}/{number}", {"version": 1, "calendar": cal, "tasks": tasks, "links": links}


def probes(calendars):
    short = calendars["short"]
    for field, value in [
        ("zone", "Unassigned"), ("start", "2026-02-29T09:00"), ("until", "2026-01-05"),
        ("minutesPerDay", 0), ("overrides", {"2026-01-06": []}),
    ]:
        yield field, {"version": 1, "calendar": short | {field: value}, "tasks": [], "links": []}
    for season, day, start in [("spring", "2028-03-12", "02:15"), ("fall", "2028-11-05", "01:15")]:
        sunday = short | {
            "zone": "America/Chicago", "start": f"{day}T{start}",
            "until": str(date.fromisoformat(day) + timedelta(days=1)),
            "week": [[]] * 6 + [[[0, 45], [180, 300]]],
        }
        yield f"{season}-start", {"version": 1, "calendar": sunday, "tasks": [], "links": []}
        yield f"{season}-break", {
            "version": 1, "calendar": sunday | {"start": f"{day}T00:00"},
            "tasks": [{"id": "cover", "duration": 45}, {"id": "day", "duration": 120}],
            "links": [{"id": "relief", "from": "cover", "to": "day", "type": "FS", "lag": 0}],
        }
    yield "midnight", {
        "version": 1,
        "calendar": short | {"until": "2026-01-07", "week": [
            [[1320, 1440]], [[0, 120], [120, 180]], [], [], [], [], [],
        ]},
        "tasks": [{"id": "shift", "duration": 120}, {"id": "relief", "duration": 180}],
        "links": [{"id": "rotate", "from": "shift", "to": "relief", "type": "FS", "lag": 0}],
    }
    yield "late-kickoff", {
        "version": 1, "calendar": calendars["tiny"],
        "tasks": [{"id": "test", "duration": 1}, {"id": "signal", "duration": 0, "floor": 4},
                  {"id": "track", "duration": 1}, {"id": "other", "duration": 5}],
        "links": [{"id": "sync", "from": "test", "to": "signal", "type": "SF", "lag": 0},
                  {"id": "record", "from": "signal", "to": "track", "type": "FS", "lag": 0}],
    }


def main():
    solve, read, same = load()
    calendars = read("fixtures/calendars.json")
    cases = []
    for file in ("release", "schedules", "diagnostics"):
        for case in read(f"fixtures/{file}.json"):
            plan = {"version": 1, "calendar": calendars[case["calendar"]],
                    "tasks": case["tasks"], "links": case["links"]}
            expected = solve(plan)
            same(case["name"], expected, case["expected"])
            cases.append(["handwritten", case["name"], plan, expected])
    for name, plan in networks():
        cases.append(["seeded", name, plan, solve(plan)])
    for name, plan in probes(calendars):
        cases.append(["probe", name, plan, solve(plan)])
    json.dump(cases, sys.stdout)


if __name__ == "__main__":
    main()
