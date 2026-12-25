# Stage 2 · editing, history, baselines, scenarios and portability

Pure, deterministic TypeScript over the [stage 1 kernel](STAGE1.md). No host
clock, entropy, locale, storage, network or Brain import. Plan is the domain
engine of a `@chiselkit/brain` `BackendAdapter`; Brain keeps tx numbering,
journal, receipts, snapshots, request IDs, tenancy and the outcome envelope.
Nothing here implements those. No file adapters, hosting, Worker or UI.

## Check locally

```sh
python3 -IB verify.py        # stage 0, unchanged
npm run check                # stage 1, unchanged
npm run check:stage2         # typecheck, reference differential, portability
```

`checks/stage2.mjs` keeps one locked-reference Python process
(`checks/reference.py`, which reuses `checks/oracle.py`'s lock checks) open
for schedules, canonical SHA-256 digests and working-slot counts. Five seeds
× 40 generated batches of plausible edits run against an independent shadow
model of the authored plan. After every batch it checks:

- accepted: the full schedule (finish, critical sets, every row and timestamp)
  equals the reference for the shadow's normalized input; group rollups equal
  an independent rollup; the digest equals Python's canonical SHA-256.
- the ChangeSet equals an independent authored diff and a diff of reference
  schedules; `diffLimit` one below the total returns counts and
  `truncated: true` without lists; applying `previous` restores the exact
  canonical state and schedule; `verifyIntegrity` passes.
- rejected: the typed code and details equal the reference diagnostic
  (`Cycle`, `WindowExceeded`, `InvalidCalendar`) or the expected edit error;
  the frozen input is unchanged.
- baselines stay byte-identical after later edits; compare pairs equal the
  frozen and current rows; variance equals Python's slot count difference in
  the frozen calendar. Replay from the base reproduces every digest;
  `transition` both ways reaches the target digest.
- a mid-sequence fork takes four edits while its frozen source keeps its
  digest; scenario comparison, apply-back and its undo, and a stale `Conflict`.

The permanent demo (`checks/demo.mjs`) is checked against handwritten values.

`checks/portability.mjs` produces one transcript of 48 canonical responses
(`checks/portable.mjs`: demo, describe/trace/verify, conflicts, typed
failures, a Chicago spring split-shift plan with all link types, a calendar
change and transitions, then nine [stage 3](STAGE3.md) CSV requests) and requires identical bytes in Node in-process,
Node CLI/stdio, Bun in-process, Bun CLI/stdio, TypeScript-emitted JS in Node,
local `workerd` and headless Chrome. Missing runtimes are reported as skipped.
Set `BUN`, `WORKERD` or `CHROME`, or unpack Bun under the gitignored `.tools/`.

## API

`src/model.ts`, `src/edits.ts`, `src/changes.ts`, `src/analysis.ts`,
`src/kit.ts`; `src/service.ts` + `src/cli.ts` give a stateless JSON request
→ canonical outcome line on stdin/stdout.

- **Authored plan** `{format: "chiselkit-plan/1", id, calendar, tasks, links,
  baselines, origin?}`. Tasks are in outline pre-order with stable `id`,
  `parent`, `kind` (`leaf` | `group`), leaf `duration`/`floor` and
  optional unique `key`, `title` and `external` IDs. Groups have no
  duration and take no links; they roll up min start and max finish of their
  leaves. Derived schedules are never stored. `digest` is SHA-256 of
  canonical JSON (sorted keys, integers only).
- **References** `"x"` matches an ID, then a key, then a title;
  `{id}`, `{key}`, `{title}` restrict. Keys never equal another task's ID.
  Several matches return `Ambiguous` with choices (ID, key, title, path).
  Links are referenced by ID or a unique `{from, to}` pair.
- **Edits** `addTask`, `updateTask`, `moveTask`, `removeTask` (subtree
  and incident links), `addLink`, `updateLink`, `removeLink`,
  `updateCalendar`, `setOverride`, `captureBaseline`, `removeBaseline`,
  `restoreBaseline`, `applyPatch`. Omitted IDs are deterministic (`t<n>`,
  `<from>-<to>[-n]`). `applyEdits(plan, edits, zones, {diffLimit})`
  validates the whole batch: the first edit error (with `edit` index) or the
  final schedule diagnostic is returned and nothing changes.
- **ChangeSet** `digest`, `finish`, authored entity changes (task, outline,
  link, calendar, override, baseline), schedule rows (leaves and groups),
  critical task/link additions and removals, `previous` and `counts`.
  `previous` is `transition(after, before)`; undo is applying it as a new edit.
- **Baselines** freeze the authored digest, calendar, finish and each task's
  dates, duration and total float. `compareBaseline` reports every task ID
  (added/removed/changed/unchanged) with exact pairs and working-minute
  variance counted in the frozen calendar (`null` outside its window).
- **Scenarios** `fork(plan)` is a deep copy pinned to the source digest.
  `compareScenario` uses the source calendar. `scenarioPatch` refuses a
  changed source with `Conflict`; its `applyPatch` edit rechecks the digest
  when applied, so a reviewed patch lands as one undoable edit or not at all.
- **Explain** `describe(plan, budget)` keeps canonical UTF-8 output within
  `budget` bytes (header, critical keys, baselines, outline prefix,
  `omitted`, `truncated`) or returns `BudgetTooSmall` with the minimum.
  `trace` gives dates, float, all drivers with predecessor instants, ties,
  the break skipped before an opening and the controlling chain.
  `verifyIntegrity` checks shape, IDs, keys, outline, link endpoints,
  ordering, schedule bounds and canonical encoding.
- **Brain shape** `planKit` matches `Kit<PlanDoc, Json, Json[], Json, Json[] |
  null>`; `planBackend` matches `BackendAdapter` with `transition`,
  `describe`, `trace` and `verifyIntegrity`. Types are declared locally in
  `src/brain-shape.ts`; Brain is not imported.

## Limits

Small plans and the stage 1 calendar scope. Scenario origin, baseline version
and digest are Plan-level, not Brain tx numbers. `transition` ignores plan
`id` and `origin`. No paging `read`, `lastEdited`, history at `tx`,
merge, file adapters or measured production limits. One informational local
Node measurement (1,000 leaves, 3,000 links): 48 ms to build, single edit
median 46 ms, p95 55 ms; not a workerd or isolate-memory measurement.
