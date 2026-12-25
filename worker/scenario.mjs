// One Brain-hosted Plan session, run identically against workerd (over a Service Binding) and Node Brain.
import assert from "node:assert/strict";
import { canonical } from "../src/canonical.ts";
import { applyEdits } from "../src/changes.ts";
import { planBackend } from "../src/kit.ts";
import { blankPlan, digest } from "../src/model.ts";
import { modernZones } from "../src/zones.ts";
import { office, releaseEdits } from "../checks/demo.mjs";

const zones = modernZones();
const backend = planBackend(zones);

export function context(artifact = "release", overrides = {}) {
  return {
    version: 1, issuedAt: Date.now(), organization: "org", canvas: "canvas", artifact,
    actor: { kind: "agent", id: "planner", label: "Planner" }, role: "editor", ...overrides,
  };
}

function value(outcome, label) {
  assert.equal(outcome.ok, true, label + ": " + JSON.stringify(outcome).slice(0, 600));
  return outcome.value;
}

function local(state, edits) {
  const result = applyEdits(state, edits, zones);
  assert.ok(result.ok, JSON.stringify(result));
  return result.value.state;
}

// call(method, input, ctx) -> Outcome. Returns the transcript of every outcome, minus wall-clock fields.
export async function scenario(call) {
  const transcript = [];
  const send = async (label, method, input, ctx = context()) => {
    const outcome = await call(method, input, ctx);
    transcript.push([label, outcome.ok && method === "lastEdited" ? { ...outcome, value: { ...outcome.value, clockMs: "clock" } } : outcome]);
    return outcome;
  };
  const blank = blankPlan("release", office);

  assert.equal((await send("viewer create", "create", { state: blank }, context("release", { role: "viewer" }))).code, "RoleForbidden");
  assert.equal((await send("head before create", "head", {})).code, "ArtifactNotFound");
  const created = value(await send("create", "create", { state: blank }), "create");
  assert.equal(created.tx, "0");

  const first = { requestId: 1, baseTx: "0", edits: releaseEdits };
  const written = value(await send("apply release", "apply", first), "apply");
  assert.equal(written.tx, "1");
  const source = local(blank, releaseEdits);
  assert.deepEqual(written.changes.edits[0], { entity: "digest", before: digest(blank), after: digest(source) });
  assert.deepEqual(written.domainCounts, applyEdits(blank, releaseEdits, zones).value.changes.counts);
  assert.deepEqual(await send("retry same requestId", "apply", first), { ok: true, value: written });
  assert.equal((await send("requestId reused, other body", "apply", { ...first, edits: [] })).code, "RequestMismatch");

  const slip = [{ op: "updateTask", task: "Design", set: { floor: 2400 } }];
  const stale = await send("stale baseTx", "apply", { requestId: 2, baseTx: "0", edits: slip });
  assert.equal(stale.code, "Conflict");
  const slipped = value(await send("apply slip", "apply", { requestId: 3, baseTx: "1", edits: slip }), "slip");
  const slippedState = local(source, slip);
  assert.deepEqual(slipped.changes.edits.find(item => item.entity === "finish"),
    { entity: "finish", before: [4320, "2026-01-15T17:00-06:00"], after: [5760, "2026-01-20T17:00-06:00"] });
  const read2 = value(await send("read tx 2", "read", {}), "read");
  assert.equal(canonical(read2.state), canonical(slippedState));

  const longer = [{ op: "updateTask", task: "build", set: { duration: 2400 } }];
  const truncated = value(await send("apply with diffLimit 1", "apply", { requestId: 4, diffLimit: 1, edits: longer }), "diffLimit");
  assert.equal(truncated.truncated, true);
  assert.equal(truncated.changes, null);
  assert.ok(truncated.domainCounts.schedule > 1);
  const cycle = await send("cycle refused", "apply", { requestId: 5, edits: [{ op: "addLink", from: "ship", to: "design" }] });
  assert.equal(cycle.code, "Cycle");
  assert.deepEqual(cycle.details.tasks, ["build", "ship", "design", "build"]);

  const undone = value(await send("undo via previous", "apply", { requestId: 6, edits: truncated.previous }), "undo");
  assert.equal(undone.tx, "4");
  const read4 = value(await send("read after undo", "read", {}), "read");
  assert.equal(digest(read4.state), digest(slippedState));
  assert.equal(read4.digest, read2.digest);

  const since = value(await send("changesSince 0", "changesSince", { tx: "0" }), "changesSince");
  assert.deepEqual(since.changes.map(item => item.tx), ["1", "2", "3", "4"]);
  const describe = value(await send("describe 600", "describe", { budget: 600 }), "describe");
  assert.deepEqual(describe, backend.describe(read4.state, 600).value);
  const trace = value(await send("trace Ship", "traceInstance", { query: { task: "Ship" } }), "trace");
  assert.deepEqual(trace, backend.trace(read4.state, { task: "Ship" }).value);
  assert.deepEqual(trace.chain, ["design", "build", "ship"]);
  const verify = value(await send("verifyIntegrity", "verifyIntegrity", {}), "verify");
  assert.deepEqual(verify, backend.verifyIntegrity(read4.state));
  assert.equal(verify.ok, true);
  assert.equal((await send("describe too small", "describe", { budget: 20 })).code, "BudgetTooSmall");

  const reverted = value(await send("revertTo 1", "revertTo", { requestId: 7, tx: "1" }), "revertTo");
  assert.equal(reverted.tx, "5");
  assert.equal(canonical(value(await send("read after revert", "read", {}), "read").state), canonical(source));
  assert.equal(canonical(value(await send("read at 2", "read", { at: "2" }), "read").state), canonical(slippedState));
  value(await send("lastEdited", "lastEdited", {}), "lastEdited");

  assert.equal((await send("other organization", "head", {}, context("release", { organization: "intruder" }))).code, "TenantMismatch");
  assert.equal((await send("other canvas", "apply", { requestId: 8, edits: slip }, context("release", { canvas: "elsewhere" }))).code, "TenantMismatch");
  assert.equal((await send("viewer apply", "apply", { requestId: 9, edits: slip }, context("release", { role: "viewer" }))).code, "RoleForbidden");
  assert.equal((await send("stale context", "head", {}, context("release", { issuedAt: Date.now() - 120_000 }))).code, "InvalidContext");

  const forked = value(await send("fork at 2", "fork", { requestId: 10, at: "2", target: context("release-what-if") }), "fork");
  assert.equal(forked.sourceTx, "2");
  const copy = value(await send("read fork", "read", {}, context("release-what-if")), "read fork");
  assert.equal(canonical(copy.state), canonical(slippedState));
  assert.equal(copy.state.origin, undefined);

  assert.deepEqual(await send("destroy", "destroy", {}), { ok: true, value: { destroyed: true } });
  assert.equal((await send("head after destroy", "head", {})).code, "Deleted");
  assert.equal((await send("create after destroy", "create", { state: blank })).code, "Deleted");
  assert.deepEqual(await send("destroy again", "destroy", {}), { ok: true, value: { destroyed: true } });
  value(await send("fork survives", "head", {}, context("release-what-if")), "fork head");
  return { transcript, forkDigest: copy.digest };
}
