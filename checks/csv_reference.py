"""Stage 3 line server: independent CSV checks, spreadsheet damage and edits, plus locked reference schedules.

Written from the STAGE3.md grammar with Python's csv module; it shares no code with src/csv.ts or src/interchange.ts.
"""

import csv
import io
import json
import re
import runpy
import sys
from contextlib import redirect_stdout
from pathlib import Path
from random import Random


ROOT = Path(__file__).resolve().parents[1]
TASK_HEADER = ["id", "key", "title", "kind", "parent", "duration", "start_no_earlier_than", "predecessors",
               "early_start", "early_finish", "late_start", "late_finish", "total_float", "free_float", "critical"]
LINK_HEADER = ["id", "from", "to", "type", "lag", "critical"]
COMPUTED = set(TASK_HEADER[8:])

MONTH = r"(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*"
RISKY = [
    re.compile(r"[=+\-@\t\r\n']"),
    re.compile(r"[0-9.,]+(?:[eE][+-]?[0-9]+)?%?\Z"),
    re.compile(r"[0-9]+ [0-9]+/[0-9]+\Z"),
    re.compile("[$\u00a3\u00a5\u20ac]"),
    re.compile(r"[0-9]{1,4}[-/.][0-9]{1,2}(?:[-/.][0-9]{1,4})?(?:[T ][0-9:]+.*)?\Z", re.S),
    re.compile(r"[0-9]{1,2}:[0-9]{2}"),
    re.compile(MONTH + r"[-/. ]?[0-9]", re.I),
    re.compile(r"[0-9]{1,4}[-/. ]?" + MONTH + r"(?:[-/. ]?[0-9]{1,4})?\Z", re.I),
    re.compile(r"\([0-9.,]+\)\Z"),
    re.compile(r"[0-9.,]+[-+]\Z"),
    re.compile(r"(?:true|false)\Z", re.I),
]


def risky(text):
    return any(pattern.match(text) for pattern in RISKY)


def unescape(text):
    return text[1:] if text.startswith("'") and risky(text[1:]) else text


def coerce(cell):
    """What a spreadsheet does to an unquoted-looking cell on open and save (LibreOffice 24.2 observed, Excel documented)."""
    text = cell
    if text.startswith("'"):
        return text
    if text[:1] in "=+-@" and len(text) > 1:
        return "<formula>"
    if re.fullmatch(r"[0-9]+", text) and (text.startswith("0") and len(text) > 1 or len(text) > 15):
        return str(int(text)) if len(text) <= 15 else "%.5E" % int(text)
    if re.fullmatch(r"[0-9]*\.?[0-9]+[eE][+-]?[0-9]+", text):
        return "%.2E" % float(text)
    if re.fullmatch(r"[0-9]{1,3}(,[0-9]{3})+(\.[0-9]+)?", text) or re.fullmatch(r"[0-9.]+%", text):
        return "<number>"
    if text[:1] in "$\u00a3\u00a5\u20ac" and re.fullmatch(r".\s?[0-9.,]+", text):
        return "<currency>"
    if re.fullmatch(r"[0-9]{1,4}[-/.][0-9]{1,2}([-/.][0-9]{1,4})?", text) and not re.fullmatch(r"[0-9]{4}-[0-9]{2}-[0-9]{2}", text):
        return "<date>"
    if re.fullmatch(MONTH + r"[-/. ]?[0-9]{1,4}([-/. ][0-9]{1,4})?", text, re.I) or re.fullmatch(r"[0-9]{1,4}[-/. ]?" + MONTH + r"([-/. ]?[0-9]{1,4})?", text, re.I):
        return "<date>"
    if re.fullmatch(r"\([0-9.,]+\)", text) or re.fullmatch(r"[0-9.,]+[-+]", text):
        return "<number>"
    if re.fullmatch(r"[0-9]{1,2}:[0-9]{2}(:[0-9]{2})?", text) or re.fullmatch(r"[0-9]+ [0-9]+/[0-9]+", text):
        return "<number>"
    if text.lower() in ("true", "false"):
        return text.upper()
    return text


def write(rows, quote_all=False, terminator="\r\n"):
    """Independent writer for the documented rule: quote iff the field has a quote, comma, CR or LF, or edge whitespace."""
    out = []
    for row in rows:
        fields = []
        for field in row:
            if quote_all or re.search(r'[",\r\n]', field) or re.match(r"\s", field) or re.search(r"\s\Z", field):
                fields.append('"' + field.replace('"', '""') + '"')
            else:
                fields.append(field)
        out.append(",".join(fields) + terminator)
    return "".join(out)


def read(text):
    if text.startswith("\ufeff"):
        text = text[1:]
    return list(csv.reader(io.StringIO(text, newline=""), strict=True))


def check_export(query):
    errors = []
    for table, header in (("tasks", TASK_HEADER), ("links", LINK_HEADER)):
        text = query[table]
        if text.startswith("\ufeff") != bool(query.get("bom")):
            errors.append(f"{table}: BOM presence")
        rows = read(text)
        if not rows or rows[0] != header:
            errors.append(f"{table}: header {rows[:1]}")
        if any(len(row) != len(header) for row in rows):
            errors.append(f"{table}: ragged")
        body = text[1:] if text.startswith("\ufeff") else text
        if write(rows) != body:
            errors.append(f"{table}: bytes differ from the RFC 4180 rewrite")
        for number, row in enumerate(rows[1:], 2):
            for field in row:
                if field[:1] in ("=", "+", "-", "@", "\t", "\r", "\n"):
                    errors.append(f"{table} row {number}: formula-like cell {field!r}")
                if coerce(field) != field:
                    errors.append(f"{table} row {number}: spreadsheet would change {field!r} to {coerce(field)!r}")
    return errors


UNITS = {"d": "d", "day": "d", "days": "d", "h": "h", "hr": "h", "hrs": "h", "hour": "h", "hours": "h",
         "m": "m", "min": "m", "mins": "m", "minute": "m", "minutes": "m"}


def duration(text, per_day):
    text = text.strip()
    if text == "0":
        return 0
    total, seen, rest = 0, set(), text
    if not rest:
        raise ValueError("empty")
    while rest:
        match = re.match(r"\s*([0-9]+)(?:\.([0-9]+))?\s*([A-Za-z]+)\s*", rest)
        unit = UNITS[match.group(3).lower()]
        assert unit not in seen
        seen.add(unit)
        factor = {"d": per_day, "h": 60, "m": 1}[unit]
        fraction = match.group(2) or ""
        numerator = int(match.group(1) + fraction) * factor
        scale = 10 ** len(fraction)
        assert numerator % scale == 0, "inexact"
        total += numerator // scale
        rest = rest[match.end():]
    return total


def entries(cell, per_day):
    out = []
    for part in re.split(r"[,;]", cell):
        part = part.strip()
        if not part:
            continue
        match = re.fullmatch(r"(.*?)\s+(FS|SS|FF|SF)(?:\s*([+-])\s*(\S.*))?", part, re.I | re.S)
        if not match:
            out.append((part, "FS", 0))
            continue
        lag = duration(match.group(4), per_day) if match.group(3) else 0
        out.append((match.group(1).strip(), match.group(2).upper(), -lag if match.group(3) == "-" else lag))
    return out


def records(text):
    rows = read(text)
    header = [re.sub(r"[\s-]+", "_", name.strip().lower()) for name in rows[0]]
    result = []
    for row in rows[1:]:
        if not any(field.strip() for field in row):
            continue
        result.append({name: field for name, field in zip(header, row) if name})
    return result


def structured(text):
    return unescape(text.strip()).strip()


def decode(query):
    per_day = query["mpd"]
    tasks, links = [], []
    for row in records(query["tasks"]):
        kind = structured(row.get("kind", "")).lower()
        task = {"id": structured(row["id"]), "kind": "group" if kind == "group" else "leaf",
                "parent": structured(row.get("parent", "")) or None}
        title = unescape(row.get("title", "")).replace("\r\n", "\n").replace("\r", "\n")
        if title:
            task["title"] = title
        key = structured(row.get("key", ""))
        if key:
            task["key"] = key
        if task["kind"] == "leaf":
            task["duration"] = duration(structured(row["duration"]), per_day) if structured(row.get("duration", "")) else 0
            floor = structured(row.get("start_no_earlier_than", ""))
            if floor:
                task["floor"] = duration(floor, per_day)
        tasks.append(task)
        for source, kind, lag in entries(structured(row.get("predecessors", "")), per_day):
            links.append({"from": source, "to": task["id"], "type": kind, "lag": lag})
    if query.get("links") is not None:
        links = []
        for row in records(query["links"]):
            lag = structured(row.get("lag", ""))
            sign = -1 if lag.startswith("-") else 1
            links.append({"id": structured(row["id"]), "from": structured(row["from"]), "to": structured(row["to"]),
                          "type": structured(row.get("type", "")).upper() or "FS",
                          "lag": sign * duration(lag.lstrip("+-"), per_day) if lag else 0})
    return {"tasks": tasks, "links": links}


def damage(query):
    rng = Random(query["seed"])
    rows = read(query["text"])
    header = rows[0]
    variants = []
    variants.append(["bom+lf", "\ufeff" + write(rows, terminator="\n")])
    variants.append(["quote-all", write(rows, quote_all=True)])
    order = list(range(len(header)))
    rng.shuffle(order)
    spelled = []
    for index in order:
        name = header[index]
        style = rng.randrange(3)
        name = name.upper() if style == 0 else name.replace("_", " ").title() if style == 1 else name
        spelled.append(" " * rng.randrange(2) + name + " " * rng.randrange(2))
    variants.append(["reordered", write([spelled] + [[row[index] for index in order] for row in rows[1:]])])
    padded = [row + ["", "", ""] for row in rows] + [[""] * (len(header) + 3), [""] * (len(header) + 3)]
    variants.append(["trailing-blank", write(padded) + "\r\n"])
    embedded = write(rows).replace("\r\n", "\x00").replace("\n", "\r\n").replace("\x00", "\r\n")
    variants.append(["unix2dos", embedded])
    output = io.StringIO(newline="")
    writer = csv.writer(output, quoting=csv.QUOTE_NONNUMERIC, lineterminator="\r\n")
    for row in [spelled] + [[row[index] for index in order] for row in rows[1:]] + [[""] * len(header)]:
        writer.writerow(row)
    variants.append(["combined", "\ufeff" + output.getvalue()])
    semicolon = io.StringIO(newline="")
    csv.writer(semicolon, delimiter=";", lineterminator="\r\n").writerows(rows)
    variants.append(["semicolon", "\ufeff" + semicolon.getvalue()])
    return variants


def edit(query):
    """Apply seeded plausible user edits to an exported task table; compute the expected normalized plan independently."""
    rng = Random(query["seed"])
    per_day = query["mpd"]
    rows = read(query["tasks"])
    header, body = rows[0], rows[1:]
    col = {name: index for index, name in enumerate(header)}
    leaves = [row for row in body if structured(row[col["kind"]]) != "group"]
    notes = []
    target = rng.choice(leaves)
    minutes = rng.choice([0, 30, 90, 240, 480, 600, per_day * 2])
    spellings = [f"{minutes}m", f"{minutes} minutes"]
    if minutes % 60 == 0:
        spellings.append(f"{minutes // 60}h")
    if minutes % per_day == 0:
        spellings.append(f"{minutes // per_day}d")
    if minutes > per_day:
        whole_days, rest = divmod(minutes, per_day)
        spellings.append(f"{whole_days}d {rest}m" if rest else f"{whole_days} days")
    text = rng.choice(spellings)
    target[col["duration"]] = text
    target[col["kind"]] = "task" if minutes else "milestone"
    notes.append(f"duration {structured(target[col['id']])} {text}")
    titled = rng.choice(body)
    titled[col["title"]] = rng.choice(["=1+1", "Réviser «plan», \"v2\"\nnext line", "-5 days", "'quoted", "007"])
    notes.append(f"title {structured(titled[col['id']])}")
    removed = None
    if rng.random() < 0.5 and len(leaves) > 2:
        victim = rng.choice([row for row in leaves if row is not target])
        removed = structured(victim[col["id"]])
        body.remove(victim)
        for row in body:
            kept = [item for item in entries(structured(row[col["predecessors"]]), per_day) if item[0] != removed]
            row[col["predecessors"]] = ", ".join(spell(item, per_day) for item in kept)
        notes.append(f"remove {removed}")
    ids = [structured(row[col["id"]]) for row in body if structured(row[col["kind"]]) != "group"]
    new = {name: "" for name in header}
    new["id"], new["title"], new["kind"] = "new_task", "Added in a spreadsheet, with a comma", ""
    new["duration"] = rng.choice(["1d", "4h", "1.5h", "0.5d", "2d 30m"])
    sources = rng.sample(ids, min(len(ids), rng.randint(1, 3)))
    new["predecessors"] = ", ".join(spell((source, rng.choice(["FS", "SS", "FF", "SF"]), rng.choice([-240, -60, 0, 30, per_day])), per_day)
                                    for source in sources)
    body.insert(rng.randrange(len(body) + 1), [new[name] for name in header])
    notes.append(f"add new_task after {sources}")
    relinked = rng.choice([row for row in body if structured(row[col["predecessors"]])])
    items = entries(structured(relinked[col["predecessors"]]), per_day)
    first = items[0]
    items[0] = (first[0], first[1], -first[2] if first[2] else -60)
    relinked[col["predecessors"]] = "; ".join(spell(item, per_day) for item in items)
    notes.append(f"lag {structured(relinked[col['id']])}")
    text = write([header] + body)
    model = decode({"tasks": text, "mpd": per_day})
    return {"text": text, "removed": removed, "notes": notes, "expected": assign(model, query["links"], removed)}


def spell(item, per_day):
    source, kind, lag = item
    if kind == "FS" and lag == 0:
        return source
    if lag == 0:
        return f"{source} {kind}"
    sign = "-" if lag < 0 else "+"
    return f"{source} {kind}{sign}{abs(lag)}m"


def assign(model, existing, removed):
    """Link IDs by the documented pairing rule: per successor row, entries from the same predecessor reuse that pair's existing IDs in ascending order."""
    pool = {}
    for link in sorted(existing, key=lambda link: link["id"]):
        pool.setdefault((link["from"], link["to"]), []).append(link["id"])
    used = {link["id"] for link in existing}
    kept, pending = [], []
    for link in model["links"]:
        ids = pool.get((link["from"], link["to"]))
        if ids:
            kept.append({**link, "id": ids.pop(0)})
        else:
            pending.append(link)
    used |= {link["id"] for link in kept}
    for link in pending:
        base = f"{link['from']}-{link['to']}"
        candidate, n = base, 2
        while candidate in used:
            candidate, n = f"{base}-{n}", n + 1
        used.add(candidate)
        kept.append({**link, "id": candidate})
    leaves = [{"id": task["id"], "duration": task["duration"], **({"floor": task["floor"]} if "floor" in task else {})}
              for task in model["tasks"] if task["kind"] == "leaf"]
    return {"tasks": sorted(leaves, key=lambda task: task["id"]), "links": sorted(kept, key=lambda link: link["id"])}


def main():
    with redirect_stdout(sys.stderr):
        solve = runpy.run_path(str(ROOT / "checks" / "reference.py"))["load"]()[0]
    handlers = {"schedule": solve, "export": check_export, "decode": decode, "damage": damage, "edit": edit}
    for line in sys.stdin:
        print(json.dumps([handlers[kind](value) for kind, value in json.loads(line)], ensure_ascii=False), flush=True)


if __name__ == "__main__":
    main()
