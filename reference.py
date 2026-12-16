"""Small-plan oracle: literal work slots and repeated endpoint repairs."""

from collections import Counter, defaultdict
from datetime import UTC, date, datetime, timedelta


class Diagnostic(Exception):
    def __init__(self, code, **details):
        self.value = {"error": code, **details}


def minute(value):
    return type(value) is int and abs(value) < 2**53


def checked(value):
    if not minute(value):
        raise Diagnostic("MinuteOverflow")
    return value


def local_time(wall, zone):
    candidates = set()
    for fold in (0, 1):
        candidate = wall.replace(tzinfo=zone, fold=fold).astimezone(UTC)
        if candidate.astimezone(zone).replace(tzinfo=None) == wall:
            candidates.add(candidate)
    if len(candidates) != 1:
        raise Diagnostic("InvalidWallTime", local=wall.isoformat(timespec="minutes"),
                         reason="ambiguous" if candidates else "missing")
    return candidates.pop().astimezone(zone)


def parse(value, kind, field):
    try:
        result = kind.fromisoformat(value)
    except (TypeError, ValueError):
        raise Diagnostic("InvalidCalendar", field=field) from None
    if kind is datetime:
        valid = result.tzinfo is None and not result.second and not result.microsecond
        valid = valid and result.isoformat(timespec="minutes") == value
    else:
        valid = result.isoformat() == value
    if not valid:
        raise Diagnostic("InvalidCalendar", field=field)
    return result


def validate_day(shifts, field):
    previous = 0
    for begin, end in shifts:
        if not (minute(begin) and minute(end) and previous <= begin < end <= 1440):
            raise Diagnostic("InvalidCalendar", field=field)
        previous = end


def work_slots(calendar, zones):
    zone = zones.get(calendar["zone"])
    if zone is None:
        raise Diagnostic("InvalidCalendar", field="zone")
    start = parse(calendar["start"], datetime, "start")
    day = start.date()
    stop = parse(calendar["until"], date, "until")
    if day >= stop:
        raise Diagnostic("InvalidCalendar", field="until")
    if not minute(calendar["minutesPerDay"]) or calendar["minutesPerDay"] <= 0:
        raise Diagnostic("InvalidCalendar", field="minutesPerDay")
    week = calendar["week"]
    if len(week) != 7:
        raise Diagnostic("InvalidCalendar", field="week")
    for shifts in week:
        validate_day(shifts, "week")
    for key, shifts in sorted(calendar["overrides"].items()):
        if not day <= parse(key, date, "overrides") < stop:
            raise Diagnostic("InvalidCalendar", field="overrides")
        validate_day(shifts, "overrides")
    local_time(start, zone)
    slots = []
    tick = timedelta(minutes=1)
    while day < stop:
        midnight = datetime.combine(day, datetime.min.time())
        shifts = calendar["overrides"].get(day.isoformat(), week[day.weekday()])
        for begin, end in shifts:
            left = local_time(midnight + begin * tick, zone)
            right = local_time(midnight + end * tick, zone)
            if left.utcoffset() != right.utcoffset():
                raise Diagnostic("InvalidWallTime", reason="transition",
                                 local=left.replace(tzinfo=None).isoformat(timespec="minutes"))
            while left < right:
                if left.replace(tzinfo=None) >= start:
                    slots.append((left, left + tick))
                left += tick
        day += timedelta(days=1)
    if not slots:
        raise Diagnostic("NoWork")
    return slots


def reject_cycles(tasks, links):
    outgoing = defaultdict(list)
    for link in links:
        outgoing[link["from"]].append((link["to"], link["id"]))
    path, edges, done = [], [], set()

    def visit(node):
        path.append(node)
        for target, edge in sorted(outgoing[node]):
            if target in path:
                at = path.index(target)
                raise Diagnostic("Cycle", tasks=path[at:] + [target], links=edges[at:] + [edge])
            if target not in done:
                edges.append(edge)
                visit(target)
                edges.pop()
        path.pop()
        done.add(node)

    for key in tasks:
        if key not in done:
            visit(key)


def graph(plan):
    for values, code in [(plan["tasks"], "DuplicateTask"), (plan["links"], "DuplicateLink")]:
        counts = Counter(item["id"] for item in values)
        duplicates = [key for key, count in counts.items() if count > 1]
        if duplicates:
            raise Diagnostic(code, id=min(duplicates))
    tasks = {t["id"]: t for t in sorted(plan["tasks"], key=lambda t: t["id"])}
    links = sorted(plan["links"], key=lambda link: link["id"])
    for key, task in tasks.items():
        if any(not minute(x) or x < 0 for x in (task["duration"], task.get("floor", 0))):
            raise Diagnostic("InvalidTask", id=key)
    for link in links:
        if link["type"] not in ("FS", "SS", "FF", "SF") or not minute(link["lag"]):
            raise Diagnostic("InvalidLink", id=link["id"])
        for endpoint in (link["from"], link["to"]):
            if endpoint not in tasks:
                raise Diagnostic("MissingTask", link=link["id"], task=endpoint)
    reject_cycles(tasks, links)
    return tasks, links


def margin(times, link):
    pred, succ = link["type"]
    required = checked(times[link["from"]][pred] + link["lag"])
    return checked(times[link["to"]][succ] - required)


def relax(times, links, *, late):
    while True:
        changed = False
        for link in links:
            slack = margin(times, link)
            if slack < 0:
                task = times[link["from"] if late else link["to"]]
                for end in ("S", "F"):
                    task[end] = checked(task[end] + (slack if late else -slack))
                changed = True
        if not changed:
            return times


def rendered(times, links, slots):
    opening = {key for key, ends in times.items() if ends["S"] < ends["F"]}
    while True:
        size = len(opening)
        for link in links:
            source = link["from"]
            if source not in opening or link["lag"] or margin(times, link):
                continue
            if link["type"][0] == "S" or times[source]["S"] == times[source]["F"]:
                opening.add(link["to"])
        if len(opening) == size:
            break

    def close(x):
        return slots[x - 1][1] if x else slots[0][0]

    stamps = {}
    for key, pair in times.items():
        s, f = pair["S"], pair["F"]
        begin = slots[s][0] if key in opening else close(s)
        stamps[key] = [begin, close(f) if f > s else begin]
    return stamps


def stamp(value):
    return value.isoformat(timespec="minutes")


def schedule(plan, zones):
    slots = work_slots(plan["calendar"], zones)
    tasks, links = graph(plan)
    early = {}
    for key, task in tasks.items():
        s = task.get("floor", 0)
        early[key] = {"S": s, "F": checked(s + task["duration"])}
    relax(early, links, late=False)
    finish = max((pair["F"] for pair in early.values()), default=0)
    if finish > len(slots):
        raise Diagnostic("WindowExceeded", needed=finish, available=len(slots))
    late = {k: {"S": finish - t["duration"], "F": finish} for k, t in tasks.items()}
    relax(late, links, late=True)
    first = rendered(early, links, slots)
    last = rendered(late, links, slots)
    critical = [k for k in tasks if early[k] == late[k]]
    critical_links = []
    rows = []
    for key, task in tasks.items():
        es, ef = early[key]["S"], early[key]["F"]
        ls, lf = late[key]["S"], late[key]["F"]
        drivers = ["project"] if es == 0 else []
        if es == task.get("floor"):
            drivers.append("floor")
        free = finish - ef
        for edge in links:
            if edge["from"] == key:
                free = min(free, margin(early, edge))
            if edge["to"] == key and margin(early, edge) == 0:
                drivers.append("link:" + edge["id"])
                if key in critical and edge["from"] in critical:
                    critical_links.append(edge["id"])
        rows.append([key, es, ef, ls, lf, ls - es, free, drivers,
                     list(map(stamp, first[key] + last[key]))])
    end = max((pair[1] for pair in first.values()), default=slots[0][0])
    return {"finish": [finish, stamp(end)], "criticalTasks": critical,
            "criticalLinks": sorted(critical_links), "rows": rows}


def solve(plan, zones):
    try:
        return schedule(plan, zones)
    except Diagnostic as error:
        return error.value
