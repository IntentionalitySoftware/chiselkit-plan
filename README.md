# ChiselKit Plan

**If Design slips five days, what happens to the ship date, and why?**

That is the question a project manager asks in a status meeting, and the one
an AI agent has to answer before it touches a plan. Most tools will move some
bars and show you a new date. Plan aims to give the exact new date, the reason
for it, and an edit you can undo.

ChiselKit Plan is a small, deterministic project-scheduling engine in
TypeScript. It has no UI and no server, and it never reads the system clock.
It comes with a written scheduling contract and an independent Python
reference that it is checked against.

> **Status: early.** The scheduling contract, the kernel, the editing layer
> and typed CSV import and export exist and are checked. There is no hosted
> service, no published package and no UI. Details are under
> [What exists today](#what-exists-today).

## A worked example

This is the repository's permanent demo. The answers below are fixed in
[`checks/demo.mjs`](checks/demo.mjs) and checked by `npm run check:stage2`.
The same release plan also appears as a stage 0 fixture.

The team works 09:00–17:00, Monday to Friday, in Chicago, and the project starts
Monday 5 January 2026. Durations are in working minutes, and a working day is
480 minutes.

| Task | Duration | Depends on |
| --- | --- | --- |
| Design | 3 days (1,440 min) | – |
| Build | 4 days (1,920 min) | Design |
| Procurement | 9 days (4,320 min) | – |
| Ship | milestone | Build and Procurement |

**Before.** Ship lands at **17:00 on Thursday 15 January**. Procurement is the
critical path, at nine days long. Design → Build takes only seven days, so
Design and Build each have two days (960 minutes) of float.

**The slip.** On a forked scenario, Design is told it cannot start until five
working days in (a floor of 2,400 minutes, which is Monday 12 January). Its
duration does not change.

**After.** Ship moves to **17:00 on Tuesday 20 January**. That is three working
days (1,440 minutes) later, not five. Two of the five days were absorbed by
Design and Build's float.

- Procurement goes from 0 to 1,440 minutes of float. It is no longer critical.
- The critical path changes to **Design → Build → Ship**. The ChangeSet
  reports the change: `design` and `build` added, `procure` removed, and links
  `design-build` and `build-ship` replacing `procure-ship`.
- `trace("Ship")` names its driver (the `build-ship` link) and the controlling
  chain `design → build → ship`.
- Applying the scenario back to the original plan is one edit, and its undo
  restores the original digest exactly. If someone edits Procurement in the
  meantime, the same patch is refused with `Conflict` and is not merged
  silently.
- Compared with the `approved` baseline captured before the slip, the finish
  variance is +1,440 working minutes.

The [contract](CONTRACT.md#permanent-acceptance-example) states the same
example in working minutes.

## What exists today

- **A locked scheduling contract.** [CONTRACT.md](CONTRACT.md) defines the
  input, the working-time and civil-time rules, the FS/SS/FF/SF links with
  signed lags, start-no-earlier-than floors, early and late dates, total and
  free float, drivers and ties, and typed diagnostics (cycles, invalid
  calendars, a schedule that does not fit the window). It covers one project
  with one calendar, without resource leveling or actuals. `lock.json` pins its
  SHA-256 together with the fixtures and the reference.
- **An independent Python reference.** [`reference.py`](reference.py) works out
  each schedule by repeated repair. Separately, [`verify.py`](verify.py)
  enumerates every eligible start combination on a 16-slot calendar for a
  handwritten example and 64 seeded tiny networks. Both use only the standard
  library.
- **A TypeScript scheduling kernel** ([STAGE1.md](STAGE1.md)): `schedule(plan,
  modernZones())` in [`src/schedule.ts`](src/schedule.ts). Its complete output
  is compared with the reference on 22 handwritten cases, 250 seeded networks
  and 11 boundary probes, in four input orders.
- **Editing, history and what-if** ([STAGE2.md](STAGE2.md)):
  - an authored plan with groups, keys and titles
  - 13 semantic edits, including `addTask`, `updateTask`, `addLink`,
    `setOverride` and `captureBaseline`
  - a ChangeSet for every accepted batch, with an inverse for undo and replay
  - baselines and baseline comparison
  - scenario fork, compare and apply-back with conflict detection
  - `describe` (within a byte budget), `trace` and `verifyIntegrity`

  Five seeds × 40 generated batches of plausible edits are checked against the
  reference and an independent shadow model after every batch.
- **Typed CSV import and export** ([STAGE3.md](STAGE3.md)): a tasks table
  with durations in explicit units (`3d`, `4h`, `90m`), start-no-earlier-than
  offsets or dates, parents, and a predecessors column such as
  `design, build FS+2d, qa SS-4h`, or a separate links table keyed by link ID.
  - an import is validated whole and previewed first: tasks and links to add,
    change and remove, and typed problems with row, column and cell (cycles
    named by task, missing predecessors, duplicate IDs, unreadable durations
    or lags, ambiguous references)
  - applying it is one undoable edit through the stage 2 edit path, refused
    with `Conflict` if the plan changed since the preview
  - re-importing an edited export updates by stable ID; rows absent from the
    file are kept unless you opt in with `removeMissing`
  - the export adds read-only early/late instants, total and free float and
    critical flags, and protects cells a spreadsheet would evaluate or
    reformat (`=`, `+`, `-`, `@`, `007`, `1e5`, dates, `TRUE`) so that they
    round-trip

  An independent Python harness checks the RFC 4180 output, decodes it
  separately, damages it as spreadsheets do (BOM, LF, quoting, column order,
  header spelling, blank rows and columns, semicolons) and compares seeded
  edited re-imports with the locked reference. When LibreOffice is
  installed, 121 plans are also opened and saved by it and re-import with no
  changes.
- **A JSON command line**: one request on standard input, one canonical JSON
  line on standard output. The same 48-response transcript, including CSV
  export, preview and import, is byte-identical in Node (in-process and CLI),
  Bun (in-process and CLI), TypeScript-emitted JS, `workerd` and headless
  Chrome.

## What does not exist

- No hosted service, Worker deployment or UI. The private Worker in
  [WORKER.md](WORKER.md) runs only locally.
- No published npm package. `package.json` is private. Code is imported
  from `src/` in a clone.
- No Microsoft Project XML or iCalendar import or export. CSV is the only
  file format. [PROFILES.md](PROFILES.md) is the original stage 0 profile
  spec. Its CSV section is replaced by [STAGE3.md](STAGE3.md) and the other
  two profiles are not implemented.
- CSV round trips are tested with LibreOffice and a model of spreadsheet
  coercion, not with Excel or Google Sheets.
- One calendar per plan, and no task calendars, resources or actuals.
- Only two time zones: UTC, and America/Chicago under the rules in force since
  2007. Earlier Chicago dates are rejected; they are not guessed.
- No measured production limits. Plan is tested on small plans. The informal
  timings in [STAGE2.md](STAGE2.md#limits) and [STAGE3.md](STAGE3.md) are
  single local Node runs. CSV imports are capped at 10,000 rows per table.
- No hosted Plan service. [WORKER.md](WORKER.md) describes a private Plan
  Worker on
  [ChiselKit Brain](https://github.com/IntentionalitySoftware/chiselkit-brain)'s
  Durable Object adapter, pinned to a Brain commit in a separate `worker/`
  package. It is checked only in a local `workerd` over a Service Binding and
  has never been deployed. The core in `src/` still declares Brain's adapter
  types locally and does not import Brain.

## Try it

You need:

- **Node 24.** It runs the `.ts` sources directly. STAGE1.md records 24.24.0;
  24.22.3 also passes.
- **CPython exactly 3.13.11** as `python3` on your `PATH`. The checks call
  `python3`, and the verifier refuses any other version. One way to get it is
  `uv python install 3.13.11`, then put that interpreter first on `PATH` as
  `python3`.
- **tzdb 2026f.** The verifier reads `/usr/share/zoneinfo`. It needs the
  `UTC` and `America/Chicago` files to match the SHA-256 values in
  [`lock.json`](lock.json), and a `+VERSION` file reading `2026f`. macOS ships
  that file. Ubuntu's tzdata 2026f package has matching zone bytes but no
  `+VERSION` file, so there the check stops at the version assertion until you
  supply one. `checks/linux-tzdb.sh <command>` does that with bubblewrap: it
  bind-mounts a copy of the directory with `+VERSION` added, and refuses
  unless the `tzdata` package is 2026f. The verifier never fetches data or
  rewrites the lock.

From the repository root:

```sh
npm ci --ignore-scripts --no-audit --no-fund --cache .npm-cache  # installs TypeScript 5.9.3 only
python3 -IB verify.py      # stage 0: contract, fixtures and exhaustive reference
npm run check              # stage 1: kernel against the reference
npm run check:stage2       # stage 2: edits, history, scenarios, demo, portability
npm run check:stage3       # stage 3: CSV import and export
```

On Ubuntu, prefix the Python-backed checks with the helper, for example
`checks/linux-tzdb.sh npm run check:stage3`. `check:stage3` also runs a
LibreOffice round trip when `soffice` is on `PATH` (or `SOFFICE` is set), and
skips it otherwise.

`check:stage2` ends with the portability run. Bun, `workerd` and Chrome are
optional there. Any runtime that is not found is reported as skipped, not
failed. To include them, set `BUN`, `WORKERD` and `CHROME` to their binaries.
Bun is also found on `PATH`. Without `CHROME`, only the macOS install path
is checked.

To print the worked example yourself:

```sh
node --input-type=module -e '
import { demo } from "./checks/demo.mjs";
import { modernZones } from "./src/zones.ts";
const r = demo(modernZones());
console.log(r.comparison, r.applied.critical, r.trace.chain);'
```

To call the command line directly, send one JSON request. This one starts from
an empty plan with the demo calendar and adds the four tasks:

```sh
node src/cli.ts <<'EOF'
{"command":"apply",
 "state":{"format":"chiselkit-plan/1","id":"release","tasks":[],"links":[],"baselines":[],
  "calendar":{"zone":"America/Chicago","start":"2026-01-05T09:00","until":"2026-01-24",
   "minutesPerDay":480,"overrides":{},
   "week":[[[540,1020]],[[540,1020]],[[540,1020]],[[540,1020]],[[540,1020]],[],[]]}},
 "edits":[{"op":"addTask","id":"design","duration":1440,"title":"Design"},
  {"op":"addTask","id":"build","duration":1920,"title":"Build"},
  {"op":"addTask","id":"procure","duration":4320,"title":"Procurement"},
  {"op":"addTask","id":"ship","duration":0,"title":"Ship"},
  {"op":"addLink","from":"design","to":"build"},
  {"op":"addLink","from":"build","to":"ship"},
  {"op":"addLink","from":"procure","to":"ship"}]}
EOF
```

The reply is `{"ok":true,"value":{"changes":…,"state":…}}`, and
`changes.finish.after` is `[4320,"2026-01-15T17:00-06:00"]`. Pass the returned
`state` to the next request. The other commands are `schedule`, `normalize`,
`digest`, `describe`, `trace`, `verify`, `fork`, `compareBaseline`,
`compareScenario`, `scenarioPatch`, `transition`, `exportCsv`, `previewCsv`
and `importCsv` (see [`src/service.ts`](src/service.ts) and
[STAGE3.md](STAGE3.md#service-and-cli)). Failures come back as typed JSON,
for example `{"code":"Cycle",…,"ok":false}`.

## Documents

- [CONTRACT.md](CONTRACT.md): the normative scheduling contract.
- [STAGE1.md](STAGE1.md): the kernel, its checks and review points.
- [STAGE2.md](STAGE2.md): the authored plan, edits, ChangeSets, baselines,
  scenarios, the CLI and portability.
- [STAGE3.md](STAGE3.md): CSV import and export, its exact grammar, problems
  and checks.
- [PROFILES.md](PROFILES.md): the original stage 0 interchange profiles,
  locked. STAGE3.md replaces its CSV section.
- [WORKER.md](WORKER.md): the private Brain-backed Worker, its local checks
  and the remaining Brain gaps.
- [DEVIATIONS.md](DEVIATIONS.md): how discrepancies are recorded. None is
  open.
- [LICENSES.md](LICENSES.md): provenance and third-party terms.

## License

Licensed under either of [MIT](LICENSE-MIT) or [Apache-2.0](LICENSE-APACHE)
at your option. © 2026 Intentionality Software. Nothing is forked or vendored
from another project. The only development dependency is TypeScript 5.9.3
(Apache-2.0). See the [license inventory](LICENSES.md) for third-party terms.

---

## ChiselKit

ChiselKit is a family of headless, deterministic document and tool engines built for both AI agents and people:

- [ChiselKit Brain](https://github.com/IntentionalitySoftware/chiselkit-brain) — Optional TypeScript runtime for journals, snapshots, undo, and external jobs.
- [ChiselKit Calendar](https://github.com/IntentionalitySoftware/chiselkit-calendar) — Headless RFC 5545 calendar, recurrence, time-zone, and slot-finding engine.
- [ChiselKit Deck](https://github.com/IntentionalitySoftware/chiselkit-deck) — Early prototypes for measured-fit slide layouts and editable PPTX/PDF export.
- [ChiselKit Diagram](https://github.com/IntentionalitySoftware/chiselkit-diagram) — Feasibility research and plan for semantic graph editing and layout.
- [ChiselKit Doc](https://github.com/IntentionalitySoftware/chiselkit-doc) — Headless Word and Markdown review engine with proposals and replay.
- [ChiselKit Ledger](https://github.com/IntentionalitySoftware/chiselkit-ledger) — Phase 0 contract and verified fixtures for double-entry accounting.
- [ChiselKit Plan](https://github.com/IntentionalitySoftware/chiselkit-plan) — Stage 0 specification and verified reference for project scheduling.
- [ChiselKit Sheet](https://github.com/IntentionalitySoftware/chiselkit-sheet) — Headless Rust/WASM spreadsheet engine compatible with Excel formulas.
- [ChiselKit Video](https://github.com/IntentionalitySoftware/chiselkit-video) — Headless timeline editor prototype with deterministic render planning.
