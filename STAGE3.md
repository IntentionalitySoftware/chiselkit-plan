# Stage 3 · typed CSV import and export

Plan reads and writes CSV as **tasks and links**, not cells. An import is
validated as a whole, returned as a preview, and applied as one atomic,
undoable Plan edit through the stage 2 edit path. An export carries the
authored plan plus read-only computed dates, and survives a spreadsheet open
and save. Pure TypeScript in [`src/csv.ts`](src/csv.ts) and
[`src/interchange.ts`](src/interchange.ts); no host clock, locale, file
system or network. The calendar and project come from the plan being edited,
never from the file.

This document supersedes the CSV section of [PROFILES.md](PROFILES.md),
which is a locked stage 0 file and is left unchanged. Plan still reads that
profile's headers (`duration_minutes`, `floor_minutes`, `from_id`,
`to_id`, `lag_minutes` and the `*_minutes` computed suffix) as
aliases. Microsoft Project XML and iCalendar are not implemented.

## Check locally

```sh
python3 -IB verify.py        # stage 0, unchanged
npm run check                # stage 1, unchanged
npm run check:stage2         # stage 2, including the portability transcript
npm run check:stage3         # this stage
```

On Ubuntu, run the Python checks through `checks/linux-tzdb.sh` (see
[Linux zone data](#linux-zone-data)), e.g.
`checks/linux-tzdb.sh npm run check:stage3`.

## Tasks table

One header row, then one row per task. Header names are matched after
trimming, lowercasing and turning spaces and hyphens into `_`, so
`Start No Earlier Than` is `start_no_earlier_than`. Column order is free.
Only `id` is required.

| Column | Meaning on import |
| --- | --- |
| `id` | Stable task ID, `[A-Za-z0-9_-]+`, required, unique. Rows are matched to existing tasks by exact ID. |
| `key` | Optional unique key (ID syntax). Empty clears it. |
| `title` (alias `name`) | Text, kept exactly (no trimming). Empty clears it. |
| `kind` | `task` (or `leaf`), `milestone` or `group` (or `summary`). Empty: an existing task keeps its kind; a new task is a group if another row names it as parent, otherwise a task. |
| `parent` | Reference to a group (see [References](#references)). Empty means top level. |
| `duration` | Working duration with units (below). Required for a new task; empty for groups. A milestone may leave it empty (0) and must not be nonzero. |
| `start_no_earlier_than` (alias `snet`) | Empty: no floor. A working offset from project start (`5d`), or a local date or date-time (below). |
| `predecessors` (alias `predecessor`) | This task's **incoming** links (below). |
| `early_start`, `early_finish`, `late_start`, `late_finish`, `total_float`, `free_float`, `critical` | Computed, read-only. Ignored on import (see [Computed columns](#computed-columns)). |

A column that is absent leaves that field unchanged on existing tasks.
Sibling order follows row order; tasks kept but absent from the file keep
their place after their nearest preceding sibling. Groups roll up and take
no links, durations or floors.

## Links table

A separate table keyed by link ID, used instead of the `predecessors`
column (supplying both is `ConflictingLinkSources`).

| Column | Meaning |
| --- | --- |
| `id` | Link ID. Existing ID: update. New ID: add. Empty: add with a generated ID. |
| `from`, `to` (aliases `from_id`, `to_id`) | Task references, required. |
| `type` | `FS`, `SS`, `FF` or `SF`, any case. Empty: unchanged, or `FS` for a new link. |
| `lag` | Signed working duration (`2d`, `+2d`, `-4h`, `0`). Empty is 0. |
| `critical` | Computed, ignored. |

A links table can be imported alone (tasks unchanged) or with a tasks table
that has no `predecessors` column.

## Grammar

```text
duration    = "0" | term { ws term }            ; each unit at most once, any order
term        = digits [ "." digits ] ws unit
unit        = "d" | "day" | "days"              ; × calendar.minutesPerDay
            | "h" | "hr" | "hrs" | "hour" | "hours"   ; × 60
            | "m" | "min" | "mins" | "minute" | "minutes"
lag         = [ "+" | "-" ] duration            ; links table
predecessors= [ entry { ( "," | ";" ) entry } ]  ; empty entries are skipped
entry       = ref [ ws+ type [ ws sign ws duration ] ]
type        = "FS" | "SS" | "FF" | "SF"         ; any case; default FS
sign        = "+" | "-"
```

Units are case-insensitive. A bare number other than `0` is rejected
(`InvalidDuration`, reason `unit`): `3` could mean minutes or days.
Fractions are allowed only when they convert to whole minutes (`1.5h` = 90,
`0.5d` = 240 at 480 minutes per day; `0.3m` is `inexact`). Days always
use the **target plan's** `minutesPerDay`; nothing counts calendar dates.

Examples: `design, build FS+2d, qa SS-4h` gives three links into this task:
FS 0 from `design`, FS +960 from `build` and SS −240 from `qa` (at 480
minutes per day). `qa ff - 1d; build sf+90m` is also valid. A lag needs a
type before it, because IDs may contain `-` (`design-2d` is an ID).

**Floors.** `start_no_earlier_than` accepts a duration (an exact working
offset) or `YYYY-MM-DD`, `YYYY-MM-DDTHH:MM` or `YYYY-MM-DD HH:MM`, optionally
with `Z` or `±HH:MM`. Without an offset the time is local in the plan's zone;
a missing (spring) or repeated (fall) local time is rejected. A date means
local midnight. The floor is the number of working minutes completed by that
instant, so a task's start is never earlier than the date and never later
than the next working minute. A milestone shows its floor at the close of
the preceding work, so a milestone date that falls in non-working time is
rejected (reason `milestone`) rather than weakened; give an offset or a
working instant. A date before the first working minute gives floor 0 with
`FloorBeforeStart`; a date past the window is rejected. Exports always write
the floor as an offset, which is exact.

### References

`parent`, `from`, `to` and predecessor entries match, in order: a task ID
in the resulting plan, then a key, then an exact title. Several matches are
`Ambiguous` with the choices. References cannot contain `,` or `;`.

### Matching links in the `predecessors` column

The cell is authoritative for that row's incoming links. Entries from the
same predecessor reuse that pair's existing link IDs in ascending ID order;
changing a type or lag keeps the ID. Extra entries become new links with ID
`<from>-<to>`, then `-2`, `-3`… skipping every ID in the plan before or
after the import. Existing incoming links not listed are removed. Rows absent
from the file keep their incoming links.

## Rows absent from the file

Rows absent from a tasks table, and link IDs absent from a links table, are
**kept** by default. The preview lists them under `tasks.absent` /
`links.absent` with an `AbsentRows` warning. Pass `removeMissing: true` to
remove them instead; they then appear under `remove`, together with links
to removed tasks. Removing a group whose child stays in the file is
`MissingParent`. A links-only import never removes tasks.

## Preview, apply and undo

`previewCsv(plan, {tasks?, links?}, zones, {removeMissing?})` returns
`{ok: true, value}` (or `InvalidRequest` for a malformed call) with:

```text
{ base, digest, blocked, removeMissing,
  tasks: {add, change: [{id, fields: {name: [before, after]}}], remove, absent},
  links: {add, change, remove, absent},
  outline: [{parent, before, after}],      // sibling order changes
  finish: {before, after} | null, critical: {tasks, links} | null,
  problems: [...], edit: {op: "applyPatch", base, edits} | null }
```

Nothing changes. Every problem is collected, not just the first. If no
problem blocks, `edit` is one `applyPatch` edit pinned to the current
digest: applying it later through `applyEdits` or Brain is the confirmed
commit, and it is refused with `Conflict` if the plan changed since the
preview (so a preview commits once or not at all). `importCsv` previews and
applies in one call, returning the stage 2 `{state, changes}` plus the
warnings, or `ImportBlocked` with the blocking problems and no change.
`changes.previous` undoes the whole import as one batch. Re-importing an
unchanged export is a no-op (`edits: []`).

## Problems

Each problem is `{severity: "block" | "warn", code, message, table, row,
line, column, cell, value, ...details}`. `row` is the spreadsheet row
(header is row 1, blank rows count); `line` is the physical line where the
record starts; `cell` is like `D7`; `value` is the cell text (first 200
characters).

| Code | Severity | When |
| --- | --- | --- |
| `Malformed` | block | Unterminated quote, quote inside an unquoted field, text after a closing quote (`reason`). |
| `MissingHeader`, `MissingColumn`, `DuplicateColumn` | block | No header; no `id` (tasks) or `from`/`to` (links); two headers for one field. |
| `UnsupportedColumn` | block | Unknown header that looks schedule-bearing (start, finish, deadline, constraint, resource, work, actual, baseline, …). Never dropped silently. |
| `IgnoredColumn` | warn | Any other unknown header, or a blank header over non-empty cells. |
| `RaggedRow` | block | Fewer fields than the header, or extra non-empty fields. Extra empty fields are fine. |
| `TooLarge` | block | More than 4,000,000 characters or 10,000 data rows per table. |
| `Delimiter` | warn | The header row has no comma but has `;` or a tab (a spreadsheet locale); the file is read with that delimiter. |
| `ReplacementCharacter` | warn | U+FFFD in the text: probably decoded with the wrong encoding. |
| `MissingId`, `InvalidId`, `DuplicateId` | block | `InvalidId` carries `suggest` when the text looks like a spreadsheet rendering of an existing ID (`7.00E+00` for `007`). |
| `ChangedId` | block | A new ID equal to an absent existing ID as a number (`7` for `007`) or up to case. Plan IDs are immutable; this is almost always spreadsheet damage. |
| `InvalidKind`, `InvalidKey`, `DuplicateKey`, `InvalidText` | block | Bad kind word; bad or clashing key; unpaired UTF-16 surrogate in a title. |
| `InvalidDuration`, `InvalidFloor`, `InvalidLag`, `InvalidType` | block | With `reason`: `empty`, `unit`, `syntax`, `inexact`, `range`, `required`, `group`, `milestone`, `date`, `missing`, `ambiguous`, `window`. |
| `FloorBeforeStart` | warn | Date floor before the first working minute; floor 0. |
| `MissingTask`, `MissingParent`, `Ambiguous` | block | Unresolved or ambiguous reference (`ref`, `entry`, `choices`, `suggest`). |
| `ParentNotGroup`, `InvalidOutline`, `GroupLink` | block | Child of a non-group; group inside itself; link touching a group. |
| `DuplicateLink`, `ConflictingLinkSources` | block | Repeated link ID; both a `predecessors` column and a links table. |
| `Cycle` | block | `tasks` (closed walk with titles), `links`, and `rows` naming the row and column that created each link. |
| `WindowExceeded`, `MinuteOverflow`, `Rejected` | block | The imported plan does not fit the calendar window, or the edit path refused it. |
| `ComputedIgnored` | warn | A computed cell differs from the current schedule (`expected`). |
| `AbsentRows` | warn | Rows absent and kept (`count`). |

## Export

`exportCsv(plan, zones, {bom?})` returns `{tasks, links, warnings}`.

- Tasks in outline pre-order with columns `id, key, title, kind, parent,
  duration, start_no_earlier_than, predecessors, early_start, early_finish,
  late_start, late_finish, total_float, free_float, critical`. Kind is
  `task`, `milestone` (zero duration) or `group`. Durations and floors
  are written greedily as days, hours and minutes (`1d4h30m`, `0d`), which
  re-import exactly with the same `minutesPerDay`. Predecessors are sorted by
  link ID: `build`, `design SS`, `qa FS+2d`, `a FF-30m`.
- Computed columns are actual instants `YYYY-MM-DDTHH:MM±HH:MM` (the same as
  the schedule rows), floats as durations, `critical` as `yes`/`no`; groups
  have dates but no float.
- Links in ID order: `id, from, to, type, lag, critical`.
- RFC 4180: comma, CRLF after every record including the last, quotes only
  when a field has `"`, `,`, CR or LF, or leading/trailing whitespace; inner
  quotes doubled. UTF-8 text; no BOM unless `bom: true` (Excel on Windows
  needs one to open UTF-8 correctly).

### Spreadsheet safety

A field is **risky** if a spreadsheet could evaluate or reinterpret it:

```text
^[=+\-@\t\r\n']           formula or quote prefix
^[0-9.,]+([eE][+-]?[0-9]+)?%?$   numbers, leading zeros, exponents, percents
^[0-9]+ [0-9]+/[0-9]+$    mixed fractions
^[$£¥€]                   currency
^[0-9]{1,4}[-/.][0-9]{1,2}([-/.][0-9]{1,4})?([T ][0-9:]+.*)?$   dates and date-times
^[0-9]{1,2}:[0-9]{2}      times
^MONTH[-/. ]?[0-9]        Mar-1, Sep2 (MONTH = jan|feb|…|dec followed by letters, any case)
^[0-9]{1,4}[-/. ]?MONTH([-/. ]?[0-9]{1,4})?$   1-Mar, 007-mar-1
^\([0-9.,]+\)$  ^[0-9.,]+[-+]$   accounting negatives, trailing signs
^(true|false)$            booleans, any case
```

Export writes `'` + text for every risky field, in every column. Import
removes one leading `'` exactly when the remainder is risky. The mapping is a
bijection, so every text round-trips: `=SUM(A1)` ↔ `'=SUM(A1)`, `007` ↔
`'007`, `-4h` ↔ `'-4h`, `'=x` ↔ `''=x`, while a hand-typed `'Tis` stays
`'Tis`. Predecessor cells such as `a FS-1d` start with an ID and are not
touched; a cell like `-x FS-1d` (ID `-x`) is protected as a whole. The
apostrophe stays visible in the spreadsheet; it is what stops formula
evaluation and number/date coercion. Export warns with `Protected` (cell
list) and `LineBreakNormalized` (titles with CR, see below).

### What survives a round trip

Export → open/save in a spreadsheet → re-import into the same plan yields no
edits, and into a blank plan with the same calendar yields the same authored
tasks and links. Covered: UTF-8 BOM, CRLF or LF record ends, CRLF inside
quoted fields, quoting of every field or only where needed, quoted commas,
quotes and newlines, Unicode, trailing blank rows and columns, reordered
columns, header case and whitespace, `;` delimiters, numeric-looking,
leading-zero, date-like, boolean and month-like IDs, and formula-like text.

Not preserved through CSV: `external` IDs and baselines (kept when
re-importing into the same plan, absent on a fresh import); an empty-string
title (read as no title); CR or CRLF inside a title (read as LF, so the
export warns); link IDs when the links come from a `predecessors` column into
a blank plan (they are regenerated, use the links table to keep them).
Unicode is not normalized (NFC and NFD stay distinct).

## Service and CLI

`src/service.ts` (and therefore `src/cli.ts` and `planBackend`'s edit path)
adds three commands; CSV text travels as JSON strings.

```sh
node src/cli.ts <<'EOF'
{"command":"importCsv","state":<plan>,"tasks":"id,title,duration,predecessors\ndesign,Design,3d,\nbuild,Build,4d,design FS+1d\n"}
EOF
```

- `{"command":"exportCsv","state":…,"bom"?:false}` → `{"ok":true,"value":{"tasks":…,"links":…,"warnings":[…]}}`
- `{"command":"previewCsv","state":…,"tasks"?:…,"links"?:…,"removeMissing"?:false}` → the preview
- `{"command":"importCsv", same fields, "diffLimit"?:n}` → `{state, changes, problems}` or `ImportBlocked`

## What the checks verify

`checks/stage3.mjs` runs `checks/csv_reference.py` as a line server. The
Python side is written from this document with Python's `csv` module and
shares no code with the TypeScript parser or writer; it also loads the
locked reference through `checks/reference.py`.

- **Handwritten:** the demo export byte for byte; the duration grammar at 480
  and 450 minutes per day; typed predecessors with all four types and signed
  lags against the locked reference; date floors (Chicago midnight, local and
  UTC instants, weekend, invalid, spring-missing, fall-ambiguous, past the
  window, before start, milestone rule); every blocking code above except
  `MinuteOverflow` and `Rejected`, each also refused by `importCsv` with no
  change; warnings; removeMissing and its undo; links-table
  add/update/remove; parallel links; stale preview `Conflict`; the service.
- **Seeded:** 5 seeds × 24 plans (120) over Chicago office hours, a Chicago
  DST spring with split shifts and holidays, and UTC at 450 minutes per day,
  with groups, keys, floors, parallel and custom-ID links, and hostile IDs
  and titles (`007`, `1e5`, `TRUE`, `-x`, `mar-1`,
  `12345678901234567890`, `=HYPERLINK(…)`, `@mention`, `'=x`, emoji,
  newlines, tabs, edge spaces). For each:
  - Python checks the raw export: BOM rule, header, rectangular, bytes equal
    an independent RFC 4180 rewrite, no cell starting with `= + - @` tab CR
    LF, and no cell a spreadsheet coercion model would change.
  - Python decodes the export independently and gets the same authored
    tasks and links.
  - Seven Python-made damaged copies of the tasks table (BOM+LF, quote-all,
    reordered and respelled headers, trailing blank rows and columns,
    unix2dos inside quoted fields, all combined, semicolon delimiter), each
    re-imported into the source plan (zero edits, no problems) and into a
    blank plan (same authored tasks and links); the same for the links
    table with the predecessors column removed, which reproduces the exact
    digest.
  - A seeded user edit made by Python (new unit spellings, a formula-looking
    or Unicode title, a removed row with `removeMissing`, a new task with
    typed lagged predecessors, a lag sign flip): the imported plan's
    normalized input equals Python's independent expectation, including
    link IDs, and its full schedule equals the **locked Python reference**;
    `changes.previous` restores the source digest; the re-export
    re-imports to zero edits.
- **Real spreadsheet (optional):** if `soffice` is found (or `SOFFICE` is
  set), the demo and the 120 edited plans are opened and saved by LibreOffice
  headless with special-number detection on, as comma and as semicolon CSV,
  and must re-import to zero edits and the same authored plan. Skipped, not
  failed, when LibreOffice is missing.
- **Portability:** the stage 2 transcript now ends with nine CSV requests
  (export, preview, links-table import, a Chicago DST import with a date
  floor and Unicode title, blocked imports) and stays byte-identical across
  runtimes.

Measured on this stage's run (Linux x86-64 cloud machine, Node 24.22.3):
stage 3 PASS with 120 seeded plans and 962 Python queries in about 21 s,
including LibreOffice 24.2.7.2 round trips of 121 plans. A brute-force probe
of 3,154 candidate cells through LibreOffice found 33 it changes, all of them
covered by the risky rule. Informational timings for one flat 1,000-task,
1,996-link plan: export 13 ms, unchanged preview 187 ms, import of one changed row 269 ms.
For flat plans without links tables, 10,000 rows (1.4 MB): export 131 ms,
unchanged preview 1.6 s, import into a blank plan 2.3 s, about 360 MB heap.
These are single local runs, not limits for workerd or isolates.

## Linux zone data

`verify.py` reads `/usr/share/zoneinfo/+VERSION`, which Ubuntu's tzdata
package does not ship, then checks the UTC and America/Chicago TZif bytes
against `lock.json`. On a host whose `tzdata` package version starts with
`2026f`, `checks/linux-tzdb.sh <command>` copies the system zone directory
into the gitignored `.tools/`, adds `+VERSION` = `2026f`, and runs the
command with that copy bind-mounted read-only over `/usr/share/zoneinfo`
using bubblewrap. It refuses any other package version. The zone bytes are
still the system's and still hash-checked; no locked file changes. This
stage was verified that way with Ubuntu 24.04 `tzdata 2026f-0ubuntu0.24.04.1`
and CPython 3.13.11 from `uv python install 3.13.11`.

## Limits

- One calendar per plan; the file never sets the calendar, zone, window or
  minutes per day. Durations in days depend on the target plan's
  `minutesPerDay`.
- UTF-8 text only (the caller decodes bytes); one leading BOM is stripped.
- No elapsed lags, percentage lags, deadlines, constraints other than start
  no earlier than, resources, actuals or baselines in CSV.
- Spreadsheet coverage is LibreOffice 24.2 headless plus a coercion model.
  Excel and Google Sheets were not run. Excel displays the protecting
  apostrophe; if a spreadsheet drops it on save, the next import still reads
  the original text, but the following open may coerce it.
- Large imports are bounded by the row and character limits above; the
  timings are informational.

## Provenance

LibreOffice (MPL-2.0) and bubblewrap (LGPL-2.0-or-later) are optional local
test tools, like Git and CPython in [LICENSES.md](LICENSES.md); nothing from
them is shipped, linked or copied. No runtime dependency was added.
