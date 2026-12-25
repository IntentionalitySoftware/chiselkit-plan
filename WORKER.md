# Private Plan Worker on ChiselKit Brain (local only)

`worker/` hosts Plan's `planBackend` in
[ChiselKit Brain](https://github.com/IntentionalitySoftware/chiselkit-brain)'s
Cloudflare Durable Object adapter. It is reachable only through a
`WorkerEntrypoint` over a Service Binding. **It has never been deployed.** The
checks run it in a local `workerd` and never contact Cloudflare.

## Layout

- [`worker/index.ts`](worker/index.ts):
  - `PlanObject extends BrainObject`, with `backend: planBackend(modernZones())`.
  - `Plan extends WorkerEntrypoint`, implementing the generated `PlanContract`.
    It exposes 12 methods: `create`, `head`, `read`, `apply`, `revertTo`,
    `changesSince`, `describe`, `traceInstance` (Brain `trace`;
    `WorkerEntrypoint` reserves `trace`), `verifyIntegrity`, `lastEdited`,
    `fork` and `destroy`.
  - Each method forwards through Brain's own `BrainService.call` logic:
    context check, tenant pin, one object per artifact. It is called as a
    module-level function, so it is not an RPC method.
  - The default `fetch` returns 404.
- [`worker/contract.mjs`](worker/contract.mjs): the single source of the
  contract (method schemas, error codes, limits). It writes
  `.build/worker/contract.json` and `contract.ts`, which are generated and
  not committed. They are pinned to the Plan commit (`git rev-parse HEAD`,
  with `sourceModified` recorded) and to the Brain commit resolved in
  `worker/package-lock.json`.
- [`worker/wrangler.json`](worker/wrangler.json): this file is a config to
  inspect, not a deployment. It sets no `routes`, `route`, `triggers`,
  `vars` or `services`, and has `workers_dev: false` and
  `preview_urls: false`. It binds `ARTIFACTS` to `PlanObject` with a SQLite
  migration. A caller Worker would bind it with
  `{"binding": "PLAN", "service": "chiselkit-plan", "entrypoint": "Plan"}`.
- [`worker/package.json`](worker/package.json): a separate package, so the
  root install stays TypeScript-only. Its dependencies:
  - `@chiselkit/brain` from
    `git+https://github.com/IntentionalitySoftware/chiselkit-brain.git#805908b48a58866096b59e4d87d687b60f2e6ec5`
    (Brain `main` after IntentionalitySoftware/chiselkit-brain#2, #3, #4 and
    #5; MIT; no runtime dependencies; exports TypeScript source)
  - `@cloudflare/workers-types` 5.20261209.1
  - `esbuild` 0.28.2
  - `workerd` 1.20261209.1
  - `typescript` 5.9.3

  These are the versions Brain's own tests use. `npm ci` works without SSH
  keys.

## Check locally

```sh
cd worker
npm ci --no-audit --no-fund
npm run check
```

`worker/check.mjs` does the following:

1. Generates the contract and type-checks `index.ts` against it with Brain's
   compiler flags.
2. Checks the config keys above.
3. Bundles with esbuild. The bundle's only import must be `cloudflare:workers`,
   with no Brain `node.ts`, no Sheet code and no `node:` modules.
4. Starts `workerd` with three services: the Plan Worker (SQLite-backed DO on
   local disk), a probe, and a test caller. The caller binds the `Plan`
   entrypoint, the default entrypoint and the probe.
5. Checks the RPC surface:
   - `Plan` exposes exactly the contract methods.
   - `PlanObject` exposes exactly Brain's `call`, `markTombstone` and
     `tombstonePin`.
   - `call`, `trace`, `env`, `ctx` and `markTombstone` cannot be called on the
     entrypoint.
   - The default `fetch` returns 404 with an empty body.
6. Runs [`worker/scenario.mjs`](worker/scenario.mjs), 33 calls over the
   Service Binding:
   - viewer `create` → `RoleForbidden`; `head` before create →
     `ArtifactNotFound`; `create` → tx 0
   - `apply` of the demo edits → tx 1, with Plan change records and
     `domainCounts`
   - retry with the same `requestId` → identical receipt; same `requestId`
     with another body → `RequestMismatch`
   - stale `baseTx` → `Conflict`; Design's slip → finish 15 → 20 January
   - `diffLimit: 1` → `truncated` with domain counts (Brain#2); a cycle →
     Plan's typed `Cycle` with the task walk
   - undo by applying `Written.previous` → the earlier digest
   - `changesSince "0"` → 4 changes
   - `describe`, `traceInstance` and `verifyIntegrity` equal direct
     `planBackend` calls (Outcome unwrapping, Brain#2), and a too-small
     budget gives `BudgetTooSmall`
   - `revertTo` and `read {at}` reach the right states; `lastEdited`
   - other organization or canvas → `TenantMismatch`; viewer write →
     `RoleForbidden`; stale context → `InvalidContext`
   - `fork` at tx 2 into another artifact
   - `destroy`, then `head`/`create` → `Deleted`; `destroy` again → ok, and
     the fork survives
7. Restarts `workerd` on the same disk. The fork reads back with the same
   digest, and the destroyed plan is still `Deleted`.
8. Runs the same 33 calls on Brain's Node adapter (`openNodeBrain`, SQLite) and
   requires every outcome to be identical, apart from `lastEdited.clockMs`.

Result on this stage's run: `Worker PASS: 33 calls over a Service Binding in
workerd 2026-12-09 equal Node Brain`.

## Plan changes for Brain main

- `src/brain-shape.ts` mirrors Brain's current `Kit`/`BackendAdapter`
  (`ApplyOptions`, `DomainSummary`, `describe`/`trace`/`verifyIntegrity` may
  return an `Outcome`).
- `planKit`/`planBackend` pass `diffLimit` to `applyEdits` and return Plan's
  ChangeSet `counts` and `truncated`. `describe` and `trace` now return
  Plan's `Outcome` directly, so Brain returns Plan's typed refusals (for
  example `BudgetTooSmall`) instead of wrapping them as values.
- One cast in `src/analysis.ts` (`trace`), so the source also type-checks
  under Brain's flags (`exactOptionalPropertyTypes` off). No behaviour change:
  the stage 2 portability transcript keeps its SHA-256.

## Gaps against Brain `805908b`

- **No domain digest hook.** `Inputs.tx` and `digest(state)` →
  `domainDigest` are not on Brain main. `Revision.digest` is Brain's
  `hash({state, timeZone})`, not Plan's `digest(plan)`. Plan's `applyPatch`
  base, scenario `origin` and baseline digests are Plan digests. A host that
  previews (CSV, scenario patch) must `read` the state and compute Plan's
  digest itself, and should send `baseTx` as well.
- **No fork hook.** Brain's `fork` copies the state as-is, so the copy has no
  Plan `origin` (the scenario asserts `origin` is absent).
  `compareScenario(source, copy)` therefore reports the source as changed, and
  `scenarioPatch` refuses it. Plan's own `fork` (a JSON command) still pins
  correctly; a Brain-hosted what-if needs the planned
  `fork(state, {sourceTx, sourceDigest, sourceDomainDigest})` hook.
- **Host-side composition remains Plan's job:** preview = `read` at a tx plus
  a direct kit call. No paged `read`, and no per-task last actor.
- **Packaging:** Brain is unpublished and exports `.ts`, so Plan bundles it
  with esbuild. Brain's `scripts/generate-contract.mjs` is not in its package
  `exports` and cannot express open JSON maps, so Plan has its own small
  generator in the same style. Brain's `checkContext` is not exported, which
  is why the entrypoint reuses `BrainService.prototype.call`.
- No jobs (Plan has no executor), no measured isolate memory or latency, no
  deployment, and no auth: the host issues caller contexts.
