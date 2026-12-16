import { compareBaseline, compareScenario, fork, scenarioPatch, trace } from "../src/analysis.ts";
import { applyEdits } from "../src/changes.ts";
import { blankPlan, digest, project } from "../src/model.ts";

export const office = {
  zone: "America/Chicago", start: "2026-01-05T09:00", until: "2026-01-24", minutesPerDay: 480,
  week: [[[540, 1020]], [[540, 1020]], [[540, 1020]], [[540, 1020]], [[540, 1020]], [], []],
  overrides: {},
};

export const releaseEdits = [
  { op: "addTask", id: "engineering", kind: "group", title: "Engineering" },
  { op: "addTask", id: "design", key: "design", parent: "engineering", duration: 1440, title: "Design" },
  { op: "addTask", id: "build", parent: "engineering", duration: 1920, title: "Build" },
  { op: "addTask", id: "procure", duration: 4320, title: "Procurement" },
  { op: "addTask", id: "ship", duration: 0, title: "Ship" },
  { op: "addLink", from: "design", to: "build" },
  { op: "addLink", from: "Build", to: "Ship" },
  { op: "addLink", id: "procure-ship", from: "Procurement", to: { title: "Ship" }, type: "FS", lag: 0 },
  { op: "captureBaseline", name: "approved" },
];

function value(outcome) {
  if (!outcome.ok) throw new Error(JSON.stringify(outcome));
  return outcome.value;
}

export function demo(zones) {
  const source = value(applyEdits(blankPlan("release", office), releaseEdits, zones)).state;
  const sourceDigest = digest(source);
  const branch = fork(source);
  const slipped = value(applyEdits(branch, [{ op: "updateTask", task: "Design", set: { floor: 2400 } }], zones)).state;
  const comparison = value(compareScenario(source, slipped, zones));
  const patch = value(scenarioPatch(source, slipped, zones));
  const applied = value(applyEdits(source, [patch], zones));
  const undone = value(applyEdits(applied.state, applied.changes.previous, zones));
  const elsewhere = value(applyEdits(source, [{ op: "updateTask", task: "procure", set: { duration: 4200 } }], zones)).state;
  return {
    originalDoc: source,
    sourceDigest,
    sourceDigestAfterScenario: digest(source),
    original: project(source, zones),
    scenario: project(slipped, zones),
    comparison: { finish: comparison.finish, procurementFloat: comparison.tasks.find(task => task.id === "procure").totalFloat },
    patch,
    applied: applied.changes,
    undoDigest: digest(undone.state),
    baseline: value(compareBaseline(applied.state, "approved", zones)),
    conflict: applyEdits(elsewhere, [patch], zones),
    trace: value(trace(applied.state, "Ship", zones)),
  };
}
