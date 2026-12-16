# ChiselKit Plan · scheduling contract 1

**Stage 0, normative for the scheduling projection only.** One forward-scheduled
project, one working calendar, immutable leaf IDs, integer work, no resource
leveling. All constraints are lower bounds. A deadline, target or baseline is
a comparison, never a hidden constraint. No actuals, task calendars, pauses
other than calendar closures, elapsed lags, effort-driven dates or criticality
thresholds. This does not assert parity with another scheduler.

Plan is intended to be a tier-1 TypeScript `BackendAdapter` for
`@chiselkit/brain`. Brain owns the protocol, generated contract, storage,
history, concurrency, receipts, recovery, tenancy and outcome envelope. Nothing
here implements or replaces them. This version freezes mathematical behavior,
not a host API, size budget or on-disk schema.

## Input

One normalized JSON object `{version: 1, calendar, tasks, links}`. All fields
below are required unless optional. No implicit clock, local time zone, locale,
floating-point days or random choice. Integers and intermediate minute results
must be within ±(2^53−1). No coercion or rounding.

- `tasks`: unordered array of `{id, duration, floor?}`. The ID is also the
  stable diagnostic key here. `duration ≥ 0` working minutes; zero denotes a
  milestone. `floor ≥ 0` means “start no earlier than this working offset”.
  An omitted floor is not an authored driver. Project start is always a bound.
- `links`: unordered array of `{id, from, to, type, lag}`. Both endpoints are
  task IDs. `type` is `FS`, `SS`, `FF` or `SF`; `lag` is signed working minutes
  (positive wait, negative lead). Distinct parallel links are independent.
- IDs match `[A-Za-z0-9_-]+`, case-sensitive, unique within their respective
  arrays. Compare by ascending ASCII bytes everywhere; input order is irrelevant.
  The eventual authoring layer owns the stable plan ID, optional unique human
  keys, titles, external IDs, outline and ordering. Only leaves participate;
  groups roll up min child start and max child finish, never take links.
- `calendar`: `{zone, start, until, minutesPerDay, week, overrides}`.
  `zone` names injected IANA rules (reference pack: America/Chicago and UTC).
  `start` is a local Gregorian `YYYY-MM-DDTHH:MM`, no seconds or offset;
  `until` a later local `YYYY-MM-DD`, exclusive. The explicit test window
  bounds expansion, **not** the optimization objective. `minutesPerDay` is a
  positive nominal conversion factor for author-entered workdays, not a
  replacement for actual hours. Never infer durations by counting dates.
  `week` is seven day lists, Monday first. `overrides` maps dates within the
  window, including the start date, to full replacement day lists. `[]` is a
  holiday. A day list has ascending, disjoint half-open pairs `[begin,end]`
  of local minute numbers, `0 ≤ begin < end ≤ 1440`. Adjacent is legal.
  Split overnight shifts at midnight; 1440 is next midnight.

## Work versus civil time

Use the selected dated shifts, discarding slots before `start`. Each real
working minute earns one tick, none during gaps. Validate the project start
and effective shift boundaries against the injected rules: missing or repeated
wall times are errors, as is a shift spanning a UTC offset transition. Move or
split that shift explicitly; never silently choose a fold. Offset changes
between shifts are fine. Require at least one working minute, including on a
blank plan. The solver never extends the window implicitly.

Number the remaining one-minute slots `0..N−1`. Work offset `x` counts minutes
already completed. `open(x)` is the start of slot `x`; `close(x)` is the end
of slot `x−1`. Define `close(0) = open(0)`; `open(N)` is unavailable. Project
origin is `open(0)` even if the requested start fell outside working time.

- Positive work at `s` of duration `d` occupies slots `[s,s+d)`. Show
  `open(s)` and `close(s+d)`; a Friday finish stays Friday and a zero-lag FS
  work successor starts next opening, even after a holiday or a DST weekend.
- A milestone is one instant, never a bar across a break. Default to `close(x)`
  (also for a standalone floor: it counts **completed** minutes). A tight
  zero-lag link from a positive task's **start** instead requires `open(x)`.
  Propagate that opening through tight zero-lag milestone links of either
  endpoint type; opening wins a mixed tie. Thus a finish handoff stays at
  Friday close, but a simultaneous kickoff cannot precede Monday's actual
  start. Evaluate this convention separately in the early and late schedules.
  Nonzero lag is measured only on the working axis. Floor conversion from
  external civil dates must not silently weaken a requested bound.
- Only working offsets enter calculations, never subtraction of wall times.
  For display use the local instant with numeric offset `YYYY-MM-DDTHH:MM±HH:MM`
  (`+00:00` at UTC). At tied maximum finishes use the latest actual instant.

## Feasibility and explanation

For each task `i`, `S_i ≥ max(0, floor_i)` when present, `F_i = S_i + d_i`.
Read the first letter of a link as the predecessor endpoint `P`, the second
as successor endpoint `Q`. Require **`Q ≥ P + lag`**. Thus FS constrains start
by finish, SS start by start, FF finish by finish, SF finish by start.
Reject **every** directed cycle, even if its offsets would allow a solution.

The early vector `ES` is the componentwise least feasible start vector;
`EF = ES + d`. Project finish `F = max(EF)` includes isolated work and
predecessors (SS/SF can leave a long task controlling). An empty plan finishes
at 0. If `F > N`, request a larger window. The late vector `LS` is the
componentwise greatest feasible start vector with **every** finish ≤ `F`;
`LF = LS + d`. These extrema exist because the graph is acyclic and all
constraints are endpoint differences.

- Total float `TF = LS − ES = LF − EF`. Free float `FFloat` is the largest
  delay of just this task from early, leaving every other task fixed and all
  finishes ≤ `F`: minimum of `F − EF` and each outgoing early `Q − P − lag`.
  Hence `0 ≤ FFloat ≤ TF`, even with no successors.
- Drivers are **all** active lower bounds at early start: `project` if ES=0,
  `floor` if explicitly equal to ES, and `link:<id>` for **each** incoming
  zero-margin link, including noncritical ties. Order: project, floor, then
  ascending link ID. A critical task has TF=0. A critical link is tight at
  early dates and connects two critical tasks. Report the entire set, not one
  longest chain. An inactive link between critical tasks is not critical.

## Result and diagnostics

The comparison value is `{finish, criticalTasks, criticalLinks, rows}`.
`finish` is `[F, timestamp]`; blank uses `open(0)`. Critical lists contain
sorted IDs. Rows sorted by task ID have this exact compact tuple shape:

```text
[id, ES, EF, LS, LF, TF, FFloat, drivers, [esTime, efTime, lsTime, lfTime]]
```

Array order matters, JSON object property order does not. No authored inputs
are mutated. On failure return only a diagnostic `{error: code, ...details}`
for comparison, never partial dates. A future host maps this into Brain's
typed errors and user-facing hints. Canonical validation order for normalized
inputs:

1. Calendar shape/range or unknown rules → `InvalidCalendar` with `field`
   (`zone`, `start`, `until`, `minutesPerDay`, `week`, `overrides`). Check
   dates chronologically. Invalid project/shift instant or crossing →
   `InvalidWallTime` with `local` (for crossing, the shift start) and
   `reason` = `missing`, `ambiguous` or `transition`. Correct hours or choose
   an unambiguous start. `NoWork`: supply hours or extend the window.
2. Duplicate task then link IDs → `DuplicateTask` or `DuplicateLink` with
   smallest duplicate `id`. Invalid duration/floor → `InvalidTask` with `id`;
   invalid type/lag → `InvalidLink` with `id`. Check tasks then links by ID.
   For each link check source then target after its fields: `MissingTask` with
   `link` and `task`. Correct the field, ID or missing endpoint.
3. `Cycle` with `tasks` (closed walk, first ID repeated) and corresponding
   `links`. Use depth-first roots by task ID, outgoing edges by `(to,id)`.
   First edge to the active stack wins. Slice from that ancestor, excluding
   any approach path; a self-link is a one-edge cycle. Break or redirect an
   indicated link.
4. `MinuteOverflow` on unsafe endpoint arithmetic (do not wrap); otherwise
   `WindowExceeded` with `needed` = F and `available` = N. Reduce the value or
   extend the window, respectively.

Malformed JSON, version/shape errors, duplicate JSON members and invalid ID
syntax are outside the normalized projection; reject before calling it.
The reference targets small modern-date inputs, not arbitrary date ranges or
load testing. No production limits have been measured.

## Permanent acceptance example

On 480-minute workdays, Design 1,440 → Build 1,920 competes with Procurement
4,320. Ship waits for both. Initially Ship closes day 9; Design and Build each
have 960 total float. Change **only** Design's floor from absent to 2,400,
not its duration. Build now ends at 5,760 and drives Ship at close of day 12.
Variance is +1,440 working minutes; Procurement gains 1,440 float. The two
fixtures are independent input snapshots, not an implementation of branching.
