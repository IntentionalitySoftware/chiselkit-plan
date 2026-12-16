"""Offline stage-0 check. Never writes answers or refreshes the lock."""

import hashlib
import io
import json
import runpy
import sys
from copy import deepcopy
from itertools import product
from pathlib import Path
from random import Random
from zoneinfo import ZoneInfo


ROOT = Path(__file__).resolve().parent
TZ = Path("/usr/share/zoneinfo")


def read(path):
    return json.loads((ROOT / path).read_bytes())


def same(label, actual, expected):
    if json.dumps(actual, sort_keys=True) != json.dumps(expected, sort_keys=True):
        raise AssertionError(f"{label}: expected {expected!r}, got {actual!r}")


def locked_bytes(path, digest):
    data = path.read_bytes()
    same(str(path), hashlib.sha256(data).hexdigest(), digest)
    return data


def load():
    lock = read("lock.json")
    same("implementation", sys.implementation.name, "cpython")
    same("python", list(sys.version_info[:3]), lock["python"])
    same("tzdb", (TZ / "+VERSION").read_text().strip(), lock["tzdb"])
    zones = {}
    for key, digest in lock["zones"].items():
        data = locked_bytes(TZ / key, digest)
        zones[key] = ZoneInfo.from_file(io.BytesIO(data), key=key)
    files = ["reference.py", "verify.py", "CONTRACT.md", "PROFILES.md",
             "LICENSES.md", "DEVIATIONS.md"]
    files += [str(path.relative_to(ROOT)) for path in (ROOT / "fixtures").glob("*.json")]
    same("locked file list", sorted(files), sorted(lock["files"]))
    for key, digest in lock["files"].items():
        locked_bytes(ROOT / key, digest)
    print(f"Locked CPython {sys.version.split()[0]}, tzdb {lock['tzdb']}, "
          f"{len(zones)} zones, {len(files)} files")
    reference = runpy.run_path(str(ROOT / "reference.py"))["solve"]
    return lambda plan: reference(plan, zones)


def check_order(solve, name, plan, expected=None):
    original = deepcopy(plan)
    output = solve(plan)
    same(name + " unchanged", plan, original)
    if expected is not None:
        same(name, output, expected)
    original["tasks"].reverse()
    original["links"].reverse()
    same(name + " reversed", solve(original), output)
    return output


def tiny_plans(calendar):
    seeds = read("fixtures/seeds.json")
    for seed in seeds["tiny"]:
        rng = Random(seed)
        for number in range(seeds["plansPerSeed"]):
            ids = rng.sample(list("abc"), 3)
            tasks = []
            for key in ids:
                task = {"id": key, "duration": rng.randint(0, 3)}
                if rng.randrange(2):
                    task["floor"] = rng.randint(0, 2)
                tasks.append(task)
            links = []
            for i, j in [(0, 1), (1, 2), (0, 2)]:
                if rng.randrange(5):
                    links.append({"id": ids[i] + ids[j], "from": ids[i], "to": ids[j],
                                  "type": rng.choice(["FS", "SS", "FF", "SF"]),
                                  "lag": rng.randint(-2, 2)})
            yield f"{seed}/{number}", {"version": 1, "calendar": calendar,
                                       "tasks": tasks, "links": links}


def enumerate_starts(name, plan, result):
    tasks = sorted(plan["tasks"], key=lambda task: task["id"])
    keys = [task["id"] for task in tasks]
    durations = [task["duration"] for task in tasks]
    choices = [range(t.get("floor", 0), 17 - t["duration"]) for t in tasks]
    links = [(keys.index(link["from"]), keys.index(link["to"]), link["type"], link["lag"])
             for link in plan["links"]]
    feasible = []
    tried = 0
    for starts in product(*choices):
        tried += 1
        ends = tuple(s + d for s, d in zip(starts, durations))
        endpoints = {"S": starts, "F": ends}
        if all(endpoints[kind[1]][j] - endpoints[kind[0]][i] >= lag
               for i, j, kind, lag in links):
            feasible.append((starts, max(ends)))
    best = min(f for _, f in feasible)
    optimal = [s for s, f in feasible if f == best]
    earliest = tuple(map(min, zip(*(s for s, _ in feasible))))
    latest = tuple(map(max, zip(*optimal)))
    same(name + " simultaneous extrema", earliest in optimal and latest in optimal, True)
    same(name + " project finish", result["finish"][0], best)
    expected = []
    for i, key in enumerate(keys):
        alone = max(s[i] for s in optimal if s[:i] + s[i+1:] == earliest[:i] + earliest[i+1:])
        start, last, size = earliest[i], latest[i], durations[i]
        expected.append([key, start, start + size, last, last + size, last - start, alone - start])
    same(name + " ES EF LS LF total free", [row[:7] for row in result["rows"]], expected)
    same(name + " critical", result["criticalTasks"], [row[0] for row in expected if not row[5]])
    return tried, len(feasible)


def controls(solve, cases):
    def reject(name, fault, broken, field):
        expected = cases[name][1]
        actual_field, expected_field = field(broken), field(expected)
        if actual_field == expected_field:
            raise AssertionError(f"ineffective control: {fault}")
        try:
            same(name, broken, expected)
        except AssertionError:
            print(f"Rejected {fault}: {expected_field} -> {actual_field}")
            return
        raise AssertionError(f"checker missed {fault}")

    def row(output, key):
        return next(item for item in output["rows"] if item[0] == key)

    lag = deepcopy(cases["endpoints"][0])
    edge = next(item for item in lag["links"] if item["id"] == "overlap")
    edge["lag"] *= -1
    reject("endpoints", "wrong lag sign (fs ES)", solve(lag), lambda out: row(out, "fs")[1])
    holiday = deepcopy(cases["handoff"][0])
    del holiday["calendar"]["overrides"]["2026-03-09"]
    reject("handoff", "skipped holiday (resume start)", solve(holiday),
           lambda out: row(out, "resume")[8][0])
    tied = solve(cases["tie"][0])
    row(tied, "ship")[7].remove("link:web-ready")
    reject("tie", "missed tie (ship drivers)", tied, lambda out: row(out, "ship")[7])


def main():
    solve = load()
    calendars = read("fixtures/calendars.json")
    cases = {}
    for file in ("release", "schedules", "diagnostics"):
        for case in read(f"fixtures/{file}.json"):
            name = case["name"]
            same(name + " unique", name in cases, False)
            plan = {"version": 1, "calendar": calendars[case["calendar"]],
                    "tasks": case["tasks"], "links": case["links"]}
            cases[name] = plan, case["expected"]
            check_order(solve, name, plan, case["expected"])
    base = deepcopy(cases["release"][0])
    next(task for task in base["tasks"] if task["id"] == "design")["floor"] = 2400
    same("only start floor changes", base, cases["release-slip"][0])
    print(f"{len(cases)} handwritten cases, reversed order and input preservation OK")
    for key in ("release", "release-slip"):
        print(key, cases[key][1]["finish"], cases[key][1]["criticalLinks"])
    tried, feasible = enumerate_starts("bridge", *cases["bridge"])
    count = 1
    for name, plan in tiny_plans(calendars["tiny"]):
        result = check_order(solve, name, plan)
        n, m = enumerate_starts(name, plan, result)
        tried += n
        feasible += m
        count += 1
    print(f"Exhaustive: {count} tiny plans, {tried} start vectors, {feasible} feasible")
    controls(solve, cases)
    print("Stage 0 PASS")


if __name__ == "__main__":
    main()
