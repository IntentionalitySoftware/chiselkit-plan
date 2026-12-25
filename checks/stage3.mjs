import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { canonical } from "../src/canonical.ts";
import { applyEdits } from "../src/changes.ts";
import { parseCsv } from "../src/csv.ts";
import { exportCsv, formatDuration, importCsv, parseDuration, previewCsv } from "../src/interchange.ts";
import { blankPlan, digest, normalize, project } from "../src/model.ts";
import { handle } from "../src/service.ts";
import { modernZones } from "../src/zones.ts";
import { office, releaseEdits } from "./demo.mjs";

const SEEDS = [3301, 47119, 90001, 123457, 271828];
const PLANS = 24;
const zones = modernZones();
const python = spawn("python3", ["-IB", "checks/csv_reference.py"], { stdio: ["pipe", "pipe", "inherit"] });
const answers = createInterface({ input: python.stdout })[Symbol.asyncIterator]();
let asked = 0;
const tally = new Map();
const count = (label, amount = 1) => tally.set(label, (tally.get(label) ?? 0) + amount);

async function ask(queries) {
  asked += queries.length;
  python.stdin.write(JSON.stringify(queries) + "\n");
  const { value, done } = await answers.next();
  assert.ok(!done, "reference process ended");
  return JSON.parse(value);
}

function freeze(value) {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    for (const item of Object.values(value)) freeze(item);
    Object.freeze(value);
  }
  return value;
}

function ok(outcome, label = "") {
  assert.ok(outcome.ok, label + " " + JSON.stringify(outcome).slice(0, 2000));
  return outcome.value;
}

function random(seed) {
  let state = seed >>> 0;
  const next = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const int = (low, high) => low + Math.floor(next() * (high - low + 1));
  const pick = items => items[int(0, items.length - 1)];
  const shuffle = items => {
    for (let i = items.length - 1; i > 0; i--) {
      const j = int(0, i);
      [items[i], items[j]] = [items[j], items[i]];
    }
    return items;
  };
  return { next, int, pick, shuffle };
}

const build = (calendar, edits, id = "csv") => ok(applyEdits(blankPlan(id, calendar), edits, zones), "build").state;
const codes = preview => preview.problems.map(problem => problem.code);
const blocks = preview => preview.problems.filter(problem => problem.severity === "block");

const spring = {
  zone: "America/Chicago", start: "2026-03-02T08:00", until: "2026-07-01", minutesPerDay: 480,
  week: [[[480, 720], [780, 1020]], [[480, 720], [780, 1020]], [[480, 720], [780, 1020]],
    [[480, 720], [780, 1020]], [[480, 720], [780, 1020]], [], []],
  overrides: { "2026-03-09": [], "2026-03-10": [[600, 720], [780, 900]], "2026-03-14": [[540, 720]] },
};
const utc450 = {
  zone: "UTC", start: "2026-10-30T09:30", until: "2027-03-01", minutesPerDay: 450,
  week: [[[540, 990]], [[540, 990]], [[540, 990]], [[540, 990]], [[540, 990]], [], []],
  overrides: { "2026-12-25": [], "2027-01-01": [] },
};
const wide = { ...office, until: "2026-05-01" };

function demoPlan() {
  return build(office, releaseEdits, "release");
}

const DEMO_TASKS = [
  "id,key,title,kind,parent,duration,start_no_earlier_than,predecessors,early_start,early_finish,late_start,late_finish,total_float,free_float,critical",
  "engineering,,Engineering,group,,,,,'2026-01-05T09:00-06:00,'2026-01-13T17:00-06:00,'2026-01-07T09:00-06:00,'2026-01-15T17:00-06:00,,,",
  "design,design,Design,task,engineering,3d,,,'2026-01-05T09:00-06:00,'2026-01-07T17:00-06:00,'2026-01-07T09:00-06:00,'2026-01-09T17:00-06:00,2d,0d,no",
  "build,,Build,task,engineering,4d,,design,'2026-01-08T09:00-06:00,'2026-01-13T17:00-06:00,'2026-01-12T09:00-06:00,'2026-01-15T17:00-06:00,2d,2d,no",
  "procure,,Procurement,task,,9d,,,'2026-01-05T09:00-06:00,'2026-01-15T17:00-06:00,'2026-01-05T09:00-06:00,'2026-01-15T17:00-06:00,0d,0d,yes",
  "ship,,Ship,milestone,,0d,,\"build, procure\",'2026-01-15T17:00-06:00,'2026-01-15T17:00-06:00,'2026-01-15T17:00-06:00,'2026-01-15T17:00-06:00,0d,0d,yes",
].join("\r\n") + "\r\n";
const DEMO_LINKS = "id,from,to,type,lag,critical\r\nbuild-ship,build,ship,FS,0d,no\r\ndesign-build,design,build,FS,0d,no\r\nprocure-ship,procure,ship,FS,0d,yes\r\n";

async function handwritten() {
  const source = freeze(demoPlan());
  const exported = ok(exportCsv(source, zones));
  assert.equal(exported.tasks, DEMO_TASKS);
  assert.equal(exported.links, DEMO_LINKS);
  assert.equal(ok(exportCsv(source, zones, { bom: true })).tasks, "\ufeff" + DEMO_TASKS);
  const [errors] = await ask([["export", { tasks: exported.tasks, links: exported.links }]]);
  assert.deepEqual(errors, []);
  const same = ok(previewCsv(source, { tasks: exported.tasks }, zones));
  assert.deepEqual([same.blocked, same.digest, same.edit.edits, same.problems], [false, digest(source), [], []]);
  count("demo golden");

  for (const [text, mpd, expected] of [
    ["3d", 480, 1440], ["4h", 480, 240], ["90m", 480, 90], ["1d4h", 480, 720], ["1d 4h 30m", 480, 750], ["2 days", 480, 960],
    ["1.5d", 480, 720], ["0.5h", 480, 30], ["1.5d", 450, 675], ["1d", 450, 450], ["0", 480, 0], ["0d", 480, 0], [" 3 D ", 480, 1440],
    ["3", 480, "unit"], ["", 480, "empty"], ["3x", 480, "unit"], ["0.3m", 480, "inexact"], ["1d1d", 480, "syntax"], ["-1d", 480, "syntax"],
    ["1,5d", 480, "syntax"], ["999999999999999d", 480, "range"],
  ]) assert.equal(parseDuration(text, mpd), expected, text);
  for (const [minutes, mpd, text] of [[0, 480, "0d"], [1440, 480, "3d"], [750, 480, "1d4h30m"], [-60, 480, "-1h"], [500, 450, "1d50m"]]) {
    assert.equal(formatDuration(minutes, mpd), text);
    if (minutes >= 0) assert.equal(parseDuration(text, mpd), minutes);
  }
  count("duration grammar");

  const blank = freeze(blankPlan("typed", wide));
  const typed = [
    "ID,Name,Duration,Predecessors",
    "design,Design,3d,",
    "build,Build,4d,design",
    "qa,QA,2d,\"build FS+2d, design SS-4h\"",
    "docs,Docs,1d,\"qa ff-1d; build SF + 90m\"",
    "ship,Ship,0,\"docs, qa\"",
  ].join("\n");
  const imported = ok(importCsv(blank, { tasks: typed }, zones));
  assert.deepEqual(imported.state.links, [
    { id: "build-docs", from: "build", to: "docs", type: "SF", lag: 90 },
    { id: "build-qa", from: "build", to: "qa", type: "FS", lag: 960 },
    { id: "design-build", from: "design", to: "build", type: "FS", lag: 0 },
    { id: "design-qa", from: "design", to: "qa", type: "SS", lag: -240 },
    { id: "docs-ship", from: "docs", to: "ship", type: "FS", lag: 0 },
    { id: "qa-docs", from: "qa", to: "docs", type: "FF", lag: -480 },
    { id: "qa-ship", from: "qa", to: "ship", type: "FS", lag: 0 },
  ]);
  const [reference] = await ask([["schedule", normalize(imported.state)]]);
  assert.deepEqual(project(imported.state, zones).rows, reference.rows);
  const undo = ok(applyEdits(imported.state, imported.changes.previous, zones));
  assert.equal(digest(undo.state), digest(blank));
  const again = previewCsv(imported.state, { tasks: typed }, zones);
  assert.deepEqual(ok(again).edit.edits, []);
  count("typed predecessors");

  const office2 = freeze(build(wide, [{ op: "addTask", id: "a", duration: 480 }, { op: "addTask", id: "m", duration: 0 }]));
  const floors = text => previewCsv(office2, { tasks: "id,duration,start_no_earlier_than\na,1d," + text + "\nm,0d,\n" }, zones).value;
  const floorOf = text => {
    const preview = floors(text);
    return preview.blocked ? blocks(preview)[0].reason : preview.tasks.change[0]?.fields.floor?.[1];
  };
  assert.equal(floorOf("5d"), 2400);
  assert.equal(floorOf("2026-01-12"), 2400);
  assert.equal(floorOf("2026-01-12T13:00"), 2640);
  assert.equal(floorOf("2026-01-12 13:00"), 2640);
  assert.equal(floorOf("2026-01-12T19:00Z"), 2640);
  assert.equal(floorOf("2026-01-10T12:00"), 2400);
  assert.equal(floorOf("2026-02-30"), "date");
  assert.equal(floorOf("2026-03-08T02:30"), "missing");
  assert.equal(floorOf("2026-11-01T01:30"), "ambiguous");
  assert.equal(floorOf("2026-06-01"), "window");
  const early = floors("2026-01-01");
  assert.deepEqual([early.tasks.change[0].fields.floor[1], codes(early)], [0, ["FloorBeforeStart"]]);
  const milestone = t => previewCsv(office2, { tasks: "id,duration,start_no_earlier_than\na,1d,\nm,0d," + t + "\n" }, zones).value;
  assert.equal(milestone("2026-01-09T17:00").tasks.change[0].fields.floor[1], 2400);
  assert.equal(blocks(milestone("2026-01-10"))[0].reason, "milestone");
  count("floor dates");

  const problems = (files, options = {}, doc = source) => ok(previewCsv(doc, files, zones, options));
  const expectBlock = (files, code, extra = {}, doc = source, options = {}) => {
    const preview = problems(files, options, doc);
    assert.equal(preview.blocked, true, code);
    assert.equal(preview.edit, null);
    const found = blocks(preview).find(problem => problem.code === code);
    assert.ok(found, code + " in " + JSON.stringify(preview.problems));
    for (const [key, value] of Object.entries(extra)) assert.deepEqual(found[key], value, code + " " + key);
    const blocked = importCsv(doc, files, zones, options);
    assert.equal(blocked.code, "ImportBlocked");
    count("block " + code);
    return found;
  };
  const header = "id,title,duration,predecessors\n";
  expectBlock({ tasks: header + "a,\"unterminated,1d,\n" }, "Malformed", { reason: "unterminated-quote", line: 2 });
  expectBlock({ tasks: header + "a,5\" pipe,1d,\n" }, "Malformed", { reason: "stray-quote", cell: "B2" });
  expectBlock({ tasks: header + "a,\"x\"y,1d,\n" }, "Malformed", { reason: "text-after-quote" });
  expectBlock({ tasks: header + "a,A,1d\n" }, "RaggedRow", { row: 2, fields: 3, expected: 4 });
  expectBlock({ tasks: header + "a,A,1d,,extra\n" }, "RaggedRow");
  expectBlock({ tasks: "title,duration\nA,1d\n" }, "MissingColumn", { column: "id" });
  expectBlock({ tasks: "id,title,name,duration\na,A,B,1d\n" }, "DuplicateColumn", { column: "title" });
  expectBlock({ tasks: "id,duration,Deadline\na,1d,2026-02-01\n" }, "UnsupportedColumn", { header: "Deadline", cell: "C1" });
  expectBlock({ tasks: "" }, "MissingHeader");
  expectBlock({ tasks: header + ",A,1d,\n" }, "MissingId", { cell: "A2" });
  expectBlock({ tasks: header + "a b,A,1d,\n" }, "InvalidId");
  expectBlock({ tasks: header + "a,A,1d,\na,B,2d,\n" }, "DuplicateId", { row: 3, first: 2 });
  expectBlock({ tasks: header + "a,A,1d,nope\n" }, "MissingTask", { ref: "nope", entry: "nope", cell: "D2" }, blank);
  expectBlock({ tasks: header + "a,Same,1d,\nb,Same,1d,\nc,C,1d,Same FS+1d\n" }, "Ambiguous",
    { ref: "Same", choices: [{ id: "a", title: "Same" }, { id: "b", title: "Same" }] }, blank);
  expectBlock({ tasks: header + "a,A,3,\n" }, "InvalidDuration", { reason: "unit", value: "3" }, blank);
  expectBlock({ tasks: header + "a,A,0.3m,\n" }, "InvalidDuration", { reason: "inexact" }, blank);
  expectBlock({ tasks: header + "a,A,,\n" }, "InvalidDuration", { reason: "required" }, blank);
  expectBlock({ tasks: "id,kind,duration\nm,milestone,1d\n" }, "InvalidDuration", { reason: "milestone" }, blank);
  expectBlock({ tasks: header + "a,A,1d,\nb,B,1d,a FS+2x\n" }, "InvalidLag", { reason: "unit" }, blank);
  expectBlock({ tasks: header + "a,A,1d,b FS+1d\nb,B,1d,a SS-1h\n" }, "Cycle",
    { tasks: [{ id: "a", title: "A" }, { id: "b", title: "B" }, { id: "a", title: "A" }], links: ["a-b", "b-a"],
      rows: [{ link: "a-b", table: "tasks", row: 3, column: "predecessors" }, { link: "b-a", table: "tasks", row: 2, column: "predecessors" }] }, blank);
  expectBlock({ tasks: header + "a,A,1d,a\n" }, "Cycle", { links: ["a-a"] }, blank);
  expectBlock({ tasks: "id,kind,parent,duration\ng,group,,1d\n" }, "InvalidDuration", { reason: "group" }, blank);
  expectBlock({ tasks: "id,kind,parent,duration\na,task,,1d\nb,task,a,1d\n" }, "ParentNotGroup", { task: "b", parent: "a" }, blank);
  expectBlock({ tasks: "id,parent,duration\nb,zzz,1d\n" }, "MissingParent", { ref: "zzz" }, blank);
  expectBlock({ tasks: "id,kind,parent,duration\ng,group,h,\nh,group,g,\n" }, "InvalidOutline", {}, blank);
  expectBlock({ tasks: "id,kind,duration,predecessors\ng,group,,\na,task,1d,g\n" }, "GroupLink", { link: "g-a", task: "g" }, blank);
  expectBlock({ tasks: "id,key,duration\na,b,1d\nb,,1d\n" }, "DuplicateKey", { key: "b" }, blank);
  expectBlock({ tasks: "id,kind,duration\na,thing,1d\n" }, "InvalidKind", {}, blank);
  expectBlock({ tasks: "id,key,duration\na,has space,1d\n" }, "InvalidKey", { cell: "B2" }, blank);
  expectBlock({ tasks: "id,title,duration\nDesign,,1d\n" }, "ChangedId", { id: "Design", original: "design" }, source);
  expectBlock({ tasks: exported.tasks, links: exported.links }, "ConflictingLinkSources");
  expectBlock({ tasks: "id,duration\na,99d\n" }, "WindowExceeded", {}, blank);
  expectBlock({ tasks: "id,duration,start_no_earlier_than\na,1d,2026-02-30\n" }, "InvalidFloor", { reason: "date" }, blank);
  expectBlock({ tasks: header + "a,\ud800,1d,\n" }, "InvalidText", {}, blank);
  expectBlock({ links: "id,from,to,type,lag\nx,design,build,XX,0\n" }, "InvalidType");
  expectBlock({ links: "id,from,to,type,lag\nx,design,build,FS,2\n" }, "InvalidLag", { reason: "unit" });
  expectBlock({ links: "id,from,to\nx,design,build\nx,build,ship\n" }, "DuplicateLink", { id: "x", first: 2 });
  expectBlock({ links: "id,from,to\nx,design,nowhere\n" }, "MissingTask", { ref: "nowhere", column: "to" });
  expectBlock({ links: "id,from,to\nx,design,engineering\n" }, "GroupLink", { task: "engineering" });
  expectBlock({ tasks: "x".repeat(4_000_001) }, "TooLarge");

  const numeric = freeze(build(wide, [{ op: "addTask", id: "007", duration: 480, title: "Bond" }, { op: "addTask", id: "ship", duration: 0 },
    { op: "addLink", from: "007", to: "ship" }]));
  const numericExport = ok(exportCsv(numeric, zones)).tasks;
  assert.ok(numericExport.includes("\r\n'007,"));
  const mangled = numericExport.replace("\r\n'007,", "\r\n7,").replace(",'007,", ",7,");
  expectBlock({ tasks: mangled }, "ChangedId", { id: "7", original: "007" }, numeric);
  expectBlock({ tasks: numericExport.replace("\r\n'007,", "\r\n7.00E+00,") }, "InvalidId", { suggest: "007" }, numeric);
  const roundTrip = ok(previewCsv(numeric, { tasks: numericExport }, zones));
  assert.deepEqual(roundTrip.edit.edits, []);

  const warn = (files, code, doc = source, options = {}) => {
    const preview = problems(files, options, doc);
    assert.equal(preview.blocked, false, JSON.stringify(preview.problems));
    const found = preview.problems.find(problem => problem.code === code && problem.severity === "warn");
    assert.ok(found, code);
    count("warn " + code);
    return [found, preview];
  };
  warn({ tasks: "id,title,duration\na,Caf\ufffd,1d\n" }, "ReplacementCharacter", blank);
  const [tabbed] = warn({ tasks: "id\tduration\tpredecessors\na\t1d\t\nb\t2h\t\"a SS+1h; a FF\"\n" }, "Delimiter", blank);
  assert.equal(tabbed.delimiter, "\t");
  const [ignored] = warn({ tasks: exported.tasks.replace("critical\r\n", "critical,Notes\r\n").replace(/yes\r\n/g, "yes,n\r\n").replace(/no\r\n/g, "no,\r\n").replace(/,,,\r\n/, ",,,,\r\n") }, "IgnoredColumn");
  assert.equal(ignored.header, "Notes");
  const edited = exported.tasks.replace("'2026-01-15T17:00-06:00,0d,0d,yes\r\nship", "'2026-01-16T17:00-06:00,0d,0d,yes\r\nship");
  const [computedWarning, computedPreview] = warn({ tasks: edited }, "ComputedIgnored");
  assert.deepEqual([computedWarning.column, computedWarning.cell, computedWarning.expected, computedPreview.edit.edits],
    ["late_finish", "L5", "2026-01-15T17:00-06:00", []]);
  const withoutShip = exported.tasks.split("\r\n").filter(line => !line.startsWith("ship,")).join("\r\n");
  const [absent, kept] = warn({ tasks: withoutShip }, "AbsentRows");
  assert.deepEqual([absent.count, kept.tasks.absent, kept.tasks.remove, kept.edit.edits], [1, ["ship"], [], []]);
  const removing = problems({ tasks: withoutShip }, { removeMissing: true });
  assert.deepEqual([removing.blocked, removing.tasks.remove, removing.tasks.absent, removing.links.remove],
    [false, ["ship"], [], ["build-ship", "procure-ship"]]);
  const removed = ok(importCsv(source, { tasks: withoutShip }, zones, { removeMissing: true }));
  assert.deepEqual(removed.state.tasks.map(task => task.id), ["engineering", "design", "build", "procure"]);
  const restored = ok(applyEdits(removed.state, removed.changes.previous, zones));
  assert.equal(digest(restored.state), digest(source));
  count("removeMissing opt-in and undo");

  const crPlan = build(wide, [{ op: "addTask", id: "a", duration: 60, title: "line\r\nbreak" }]);
  const crExport = ok(exportCsv(crPlan, zones));
  assert.deepEqual(crExport.warnings.map(item => item.code), ["Protected", "LineBreakNormalized"]);
  assert.deepEqual(ok(previewCsv(crPlan, { tasks: crExport.tasks }, zones)).tasks.change, [{ id: "a", fields: { title: ["line\r\nbreak", "line\nbreak"] } }]);

  const tableLinks = "id,from,to,type,lag\ndesign-build,design,build,SS,+1d\n,procure,build,FF,'-2h\nbuild-ship,build,ship,,\n";
  const linkPreview = problems({ links: tableLinks });
  assert.deepEqual([linkPreview.links.add, linkPreview.links.change, linkPreview.links.absent, linkPreview.tasks.absent],
    [["procure-build"], [{ id: "design-build", fields: { type: ["FS", "SS"], lag: [0, 480] } }], ["procure-ship"], []]);
  assert.deepEqual(codes(linkPreview), ["AbsentRows"]);
  const linkRemove = problems({ links: tableLinks }, { removeMissing: true });
  assert.deepEqual(linkRemove.links.remove, ["procure-ship"]);
  const viaTable = ok(importCsv(blankPlan("release", office), { tasks: exported.tasks.replace(/,predecessors,/, ",notes,"), links: exported.links }, zones));
  assert.equal(digest(viaTable.state), digest({ ...source, baselines: [] }));
  count("links table");

  const parallel = freeze(build(wide, [{ op: "addTask", id: "a", duration: 480 }, { op: "addTask", id: "b", duration: 480 },
    { op: "addLink", id: "z1", from: "a", to: "b", type: "SS", lag: 60 }, { op: "addLink", id: "k9", from: "a", to: "b", type: "FF", lag: -30 }]));
  const parallelExport = ok(exportCsv(parallel, zones)).tasks;
  assert.ok(parallelExport.includes('"a FF-30m, a SS+1h"'));
  assert.deepEqual(ok(previewCsv(parallel, { tasks: parallelExport }, zones)).edit.edits, []);
  count("parallel links");

  const applied = ok(importCsv(source, { tasks: edited.replace("design,design,Design,task,engineering,3d", "design,design,Design,task,engineering,8d") }, zones));
  const preview = ok(previewCsv(source, { tasks: edited.replace("design,design,Design,task,engineering,3d", "design,design,Design,task,engineering,8d") }, zones));
  assert.deepEqual(applied.changes.finish, preview.finish);
  const stale = applyEdits(applied.state, [preview.edit], zones);
  assert.equal(stale.code, "Conflict");
  const service = JSON.parse(handle({ command: "importCsv", state: source, tasks: withoutShip, removeMissing: true }));
  assert.equal(digest(service.value.state), digest(removed.state));
  assert.deepEqual(JSON.parse(handle({ command: "previewCsv", state: source, tasks: 3 })).code, "InvalidRequest");
  assert.deepEqual(JSON.parse(handle({ command: "exportCsv", state: source })).value.tasks, DEMO_TASKS);
  count("atomic apply, stale preview Conflict, service");
}

const ID_POOL = ["007", "00", "1e5", "TRUE", "false", "-x", "mar-1", "12-3", "a_b", "Z9", "0", "x", "design", "build", "qa", "ship",
  "ops-1", "N", "id_with_digits_123", "12345678901234567890", "1-2", "Sep2", "3", "_", "--"];
const TITLES = ["Design", "Comma, quote \" and newline\nhere", "=HYPERLINK(\"http://x\")", "+1", "-2 days", "@mention", "'apostrophe",
  "''double", "Café 🚧 日本語", " leading space", "trailing space ", "tab\tinside", "1,000", "TRUE", "2026-01-05", "50%", "$5",
  "Mar 3 kickoff", "Design", "007", "3d", "a,b;c", "\"quoted\"", "=", "-", "1/2", "'=x"];
const DURATIONS = [0, 0, 15, 45, 90, 240, 450, 480, 720, 960, 1440];
const LAGS = [-240, -60, -15, 0, 0, 0, 30, 90, 480];
const TYPES = ["FS", "FS", "SS", "FF", "SF"];
const CALENDARS = [wide, spring, utc450];

function generatePlan(rng, number) {
  const calendar = CALENDARS[number % CALENDARS.length];
  const ids = rng.shuffle([...ID_POOL]).slice(0, rng.int(4, 14));
  const groups = ids.slice(0, rng.int(0, Math.min(3, ids.length - 3)));
  const edits = [];
  const placed = [];
  for (const id of groups) {
    const parent = placed.length && rng.next() < 0.4 ? rng.pick(placed) : null;
    edits.push({ op: "addTask", id, kind: "group", ...(parent ? { parent } : {}), ...(rng.next() < 0.7 ? { title: rng.pick(TITLES) } : {}) });
    placed.push(id);
  }
  const leaves = ids.slice(groups.length);
  const keys = ["k1", "alpha", "k_2", "z"].filter(key => !ids.includes(key));
  for (const id of leaves) {
    const edit = { op: "addTask", id, duration: rng.pick(DURATIONS) };
    if (placed.length && rng.next() < 0.5) edit.parent = rng.pick(placed);
    if (rng.next() < 0.75) edit.title = rng.pick(TITLES);
    if (rng.next() < 0.3) edit.floor = rng.pick([0, 60, 480, 960, 1440]);
    if (keys.length && rng.next() < 0.25) edit.key = keys.shift();
    if (rng.next() < 0.2) edit.index = 0;
    edits.push(edit);
  }
  let serial = 0;
  leaves.forEach((to, i) => {
    for (const from of leaves.slice(0, i)) {
      if (rng.next() >= 0.3) continue;
      const custom = rng.next() < 0.3 ? { id: "dep-" + serial++ } : {};
      edits.push({ op: "addLink", ...custom, from, to, type: rng.pick(TYPES), lag: rng.pick(LAGS) });
      if (rng.next() < 0.1) edits.push({ op: "addLink", from, to, type: rng.pick(TYPES), lag: rng.pick(LAGS) });
    }
  });
  return applyEdits(blankPlan("p" + number, calendar), edits, zones);
}

function authored(doc) {
  return doc.tasks.map(({ external, ...task }) => task);
}

function linkShape(links) {
  return links.map(({ from, to, type, lag }) => [from, to, type, lag].join("|")).sort();
}

async function roundTrips(spreadsheet) {
  let plans = 0;
  for (const seed of SEEDS) {
    const rng = random(seed);
    for (let number = 0; number < PLANS; number++) {
      const label = seed + "/" + number;
      const generated = generatePlan(rng, number);
      if (!generated.ok) {
        count("generated rejected " + generated.code);
        continue;
      }
      const source = freeze(generated.value.state);
      const exported = ok(exportCsv(source, zones, { bom: number % 4 === 0 }), label);
      const [errors, decoded, variants, linkVariants, dropped] = await ask([
        ["export", { tasks: exported.tasks, links: exported.links, bom: number % 4 === 0 }],
        ["decode", { tasks: exported.tasks, links: null, mpd: source.calendar.minutesPerDay }],
        ["damage", { text: exported.tasks, seed: seed + number }],
        ["damage", { text: exported.links, seed: seed - number }],
        ["damage", { text: exported.tasks.replace(/^\ufeff/, "").replace(/,predecessors,/, ",unused_notes,"), seed: number }],
      ]);
      assert.deepEqual(errors, [], label);
      assert.deepEqual(decoded.tasks, authored(source), label + " python decode tasks");
      assert.deepEqual(linkShape(decoded.links), linkShape(source.links), label + " python decode links");
      count("python decode");
      for (const [name, text] of variants) {
        const preview = ok(previewCsv(source, { tasks: text }, zones), label + " " + name);
        const expected = name === "semicolon" ? [{ severity: "warn", code: "Delimiter", message: preview.problems[0]?.message, table: "tasks", delimiter: ";" }] : [];
        assert.deepEqual([preview.blocked, preview.edit?.edits, preview.problems], [false, [], expected], label + " " + name);
        const fresh = ok(importCsv(blankPlan(source.id, source.calendar), { tasks: text }, zones), label + " fresh " + name);
        assert.deepEqual(authored(fresh.state), authored(source), label + " fresh " + name);
        assert.deepEqual(linkShape(fresh.state.links), linkShape(source.links), label + " fresh links " + name);
        count("damage " + name);
      }
      for (const [index, [name, text]] of linkVariants.entries()) {
        const tasks = dropped[index][1];
        const fresh = ok(importCsv(blankPlan(source.id, source.calendar), { tasks, links: text }, zones), label + " tables " + name);
        assert.equal(digest(fresh.state), digest({ ...source, baselines: [] }), label + " tables " + name);
        const same = ok(previewCsv(source, { tasks, links: text }, zones));
        assert.deepEqual([same.edit.edits, same.problems.filter(item => !["IgnoredColumn", "Delimiter"].includes(item.code))], [[], []], label + " tables same " + name);
        count("tables " + name);
      }
      const [schedule] = await ask([["schedule", normalize(source)]]);
      assert.deepEqual(project(source, zones).rows, schedule.rows, label + " reference");

      const [change] = await ask([["edit", { tasks: exported.tasks, seed: seed * 31 + number, mpd: source.calendar.minutesPerDay, links: source.links }]]);
      const result = importCsv(source, { tasks: change.text }, zones, { removeMissing: change.removed !== null });
      if (!result.ok) {
        assert.ok(["ImportBlocked"].includes(result.code), label + JSON.stringify(result));
        const reasons = result.details.problems.map(item => item.code);
        assert.ok(reasons.every(code => ["Cycle", "WindowExceeded"].includes(code)), label + " " + JSON.stringify(reasons) + change.notes);
        count("edit rejected " + reasons[0]);
        continue;
      }
      const { state, changes } = result.value;
      const normal = normalize(state);
      assert.deepEqual({ tasks: [...normal.tasks].sort((a, b) => (a.id < b.id ? -1 : 1)), links: normal.links }, change.expected,
        label + " edited " + change.notes.join("; "));
      const [expected] = await ask([["schedule", normal]]);
      const mine = project(state, zones);
      assert.deepEqual({ finish: mine.finish, criticalTasks: mine.criticalTasks, criticalLinks: mine.criticalLinks, rows: mine.rows }, expected,
        label + " edited reference");
      const undone = ok(applyEdits(state, changes.previous, zones));
      assert.equal(digest(undone.state), digest(source), label + " undo");
      const reexport = ok(exportCsv(state, zones));
      assert.deepEqual(ok(previewCsv(state, { tasks: reexport.tasks }, zones)).edit.edits, [], label + " re-export");
      if (spreadsheet) spreadsheet.push({ label, doc: state, files: reexport });
      count("edited re-import");
      plans++;
    }
  }
  return plans;
}

function libreOffice(cases) {
  const binary = process.env.SOFFICE ?? spawnSync("sh", ["-c", "command -v soffice || command -v libreoffice"], { encoding: "utf8" }).stdout.trim();
  if (!binary) return "skipped (no soffice; set SOFFICE)";
  const dir = mkdtempSync(join(tmpdir(), "plan-csv-"));
  try {
    mkdirSync(join(dir, "in"));
    cases.forEach(({ files }, index) => {
      writeFileSync(join(dir, "in", "t" + index + ".csv"), files.tasks);
      writeFileSync(join(dir, "in", "l" + index + ".csv"), files.links);
    });
    const names = cases.flatMap((_, index) => ["t" + index + ".csv", "l" + index + ".csv"]).map(name => join(dir, "in", name));
    for (const [out, separator] of [["out", 44], ["semicolon", 59]]) {
      const run = spawnSync(binary, ["-env:UserInstallation=file://" + join(dir, "profile"), "--headless", "--norestore",
        "--infilter=CSV:44,34,76,1,,1033,false,true", "--convert-to", "csv:Text - txt - csv (StarCalc):" + separator + ",34,76,1",
        "--outdir", join(dir, out), ...names], { encoding: "utf8", timeout: 600_000 });
      assert.equal(run.status, 0, run.stderr);
    }
    const version = spawnSync(binary, ["--version"], { encoding: "utf8" }).stdout.trim();
    let changedBytes = 0;
    cases.forEach(({ label, doc, files }, index) => {
      const tasks = readFileSync(join(dir, "out", "t" + index + ".csv"), "utf8");
      const links = readFileSync(join(dir, "out", "l" + index + ".csv"), "utf8");
      if (tasks !== files.tasks) changedBytes++;
      const same = ok(previewCsv(doc, { tasks }, zones), label + " soffice");
      assert.deepEqual([same.edit?.edits, same.problems], [[], []], label + " soffice tasks");
      const tables = ok(previewCsv(doc, { tasks: tasks.replace(/,"?predecessors"?,/, ",notes,"), links }, zones), label + " soffice tables");
      assert.deepEqual(tables.edit?.edits, [], label + " soffice tables " + JSON.stringify(tables.problems).slice(0, 1500) + links.slice(0, 600));
      const fresh = ok(importCsv(blankPlan(doc.id, doc.calendar), { tasks }, zones));
      assert.deepEqual(authored(fresh.state), authored(doc), label + " soffice fresh");
      const semicolon = ok(previewCsv(doc, { tasks: readFileSync(join(dir, "semicolon", "t" + index + ".csv"), "utf8") }, zones));
      assert.deepEqual([semicolon.edit?.edits, semicolon.problems.map(item => item.code)], [[], ["Delimiter"]], label + " soffice semicolon");
    });
    count("libreoffice round trips", cases.length);
    return version + ": " + cases.length + " plans opened and saved as comma and semicolon CSV (" + changedBytes + " byte-changed comma task files), all re-import to zero edits";
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function measure() {
  const edits = [];
  for (let i = 0; i < 1000; i++) {
    edits.push({ op: "addTask", id: "t" + i, duration: 30 + (i % 7) * 15, title: "Task " + i + ", item" });
    if (i) edits.push({ op: "addLink", from: "t" + Math.floor(i * 0.7), to: "t" + i, type: i % 3 ? "FS" : "SS", lag: (i % 5) - 2 });
    if (i > 2) edits.push({ op: "addLink", from: "t" + (i - 3), to: "t" + i });
  }
  const doc = build({ ...office, until: "2027-12-31" }, edits);
  const time = step => {
    const started = performance.now();
    const value = step();
    return [value, Math.round(performance.now() - started)];
  };
  const [exported, exportMs] = time(() => ok(exportCsv(doc, zones)));
  const [preview, previewMs] = time(() => ok(previewCsv(doc, { tasks: exported.tasks }, zones)));
  const changed = exported.tasks.split("\r\n").map(line => line.startsWith("t500,") ? line.replace(/,task,,[^,]*,/, ",task,,9h,") : line).join("\r\n");
  const [imported, importMs] = time(() => ok(importCsv(doc, { tasks: changed }, zones)));
  assert.deepEqual(preview.edit.edits, []);
  assert.deepEqual(imported.state.tasks.find(task => task.id === "t500").duration, 540);
  return { tasks: 1000, links: doc.links.length, characters: exported.tasks.length, exportMs, previewMs, importMs };
}

async function main() {
  const started = Date.now();
  await handwritten();
  const cases = [];
  const plans = await roundTrips(cases);
  cases.unshift({ label: "demo", doc: demoPlan(), files: ok(exportCsv(demoPlan(), zones)) });
  const office = libreOffice(cases);
  python.stdin.end();
  const timing = measure();
  console.log("Coverage", Object.fromEntries([...tally].sort()));
  console.log("LibreOffice:", office);
  console.log("Informational 1,000-task timing (ms):", timing);
  for (const key of ["damage bom+lf", "damage quote-all", "damage reordered", "damage trailing-blank", "damage unix2dos", "damage combined",
    "block Cycle", "block ChangedId", "warn ComputedIgnored", "edited re-import", "python decode"]) assert.ok(tally.get(key), "missing coverage: " + key);
  console.log("Stage 3 PASS: " + plans + " seeded plans with edited re-imports, " + asked + " reference queries, " + (Date.now() - started) + " ms");
}

await main();
