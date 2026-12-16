"""Stage 2 line server: locked reference schedules, canonical digests and slot counts."""

import hashlib
import io
import json
import runpy
import sys
from bisect import bisect_right
from contextlib import redirect_stdout
from datetime import datetime
from pathlib import Path
from zoneinfo import ZoneInfo


ROOT = Path(__file__).resolve().parents[1]
TZ = Path("/usr/share/zoneinfo")


def load():
    with redirect_stdout(sys.stderr):
        solve, read, _ = runpy.run_path(str(ROOT / "checks" / "oracle.py"))["load"]()
    lock = read("lock.json")
    zones = {}
    for key, digest in lock["zones"].items():
        data = (TZ / key).read_bytes()
        if hashlib.sha256(data).hexdigest() != digest:
            raise ValueError(f"zone {key} changed")
        zones[key] = ZoneInfo.from_file(io.BytesIO(data), key=key)
    source = (ROOT / "reference.py").read_bytes()
    if hashlib.sha256(source).hexdigest() != lock["files"]["reference.py"]:
        raise ValueError("reference changed")
    reference = runpy.run_path(str(ROOT / "reference.py"))
    return solve, reference["work_slots"], reference["Diagnostic"], zones


def main():
    solve, work_slots, diagnostic, zones = load()
    slots_by_calendar = {}

    def worked(calendar, text):
        key = json.dumps(calendar, sort_keys=True)
        if key not in slots_by_calendar:
            try:
                slots_by_calendar[key] = [end for _, end in work_slots(calendar, zones)], work_slots(calendar, zones)[0][0]
            except diagnostic:
                slots_by_calendar[key] = None
        if slots_by_calendar[key] is None:
            return None
        ends, first = slots_by_calendar[key]
        at = datetime.fromisoformat(text)
        if at < first or at > ends[-1]:
            return None
        return bisect_right(ends, at)

    def answer(query):
        kind, value = query
        if kind == "schedule":
            return solve(value)
        if kind == "digest":
            text = json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=False)
            return hashlib.sha256(text.encode()).hexdigest()
        if kind == "work":
            return worked(*value)
        raise ValueError(kind)

    for line in sys.stdin:
        print(json.dumps([answer(query) for query in json.loads(line)]), flush=True)


if __name__ == "__main__":
    main()
