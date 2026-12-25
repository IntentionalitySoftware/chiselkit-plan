import { sha256 } from "../src/canonical.ts";
import { blankPlan } from "../src/model.ts";
import { office, releaseEdits } from "./demo.mjs";

const spring = {
  zone: "America/Chicago", start: "2026-03-06T16:00", until: "2026-03-20", minutesPerDay: 480,
  week: [[[540, 720], [780, 1020]], [[540, 720], [780, 1020]], [[540, 720], [780, 1020]],
    [[540, 720], [780, 1020]], [[540, 720], [780, 1020]], [], []],
  overrides: { "2026-03-09": [], "2026-03-10": [[600, 720], [780, 900]] },
};

const fieldEdits = [
  [{ op: "addTask", id: "site", kind: "group", title: "Site work 🚧" }],
  [{ op: "addTask", id: "survey", parent: "site", duration: 240, title: "Survey", key: "survey" },
    { op: "addTask", id: "permit", parent: "site", duration: 0, floor: 960, title: "Permit" },
    { op: "addTask", id: "pour", parent: "site", duration: 720, title: "Pour" },
    { op: "addTask", duration: 45, title: "Café sign-off" }],
  [{ op: "addLink", from: "survey", to: "pour", type: "SS", lag: 120 },
    { op: "addLink", from: "permit", to: "pour", type: "FS", lag: 0 },
    { op: "addLink", from: "pour", to: "t1", type: "FF", lag: -30 },
    { op: "addLink", from: "survey", to: "t1", type: "SF", lag: 600 }],
  [{ op: "captureBaseline", name: "kickoff" }],
  [{ op: "setOverride", date: "2026-03-12", day: [] }],
  [{ op: "updateLink", link: { from: "survey", to: "pour" }, set: { lag: -60 } }],
  [{ op: "moveTask", task: "Café sign-off", parent: "site", index: 0 }],
  [{ op: "updateTask", task: "Pour", set: { duration: 1200, title: "Pour slab" } }],
  [{ op: "addLink", from: "pour", to: "survey" }],
  [{ op: "removeTask", task: "permit" }],
  [{ op: "updateCalendar", set: { until: "2026-03-13" } }],
  [{ op: "updateCalendar", set: { start: "2026-03-09T09:00", until: "2026-03-27" } }],
];

export function transcript(call) {
  const lines = [];
  const send = request => {
    const text = call(request);
    lines.push(text);
    return JSON.parse(text);
  };
  const value = request => {
    const outcome = send(request);
    if (!outcome.ok) throw new Error(`unexpected failure ${JSON.stringify(outcome).slice(0, 200)}`);
    return outcome.value;
  };

  const source = value({ command: "apply", state: blankPlan("release", office), edits: releaseEdits }).state;
  value({ command: "digest", state: source });
  value({ command: "schedule", state: source });
  value({ command: "describe", state: source, budget: 600 });
  value({ command: "trace", state: source, task: "Ship" });
  value({ command: "trace", state: source, task: "engineering" });
  value({ command: "verify", state: source });
  const branch = value({ command: "fork", state: source });
  const slipped = value({ command: "apply", state: branch, edits: [{ op: "updateTask", task: "Design", set: { floor: 2400 } }] }).state;
  value({ command: "compareScenario", source, scenario: slipped });
  const patch = value({ command: "scenarioPatch", source, scenario: slipped });
  const applied = value({ command: "apply", state: source, edits: [patch] });
  const undone = value({ command: "apply", state: applied.state, edits: applied.changes.previous }).state;
  value({ command: "digest", state: undone });
  value({ command: "compareBaseline", state: applied.state, name: "approved" });
  value({ command: "apply", state: source, edits: [patch], diffLimit: 3 });
  send({ command: "apply", state: applied.state, edits: [patch] });
  send({ command: "apply", state: source, edits: [{ op: "addLink", from: "ship", to: "design" }] });
  send({ command: "apply", state: source, edits: [{ op: "addTask", id: "copy", duration: 5, title: "Design" },
    { op: "removeTask", task: "Design" }] });
  send({ command: "describe", state: source, budget: 20 });
  send({ command: "schedule", state: { tasks: 1 } });
  send({ command: "nope" });

  let field = blankPlan("field", spring);
  const history = [field];
  for (const edits of fieldEdits) {
    const outcome = send({ command: "apply", state: field, edits });
    if (outcome.ok) {
      field = outcome.value.state;
      history.push(field);
    }
  }
  value({ command: "trace", state: field, task: "t1" });
  value({ command: "compareBaseline", state: field, name: "kickoff" });
  value({ command: "transition", state: history[1], target: field });
  value({ command: "transition", state: field, target: history[1] });
  value({ command: "normalize", state: field });

  const csv = value({ command: "exportCsv", state: source });
  value({ command: "previewCsv", state: source, tasks: csv.tasks });
  value({ command: "importCsv", state: blankPlan("release", office), tasks: csv.tasks.replace(/,predecessors,/, ",notes,"), links: csv.links });
  const fieldCsv = value({ command: "exportCsv", state: field, bom: true });
  value({ command: "previewCsv", state: field, tasks: fieldCsv.tasks.replace("\r\n", "\r\nextra,,\"Nouvelle tâche, «v2»\",task,site,1.5h,2026-03-10T10:00,\"t1 SS-30m; survey FF+1h\",,,,,,,\r\n"),
    removeMissing: true });
  value({ command: "importCsv", state: field, tasks: "id,duration\npour,3d\n" });
  send({ command: "importCsv", state: field, tasks: "id,duration\npour,3d\n", removeMissing: true });
  send({ command: "importCsv", state: source, tasks: "id,duration,predecessors\ndesign,3,ship\nship,0d,design\n" });
  send({ command: "previewCsv", state: source, tasks: "id,title\n\"unterminated\n" });
  const text = lines.join("\n") + "\n";
  return { text, lines: lines.length, sha256: sha256(text) };
}
