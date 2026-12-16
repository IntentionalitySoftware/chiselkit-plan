# Stage 1 · scheduling kernel

`schedule(plan, modernZones())` takes a [normalized v1 plan](CONTRACT.md)
and returns a `Schedule` or the diagnostic alone. Import `schedule` from
`src/schedule.ts`, `modernZones` from `src/zones.ts` and types from
`src/types.ts`. No host, persistence, parser, editing or Brain protocol here.

## Check locally

Use Node 24 (tested on 24.24.0, npm 11.21.3) and [stage 0's pinned Python
and zone files](README.md). From the repository root:

```sh
npm ci --ignore-scripts --no-audit --no-fund --cache .npm-cache
python3 -IB verify.py
npm run check
```

The first command installs the project-local compiler once. `npm run check`
is the offline stage 1 gate. It runs strict `tsc` without emitting files, then
Node loads the TypeScript directly. A single Python process verifies the
original lock digest and verifier, loads the locked reference and returns
inputs and answers in memory. Neither production code nor the generator reads
candidate output to create answers.

- Compare complete values, including driver order, all four timestamps and
  failure details, against 22 handwritten cases, 250 schedulable DAGs and
  11 probes. Deep-freeze and compare inputs in original, tasks reversed,
  links reversed and both reversed orders.
- `checks/oracle.py` commits five seeds × 50 networks (5–14 tasks, 2024–32).
  Reproduce failures by the printed `seed/index`. Check both endpoint vectors,
  float bounds and active links for every type and lag sign. Require UTC and
  Chicago, spring and fall offset changes, split days, holidays and replacements.
- Probes cover calendar fields, midnight handoff, invalid project times,
  valid shifts separated by DST, and a milestone at the **same offset** in
  both passes that changes from close to open only in the late schedule.

## Review points

- `calendar.ts` indexes cumulative ends, not individual minutes. A binary
  search uses the slot at `x` for opening, the one before `x` for closing
  (except at zero). Explicit UTC-only ECMAScript date operations encode
  Gregorian wall coordinates; they do not supply the zone or current time.
  An injected rule receives local minutes from 1970-01-01 00:00 as if UTC
  and returns offset minutes east of UTC or a rejection reason.
- `modernZones()` supplies UTC and the Chicago rule in effect since 2007
  (second Sunday in March, first Sunday in November) under the 2026f pin.
  Earlier Chicago dates return `InvalidCalendar` / `zone`, not extrapolated
  offsets. No historic archive or automatic rule updates. Review this rule
  with any future lock change. No operating-system zone data is bundled.
- `graph.ts` validates sorted copies and uses iterative DFS for a reproducible
  cycle witness and reverse postorder. `schedule.ts` propagates endpoint
  bounds forward, caps **every** late finish at the maximum early finish,
  and takes successor bounds in reverse. Early margins supply free float
  and all tight links. Separate forward traversals propagate opening ties
  independently for early and late milestones.
- No runtime packages or forked code. The only development package is
  [TypeScript 5.9.3](https://www.npmjs.com/package/typescript/v/5.9.3)
  (Apache-2.0, no transitive packages; tarball and integrity in
  `package-lock.json`). Node and npm are local tools, not shipped.
  [Stage 0 provenance](LICENSES.md) still applies to the reference.

These checks address small modern scheduling projections, not production
limits, other runtimes, file compatibility or scenario/history behavior.
