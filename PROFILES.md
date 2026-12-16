# Plan interchange profiles · version 1

**Specification only; no adapters or compatibility results yet.** These are
bounded views, not native documents, transaction backups or two-way sync.
No binary MPP. No file is a source of authority for calculated dates.

For every import, preview before acceptance. Show counts, ID mappings, zone,
calendar and unit assumptions, ignored fields, losses and date discrepancies.
Each issue identifies `severity` (block/warn), `code`, source location
(e.g. UID and XML path, component UID, CSV record and column), value or safe
summary and correction. `Malformed`, `DuplicateId`, `UnresolvedReference`,
`UnsupportedSemantics`, `PrecisionLoss`, `InvalidTime`, `DateMismatch` and
scheduling diagnostics block unless specifically described below. Unsupported
descriptive fields are `IgnoredField` warnings. Never guess that unknown
schedule-bearing fields are harmless. Validate the entire preview; commit a
confirmed, unchanged preview once or not at all. Keep originals outside Plan.
Enforce measured byte/row/depth limits before claiming support.

## Microsoft Project XML (MSPDI), read and write

- One `Project` in `http://schemas.microsoft.com/project`, auto-scheduled from
  `StartDate`, positive `MinutesPerDay`, no scheduling from finish. Accept
  UTF-8 without DTDs, external references or entity declarations. Local
  `YYYY-MM-DDTHH:MM:00` in an explicitly supplied project zone; never infer
  from the importing computer. Supply a sufficient calculation window.
- Exactly one effective base calendar via `CalendarUID`. Use complete
  `WeekDays` (`DayType` 1 Sunday through 7 Saturday), `DayWorking` and
  `WorkingTimes` (`FromTime` inclusive, `ToTime` exclusive, zero seconds).
  Support explicit, non-recurring, whole-date replacement periods
  (`DayType=0` with `TimePeriod`, inclusive local FromDate/ToDate dates);
  no overlapping replacements, inherited calendars or recurrence expansion.
  Never silently drop an unsupported `Exceptions` or `WorkWeeks` schedule.
  Reject boundaries that cannot round-trip through this representation.
- Map positive unique task `UID` to stable IDs (`t` + decimal UID for fresh
  imports), not row `ID`, name or WBS. Preserve UID for export; allocate
  unused positive UIDs in sorted ID order for new tasks and expose mapping.
  Allow project summary UID 0 only as an unlinked container. Use document
  order and `OutlineLevel` (root tasks level 1, no skipped nesting), `Summary`
  and `Name`. Check any `OutlineNumber` against that hierarchy. Summaries
  roll up, no links or independent constraints. Only active auto-scheduled
  leaves. `Milestone=1` iff duration zero; reject conflicting flags.
- `Duration` is nonnegative exact `PT…H…M…S` (one or more components, seconds
  zero). Hours × 60 + minutes; no duration day/month approximation.
  Support working `DurationFormat` 3/5/7/9 (minute/hour/day/week display),
  write 3 and exact minutes. No elapsed or estimated variants. `ConstraintType`
  omitted/0 is ASAP; 4 requires `ConstraintDate` (start no earlier than).
  Translate a date floor into the least offset whose canonical start is not
  earlier, **without inventing work**: count working slots ending by the
  requested instant, roll positive work to next opening, reject a milestone
  floor if the resulting close would precede the bound. Report adjustments.
- Each successor `PredecessorLink` requires `PredecessorUID` and `Type`:
  **0 FF, 1 FS, 2 SF, 3 SS**. Distinguish parallel links by source ordinal
  within the successor (`l<successorUID>_<1-based ordinal>`). No cross-project
  links. Absent lag pair means zero; otherwise require both `LinkLag` and
  working `LagFormat` 3, 5, 7 or 9. `LinkLag` is already signed **tenths of
  a minute** regardless of display unit: −450 → −45 working minutes; 15
  blocks, never round. Write `lag × 10` with format 3. No percentage or
  elapsed lag. Reject out-of-range wire values.
- Preserve optional task `Baseline` number 0 only as frozen local Start,
  Finish and Duration values keyed by UID, not a reconstructed historical
  calendar or journal. Report other baselines and block loss of requested
  baseline data. Manual scheduling, actual progress, task splits, resource
  scheduling/leveling, assignments, different task calendars and other
  constraints block. Descriptive metadata not mapped warns.
- Compare supplied task `Start`/`Finish` with normalized recomputation;
  show both sides of any difference and block a silent date change.
  Export early dates only. Check field extraction independently, normalize
  and reimport, and validate against a revision-pinned XSD if licensed.
  A real desktop open/save sample is required before claiming Project
  compatibility, including exception and lag interpretation.

Field references: Microsoft [weekdays](https://learn.microsoft.com/en-us/office-project/xml-data-interchange/weekday-element),
[link type](https://learn.microsoft.com/en-us/office-project/xml-data-interchange/type-element-multiple-parents),
[LinkLag](https://learn.microsoft.com/en-us/office-project/xml-data-interchange/linklag-element),
[lag units](https://learn.microsoft.com/en-us/office/vba/api/project.pjformatunit),
[duration format](https://learn.microsoft.com/en-us/office-project/xml-data-interchange/durationformat-element)
and [constraints](https://learn.microsoft.com/en-us/office-project/xml-data-interchange/constrainttype-element).

## iCalendar · RFC 5545

Export `VCALENDAR`, `VERSION:2.0`, explicit `PRODID`, one transparent
`VEVENT` per leaf. Stable `UID` derived from immutable artifact and task
IDs (injective pair encoding, not titles), injected UTC `DTSTAMP`, UTC
`DTSTART` and exclusive UTC `DTEND` (`YYYYMMDDTHHMMSSZ`); use actual early
instants. Milestones omit both `DTEND` and `DURATION`. `TRANSP:TRANSPARENT`.
This is a **span**, including nights and weekends, not booked work. Encode
`SUMMARY` as UTF-8 TEXT, escaping backslash, comma, semicolon and newline
(`\n`). CRLF including final line; fold at ≤75 octets without splitting a
code point (continuation space counts).

Import only non-recurring all-day holiday `VEVENT`s by preview, with
`DTSTART;VALUE=DATE:YYYYMMDD` and optional exclusive `DTEND;VALUE=DATE`
(otherwise one day). Interpret dates literally in project zone, no UTC shift;
replace each covered day with `[]`. Reject empty/reversed ranges, timed events,
TZID on DATE, durations, recurrence/exclusions, cancellations, conflicting
UIDs and conflicting overrides; coalesce identical closures. No dependency,
attendee, scheduling-message or general calendar import. Later verify with
an independent parser plus raw folding, CRLF, DST, weekend and exclusive-end
checks. See [RFC 5545](https://www.rfc-editor.org/rfc/rfc5545).

## CSV · UTF-8 task list and optional links

Supply calendar and project separately. Required headers in this exact order:

```csv
id,title,duration_minutes,floor_minutes
```

```csv
id,from_id,to_id,type,lag_minutes
```

Flat leaf tasks only. Links omitted means none. IDs are literal and required;
no row-number fallback. Decimal integers, no exponent, grouping, units or
fraction, optional minus only on lag. Empty floor = absent, distinct from
zero. Type uppercase. Empty title permitted. Follow [RFC 4180](https://www.rfc-editor.org/rfc/rfc4180.html)
with comma delimiter, CRLF, doubled quotes inside quoted fields and quoting
required for commas, quotes or embedded line breaks. Preserve Unicode and
embedded newlines; no trimming or formula evaluation. Warn before opening
formula-like text in spreadsheet software. Writers omit BOM, readers may
strip one leading UTF-8 BOM. Optional task export suffix
`es_minutes,ef_minutes,ls_minutes,lf_minutes,total_float_minutes,free_float_minutes`
is read-only: discard and recompute on import with warning. Reject unknown
headers, ragged records and duplicate or missing IDs. Verify later using
Python's CSV reader and writer independently, covering these text and ID cases.
