import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { compareBaseline, compareScenario, describe, fork, scenarioPatch, trace, verifyIntegrity } from "../src/analysis.ts";
import { canonical } from "../src/canonical.ts";
import { applyEdits } from "../src/changes.ts";
import { transition } from "../src/edits.ts";
import { blankPlan, digest, normalize, project } from "../src/model.ts";
import { modernZones } from "../src/zones.ts";
import { demo, office } from "./demo.mjs";

const SEEDS = [4211, 27077, 60493, 81919, 120011];
const BATCHES = 40;
const zones = modernZones();
const python = spawn("python3", ["-IB", "checks/reference.py"], { stdio: ["pipe", "pipe", "inherit"] });
const answers = createInterface({ input: python.stdout })[Symbol.asyncIterator]();
let asked = 0;

async function ask(queries) {
  if (!queries.length) return [];
  asked += queries.length;
  python.stdin.write(JSON.stringify(queries) + "\n");
  const { value, done } = await answers.next();
  assert.ok(!done, "reference process ended");
  return JSON.parse(value);
}

const tally = new Map();
function count(label, amount = 1) {
  tally.set(label, (tally.get(label) ?? 0) + amount);
}

function freeze(value) {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    for (const item of Object.values(value)) freeze(item);
    Object.freeze(value);
  }
  return value;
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
  return { next, int, pick };
}

const compareText = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const json = value => JSON.parse(JSON.stringify(value));

class Shadow {
  constructor(calendar) {
    this.calendar = json(calendar);
    this.tasks = new Map();
    this.children = new Map([[null, []]]);
    this.links = new Map();
    this.baselines = [];
  }

  clone() {
    const copy = new Shadow(this.calendar);
    for (const [id, task] of this.tasks) copy.tasks.set(id, { ...task });
    for (const [parent, list] of this.children) copy.children.set(parent, [...list]);
    for (const [id, link] of this.links) copy.links.set(id, { ...link });
    copy.baselines = [...this.baselines];
    return copy;
  }

  used(id) {
    return this.tasks.has(id) || [...this.tasks.values()].some(task => task.key === id);
  }

  leaves() {
    return [...this.tasks.values()].filter(task => task.kind === "leaf");
  }

  groups() {
    return [...this.tasks.values()].filter(task => task.kind === "group");
  }

  subtree(id) {
    return [id, ...(this.children.get(id) ?? []).flatMap(child => this.subtree(child))];
  }

  add({ id, kind = "leaf", parent = null, index, ...fields }) {
    if (id === undefined) {
      let n = 1;
      while (this.used(`t${n}`)) n++;
      id = `t${n}`;
    }
    this.tasks.set(id, { id, kind, parent, ...fields });
    const siblings = this.children.get(parent);
    siblings.splice(index ?? siblings.length, 0, id);
    if (kind === "group") this.children.set(id, []);
    return id;
  }

  update(id, set) {
    const task = this.tasks.get(id);
    for (const [field, value] of Object.entries(set)) {
      if (value === null) delete task[field];
      else task[field] = value;
    }
  }

  move(id, parent, index) {
    const task = this.tasks.get(id);
    const old = this.children.get(task.parent);
    old.splice(old.indexOf(id), 1);
    const siblings = this.children.get(parent);
    siblings.splice(index ?? siblings.length, 0, id);
    task.parent = parent;
  }

  remove(id) {
    const gone = new Set(this.subtree(id));
    for (const link of [...this.links.values()]) {
      if (gone.has(link.from) || gone.has(link.to)) this.links.delete(link.id);
    }
    const siblings = this.children.get(this.tasks.get(id).parent);
    siblings.splice(siblings.indexOf(id), 1);
    for (const item of gone) {
      this.tasks.delete(item);
      this.children.delete(item);
    }
  }

  link({ id, from, to, type = "FS", lag = 0 }) {
    if (id === undefined) {
      id = `${from}-${to}`;
      for (let n = 2; this.links.has(id); n++) id = `${from}-${to}-${n}`;
    }
    this.links.set(id, { id, from, to, type, lag });
    return id;
  }

  normalized() {
    return {
      version: 1, calendar: this.calendar,
      tasks: this.leaves().map(({ id, duration, floor }) => (floor === undefined ? { id, duration } : { id, duration, floor })),
      links: [...this.links.values()],
    };
  }

  rollup(rows) {
    const byId = new Map(rows.map(row => [row[0], row]));
    const instant = text => Date.parse(text.slice(0, 16) + ":00" + text.slice(16));
    const groups = [];
    for (const group of this.groups().sort((a, b) => compareText(a.id, b.id))) {
      const leaves = this.subtree(group.id).map(id => byId.get(id)).filter(Boolean);
      if (!leaves.length) continue;
      const best = (index, time, latest) => {
        const value = latest ? Math.max(...leaves.map(row => row[index])) : Math.min(...leaves.map(row => row[index]));
        const times = leaves.filter(row => row[index] === value).map(row => row[8][time]);
        times.sort((a, b) => instant(a) - instant(b));
        return [value, latest ? times.at(-1) : times[0]];
      };
      const [es, est] = best(1, 0, false);
      const [ef, eft] = best(2, 1, true);
      const [ls, lst] = best(3, 2, false);
      const [lf, lft] = best(4, 3, true);
      groups.push([group.id, es, ef, ls, lf, null, null, [], [est, eft, lst, lft]]);
    }
    return groups;
  }

  entities() {
    const map = new Map();
    for (const task of this.tasks.values()) map.set(`task ${task.id}`, json(task));
    for (const [parent, list] of this.children) map.set(`outline ${parent ?? ""}`, [...list]);
    for (const link of this.links.values()) map.set(`link ${link.id}`, { ...link });
    const { overrides, ...calendar } = this.calendar;
    map.set("calendar calendar", calendar);
    for (const [date, day] of Object.entries(overrides)) map.set(`override ${date}`, day);
    for (const name of this.baselines) map.set(`baseline ${name}`, "*");
    return map;
  }
}

function calendarFor(rng, number) {
  const year = rng.int(2025, 2031);
  const season = number % 5;
  const anchor = new Date(Date.UTC(year, [2, 10, 0, 5, 8][season], season === 0 ? 8 : 1));
  const sunday = new Date(anchor.getTime() + ((7 - anchor.getUTCDay()) % 7) * 86_400_000);
  const day = offset => new Date(sunday.getTime() + offset * 86_400_000).toISOString().slice(0, 10);
  const shifts = rng.pick([[[480, 720], [780, 1020]], [[540, 1020]], [[420, 660], [690, 930]]]);
  return {
    zone: season < 3 ? "America/Chicago" : "UTC",
    start: `${day(-2)}T${rng.pick(["07:00", "09:00", "12:15", "16:30"])}`,
    until: day(26),
    minutesPerDay: 480,
    week: [shifts, shifts, shifts, shifts, shifts, [], []],
    overrides: { [day(1)]: [], [day(2)]: [[570, 690], [750, 900]] },
  };
}

const TITLES = ["Design", "Build", "Review", "Procurement", "Café fit-out", "設計レビュー", "Ship 🚢", "Test", "Docs"];
const DURATIONS = [0, 0, 30, 60, 120, 240, 480, 720, 960];
const LAGS = [-120, -30, 0, 0, 0, 45, 240];
const TYPES = ["FS", "FS", "SS", "FF", "SF"];

function ref(rng, shadow, id) {
  const task = shadow.tasks.get(id);
  const sameTitle = [...shadow.tasks.values()].filter(item => item.title === task.title).length === 1
    && !shadow.used(task.title ?? "");
  const choice = rng.int(0, 3);
  if (choice === 1 && task.key) return task.key;
  if (choice === 2 && task.title !== undefined && sameTitle) return task.title;
  if (choice === 3) return { id };
  return id;
}

let invalid = 0;

function generate(rng, shadow, serial) {
  const next = shadow.clone();
  const leaves = next.leaves().map(task => task.id).sort();
  const groups = next.groups().map(task => task.id).sort();
  const all = [...next.tasks.keys()].sort();
  const links = [...next.links.keys()].sort();
  const edits = [];
  let expect = null;
  const kind = rng.pick(["duration", "duration", "floor", "floor", "addTask", "addTask", "addGroup", "move", "move", "remove", "remove",
    "addLink", "addLink", "addLink", "updateLink", "removeLink", "holiday", "until", "rename", "baseline", "batch", "invalid", "overrun"]);
  const one = type => {
    if (type === "duration" && leaves.length) {
      const id = rng.pick(leaves);
      const duration = rng.pick(DURATIONS);
      edits.push({ op: "updateTask", task: ref(rng, next, id), set: { duration } });
      next.update(id, { duration });
    } else if (type === "overrun" && leaves.length) {
      const id = rng.pick(leaves);
      edits.push({ op: "updateTask", task: ref(rng, next, id), set: { duration: 480 * 30 } });
      next.update(id, { duration: 480 * 30 });
    } else if (type === "floor" && leaves.length) {
      const id = rng.pick(leaves);
      const floor = rng.next() < 0.3 ? null : rng.pick([0, 120, 480, 1440, 2400]);
      edits.push({ op: "updateTask", task: ref(rng, next, id), set: { floor } });
      next.update(id, { floor });
    } else if (type === "addTask" || type === "addGroup" || !leaves.length) {
      const parent = groups.length && rng.next() < 0.6 ? rng.pick(groups) : null;
      const siblings = next.children.get(parent).length;
      const edit = { op: "addTask" };
      if (rng.next() < 0.5) edit.id = `n${serial}x${edits.length}`;
      if (type === "addGroup" && leaves.length) edit.kind = "group";
      else edit.duration = rng.pick(DURATIONS);
      if (parent !== null) edit.parent = ref(rng, next, parent);
      if (rng.next() < 0.5) edit.index = rng.int(0, siblings);
      if (rng.next() < 0.4) edit.title = rng.pick(TITLES);
      if (rng.next() < 0.2 && !next.used(`k${serial}`)) edit.key = `k${serial}`;
      edits.push(edit);
      const { op, ...fields } = edit;
      next.add({ ...fields, parent });
    } else if (type === "move" && all.length > 1) {
      const id = rng.pick(all);
      const below = new Set(next.subtree(id));
      const parent = rng.pick([null, ...groups.filter(group => !below.has(group))]);
      const siblings = next.children.get(parent).filter(item => item !== id).length;
      const index = rng.next() < 0.7 ? rng.int(0, siblings) : undefined;
      edits.push({ op: "moveTask", task: ref(rng, next, id), parent: parent === null ? null : ref(rng, next, parent),
        ...(index === undefined ? {} : { index }) });
      next.move(id, parent, index);
    } else if (type === "remove" && all.length > 3) {
      const id = rng.pick(all);
      edits.push({ op: "removeTask", task: ref(rng, next, id) });
      next.remove(id);
    } else if (type === "addLink" && leaves.length > 1) {
      const from = rng.pick(leaves);
      const to = rng.pick(leaves.filter(id => id !== from));
      const edit = { op: "addLink", from: ref(rng, next, from), to: ref(rng, next, to) };
      if (rng.next() < 0.3) edit.id = `l${serial}`;
      if (rng.next() < 0.7) edit.type = rng.pick(TYPES);
      if (rng.next() < 0.7) edit.lag = rng.pick(LAGS);
      edits.push(edit);
      next.link({ ...edit, from, to });
    } else if (type === "updateLink" && links.length) {
      const id = rng.pick(links);
      const set = rng.next() < 0.5 ? { type: rng.pick(TYPES) } : { lag: rng.pick(LAGS) };
      edits.push({ op: "updateLink", link: id, set });
      Object.assign(next.links.get(id), set);
    } else if (type === "removeLink" && links.length) {
      const id = rng.pick(links);
      const link = next.links.get(id);
      const parallel = [...next.links.values()].filter(item => item.from === link.from && item.to === link.to).length;
      edits.push({ op: "removeLink", link: parallel === 1 && rng.next() < 0.5 ? { from: link.from, to: link.to } : id });
      next.links.delete(id);
    } else if (type === "holiday") {
      const first = Date.parse(next.calendar.start.slice(0, 10) + "T00:00:00Z");
      const date = new Date(first + rng.int(0, 12) * 86_400_000).toISOString().slice(0, 10);
      const day = date in next.calendar.overrides && rng.next() < 0.5 ? null : rng.pick([[], [[600, 900]]]);
      edits.push({ op: "setOverride", date, day });
      if (day === null) delete next.calendar.overrides[date];
      else next.calendar.overrides[date] = day;
    } else if (type === "until") {
      const until = new Date(Date.parse(next.calendar.until + "T00:00:00Z") + rng.int(-20, 3) * 86_400_000)
        .toISOString().slice(0, 10);
      edits.push({ op: "updateCalendar", set: { until } });
      next.calendar.until = until;
    } else if (type === "rename" && all.length) {
      const id = rng.pick(all);
      const set = rng.next() < 0.5 ? { title: rng.next() < 0.2 ? null : rng.pick(TITLES) }
        : { key: rng.next() < 0.3 ? null : `r${serial}` };
      edits.push({ op: "updateTask", task: ref(rng, next, id), set });
      next.update(id, set);
    } else if (type === "baseline") {
      const name = `b${serial}`;
      edits.push({ op: "captureBaseline", name });
      next.baselines.push(name);
    } else {
      one("duration");
    }
  };
  if (kind === "batch") {
    for (let i = rng.int(2, 4); i > 0; i--) one(rng.pick(["duration", "floor", "addTask", "addLink", "move", "rename", "holiday"]));
  } else if (kind === "invalid") {
    const variant = invalid++ % 5;
    one("duration");
    if (variant === 0) {
      edits.push({ op: "removeTask", task: "no-such-task" });
      expect = { code: "MissingTask", details: { edit: edits.length - 1, task: "no-such-task" } };
    } else if (variant === 1 && groups.length && leaves.length) {
      edits.push({ op: "addLink", from: leaves[0], to: groups[0] });
      expect = { code: "GroupLink", details: { edit: edits.length - 1, task: groups[0] } };
    } else if (variant === 2 && groups.length) {
      const group = groups[0];
      edits.push({ op: "moveTask", task: group, parent: group });
      expect = { code: "InvalidOutline", details: { edit: edits.length - 1, task: group, parent: group, reason: "cycle" } };
    } else if (variant === 3 && all.length > 1) {
      edits.push({ op: "updateTask", task: all[0], set: { key: all[1] } });
      expect = { code: "DuplicateKey", details: { edit: edits.length - 1, key: all[1] } };
    } else {
      edits.push({ op: "addTask", id: "dup-a", duration: 5, title: "Twin" }, { op: "addTask", id: "dup-b", duration: 5, title: "Twin" },
        { op: "updateTask", task: "Twin", set: { duration: 10 } });
      expect = { code: "Ambiguous" };
    }
  } else {
    one(kind);
  }
  return { edits, next, expect, kind };
}

function indexRows(result) {
  return new Map([...result.rows, ...result.groups].map(row => [row[0], row]));
}

async function step(doc, shadow, edits, next, expect, label) {
  freeze(doc);
  const beforeDigest = digest(doc);
  let reference = null;
  if (!expect) [reference] = await ask([["schedule", next.normalized()]]);
  const result = applyEdits(doc, edits, zones);
  assert.equal(digest(doc), beforeDigest, `${label}: input mutated`);
  if (expect || reference.error) {
    count("rejected");
    assert.equal(result.ok, false, `${label}: expected rejection`);
    if (expect) {
      assert.equal(result.code, expect.code, `${label}: ${JSON.stringify(result)}`);
      if (expect.details) assert.deepEqual(result.details, expect.details);
      if (expect.code === "Ambiguous") assert.deepEqual(result.details.choices.map(choice => choice.id), ["dup-a", "dup-b"]);
      count(`rejected ${expect.code}`);
    } else {
      const { error, ...details } = reference;
      assert.equal(result.code, error, `${label}: ${JSON.stringify(result)}`);
      assert.deepEqual(result.details, details, label);
      count(`rejected ${error}`);
    }
    return null;
  }
  assert.ok(result.ok, `${label}: ${JSON.stringify(result)}`);
  count("accepted");
  count("edits", edits.length);
  const { state, changes } = result.value;
  const before = project(doc, zones);
  const after = project(state, zones);
  const expected = { ...reference, groups: next.rollup(reference.rows) };
  assert.deepEqual(after, expected, `${label}: schedule differs from reference`);
  const byId = items => [...items].sort((a, b) => compareText(a.id, b.id));
  assert.deepEqual(byId(normalize(state).tasks), byId(next.normalized().tasks));
  assert.deepEqual(byId(normalize(state).links), byId(next.normalized().links));
  assert.deepEqual(normalize(state).calendar, next.calendar);
  const [pyBefore, pyAfter] = await ask([["digest", doc], ["digest", state]]);
  assert.deepEqual(changes.digest, { before: pyBefore, after: pyAfter });
  assert.equal(digest(state), pyAfter);

  const a = shadow.entities();
  const b = next.entities();
  const authored = [...new Set([...a.keys(), ...b.keys()])]
    .filter(key => canonical(a.get(key) ?? null) !== canonical(b.get(key) ?? null)).sort();
  assert.deepEqual(changes.authored.map(item => `${item.entity} ${item.id}`).sort(), authored, `${label}: authored diff`);
  for (const item of changes.authored) {
    if (item.entity === "baseline") continue;
    const key = `${item.entity} ${item.id}`;
    assert.deepEqual([item.before, item.after], [a.get(key) ?? null, b.get(key) ?? null], key);
  }
  const x = indexRows(before);
  const y = indexRows(after);
  const scheduleIds = [...new Set([...x.keys(), ...y.keys()])].sort(compareText)
    .filter(id => canonical(x.get(id) ?? null) !== canonical(y.get(id) ?? null));
  assert.deepEqual(changes.schedule, scheduleIds.map(id => ({ id, before: x.get(id) ?? null, after: y.get(id) ?? null })));
  const diff = (old, now) => ({ added: now.filter(id => !old.includes(id)), removed: old.filter(id => !now.includes(id)) });
  assert.deepEqual(changes.critical, { tasks: diff(before.criticalTasks, after.criticalTasks),
    links: diff(before.criticalLinks, after.criticalLinks) });
  assert.deepEqual(changes.finish, canonical(before.finish) === canonical(after.finish) ? null
    : { before: before.finish, after: after.finish });
  const total = changes.counts.authored + changes.counts.schedule + changes.counts.critical;
  assert.equal(changes.counts.authored, changes.authored.length);
  assert.equal(changes.counts.schedule, changes.schedule.length);
  if (total) {
    const cut = applyEdits(doc, edits, zones, { diffLimit: total - 1 });
    assert.equal(cut.value.changes.truncated, true);
    assert.ok(!("authored" in cut.value.changes) && !("schedule" in cut.value.changes) && !("critical" in cut.value.changes));
    assert.deepEqual(cut.value.changes.counts, changes.counts);
    assert.deepEqual(cut.value.changes.previous, changes.previous.length <= total - 1 ? changes.previous : null);
    assert.equal(digest(cut.value.state), pyAfter);
    const exact = applyEdits(doc, edits, zones, { diffLimit: total });
    assert.deepEqual(exact.value.changes, { ...changes, previous: changes.previous.length <= total ? changes.previous : null });
    count("truncation checks");
  }

  const undo = applyEdits(freeze(state), changes.previous, zones);
  assert.ok(undo.ok, `${label}: undo ${JSON.stringify(undo)}`);
  assert.equal(canonical(undo.value.state), canonical(doc), `${label}: undo state`);
  assert.deepEqual(project(undo.value.state, zones), before);
  count("undo checks");
  const integrity = verifyIntegrity(state, zones);
  assert.ok(integrity.ok, JSON.stringify(integrity.problems));
  return state;
}

async function checkBaselines(doc, captured, label) {
  for (const [name, frozen] of captured) {
    const now = doc.baselines.find(item => item.name === name);
    assert.equal(canonical(now), canonical(frozen), `${label}: baseline ${name} changed`);
    const report = compareBaseline(doc, name, zones);
    assert.ok(report.ok);
    const current = project(doc, zones);
    const rows = indexRows(current);
    const old = new Map(frozen.tasks.map(task => [task.id, task]));
    const ids = [...new Set([...old.keys(), ...rows.keys()])].sort();
    assert.deepEqual(report.value.tasks.map(task => task.id), ids);
    const queries = [];
    for (const task of report.value.tasks) {
      const base = old.get(task.id);
      const row = rows.get(task.id);
      assert.equal(task.status, !base ? "added" : !row ? "removed" : task.status);
      if (base) assert.deepEqual([task.start.before, task.finish.before], [base.start, base.finish]);
      if (row) assert.deepEqual([task.start.after, task.finish.after], [[row[1], row[8][0]], [row[2], row[8][1]]]);
      for (const pair of [task.start, task.finish]) {
        if (pair.before && pair.after) queries.push([pair, ["work", [frozen.calendar, pair.before[1]]], ["work", [frozen.calendar, pair.after[1]]]]);
      }
      count(`baseline ${task.status}`);
    }
    queries.push([report.value.finish, ["work", [frozen.calendar, frozen.finish[1]]], ["work", [frozen.calendar, current.finish[1]]]]);
    const counts = await ask(queries.flatMap(([, p, q]) => [p, q]));
    queries.forEach(([pair], i) => {
      const [p, q] = [counts[2 * i], counts[2 * i + 1]];
      assert.equal(pair.variance, p === null || q === null ? null : q - p, `${label}: variance`);
      count(pair.variance === null ? "variance outside window" : pair.variance ? "variance nonzero" : "variance zero");
    });
  }
}

async function scenario(rng, doc, shadow, serial) {
  const sourceDigest = digest(freeze(doc));
  let copy = fork(doc);
  let mirror = shadow.clone();
  assert.equal(copy.origin.digest, sourceDigest);
  for (let i = 0; i < 4; i++) {
    const { edits, next, expect } = generate(rng, mirror, `s${serial}_${i}`);
    const state = await step(copy, mirror, edits, next, expect, `scenario ${serial}/${i}`);
    if (state) [copy, mirror] = [state, next];
  }
  assert.equal(digest(doc), sourceDigest, "scenario changed its source");
  const report = compareScenario(doc, copy, zones);
  assert.ok(report.ok);
  assert.equal(report.value.sourceChanged, false);
  const source = project(doc, zones);
  const what = project(copy, zones);
  assert.deepEqual(report.value.finish.before, source.finish);
  assert.deepEqual(report.value.finish.after, what.finish);
  const [p, q] = await ask([["work", [doc.calendar, source.finish[1]]], ["work", [doc.calendar, what.finish[1]]]]);
  assert.equal(report.value.finish.variance, p === null || q === null ? null : q - p);
  const floats = new Map(what.rows.map(row => [row[0], row[5]]));
  for (const task of report.value.tasks) {
    if (floats.has(task.id)) assert.equal(task.totalFloat.after, floats.get(task.id));
  }
  const patch = scenarioPatch(doc, copy, zones);
  assert.ok(patch.ok);
  const applied = applyEdits(doc, [patch.value], zones);
  assert.ok(applied.ok, JSON.stringify(applied));
  const { origin, ...plain } = copy;
  assert.equal(digest(applied.value.state), digest(plain), "apply-back differs from scenario");
  const undo = applyEdits(applied.value.state, applied.value.changes.previous, zones);
  assert.equal(digest(undo.value.state), sourceDigest);
  count("scenario apply-back");
  const moved = applyEdits(doc, [{ op: "setOverride", date: doc.calendar.start.slice(0, 10), day: [[0, 1440]] }], zones);
  if (moved.ok) {
    const stale = applyEdits(moved.value.state, [patch.value], zones);
    assert.equal(stale.code, "Conflict");
    assert.deepEqual(stale.details, { edit: 0, expected: sourceDigest, actual: digest(moved.value.state) });
    assert.equal(scenarioPatch(moved.value.state, copy, zones).code, "Conflict");
    count("scenario conflicts");
  }
}

async function sequence(seed, number) {
  const rng = random(seed);
  const calendar = calendarFor(rng, number);
  let doc = blankPlan(`plan-${seed}`, calendar);
  let shadow = new Shadow(calendar);
  const setup = [];
  const next = shadow.clone();
  for (let g = 0; g < rng.int(1, 3); g++) {
    const edit = { op: "addTask", id: `g${g}`, kind: "group", title: rng.pick(TITLES) };
    setup.push(edit);
    const { op, ...fields } = edit;
    next.add(fields);
  }
  const ids = [];
  for (let i = 0; i < rng.int(5, 10); i++) {
    const parent = rng.next() < 0.5 ? `g${rng.int(0, next.groups().length - 1)}` : null;
    const edit = { op: "addTask", id: `a${i}`, duration: i ? rng.pick(DURATIONS) : 960 };
    if (parent) edit.parent = parent;
    if (rng.next() < 0.3) edit.floor = rng.pick([0, 120, 480]);
    if (rng.next() < 0.5) edit.key = `key${i}`;
    setup.push(edit);
    const { op, ...fields } = edit;
    next.add({ ...fields, parent });
    for (const from of ids.filter(() => rng.next() < 0.25)) {
      const link = { op: "addLink", from, to: edit.id, type: rng.pick(TYPES), lag: rng.pick(LAGS) };
      setup.push(link);
      const { op: _, ...fields } = link;
      next.link(fields);
    }
    ids.push(edit.id);
  }
  const base = await step(doc, shadow, setup, next, null, `${seed} setup`);
  assert.ok(base, `${seed}: setup rejected`);
  [doc, shadow] = [base, next];
  const history = [[[], digest(doc)]];
  const captured = new Map();
  for (let serial = 0; serial < BATCHES; serial++) {
    const { edits, next: target, expect, kind } = generate(rng, shadow, serial);
    count(`kind ${kind}`);
    const state = await step(doc, shadow, edits, target, expect, `${seed}/${serial}`);
    if (state) {
      [doc, shadow] = [state, target];
      history.push([edits, digest(doc)]);
      for (const edit of edits) {
        if (edit.op === "captureBaseline") captured.set(edit.name, doc.baselines.find(item => item.name === edit.name));
      }
      await checkBaselines(doc, captured, `${seed}/${serial}`);
    }
    if (serial === BATCHES / 2) await scenario(rng, doc, shadow, serial);
  }

  let replay = blankPlan(`plan-${seed}`, calendar);
  const replaySetup = applyEdits(replay, setup, zones);
  replay = replaySetup.value.state;
  assert.equal(digest(replay), history[0][1]);
  for (const [edits, expected] of history.slice(1)) {
    const again = applyEdits(replay, edits, zones);
    assert.ok(again.ok);
    replay = again.value.state;
    assert.equal(digest(replay), expected, `${seed}: replay digest`);
  }
  assert.equal(canonical(replay), canonical(doc));
  const forward = applyEdits(base, transition(base, doc, zones), zones);
  assert.equal(digest(forward.value.state), digest(doc), `${seed}: transition base→final`);
  const backward = applyEdits(doc, transition(doc, base, zones), zones);
  assert.equal(digest(backward.value.state), digest(base), `${seed}: transition final→base`);
  count("replays");
  return history.length - 1;
}

async function demoCheck() {
  const result = demo(zones);
  assert.deepEqual(result.original.finish, [4320, "2026-01-15T17:00-06:00"]);
  assert.deepEqual(result.scenario.finish, [5760, "2026-01-20T17:00-06:00"]);
  assert.deepEqual(result.comparison.finish, { before: [4320, "2026-01-15T17:00-06:00"],
    after: [5760, "2026-01-20T17:00-06:00"], variance: 1440 });
  assert.deepEqual(result.comparison.procurementFloat, { before: 0, after: 1440, variance: 1440 });
  assert.equal(result.sourceDigestAfterScenario, result.sourceDigest);
  assert.deepEqual(result.patch.edits, [{ op: "updateTask", task: "design", set: { floor: 2400 } }]);
  assert.equal(result.applied.counts.previous, 1);
  assert.deepEqual(result.applied.finish, { before: [4320, "2026-01-15T17:00-06:00"], after: [5760, "2026-01-20T17:00-06:00"] });
  assert.deepEqual(result.applied.critical, {
    tasks: { added: ["build", "design"], removed: ["procure"] },
    links: { added: ["build-ship", "design-build"], removed: ["procure-ship"] },
  });
  assert.equal(result.undoDigest, result.sourceDigest);
  assert.deepEqual(result.baseline.finish, { before: [4320, "2026-01-15T17:00-06:00"],
    after: [5760, "2026-01-20T17:00-06:00"], variance: 1440 });
  assert.equal(result.conflict.code, "Conflict");
  assert.deepEqual(result.trace.chain, ["design", "build", "ship"]);
  assert.deepEqual(result.trace.drivers.map(driver => driver.link), ["build-ship"]);
  assert.ok(verifyIntegrity(result.originalDoc, zones).ok);
  const [fixture] = await ask([["schedule", normalize(result.originalDoc)]]);
  assert.deepEqual(fixture.finish, result.original.finish);
  for (const budget of [408, 600, 800, 4000]) {
    const summary = describe(result.originalDoc, budget, zones);
    assert.ok(summary.ok && new TextEncoder().encode(canonical(summary.value)).length <= budget);
    const shown = summary.value.outline.length;
    assert.equal(summary.value.omitted, 5 - shown);
    assert.equal(summary.value.truncated, shown < 5 ? true : undefined);
  }
  assert.deepEqual(describe(result.originalDoc, 407, zones).details, { minimum: 408 });
  const phase = applyEdits(blankPlan("phase", office), [
    { op: "addTask", id: "phase", kind: "group" },
    { op: "addTask", id: "kickoff", parent: "phase", duration: 0, floor: 480 },
    { op: "addTask", id: "work", parent: "phase", duration: 480, floor: 480 },
  ], zones);
  assert.deepEqual(project(phase.value.state, zones).groups, [["phase", 480, 960, 480, 960, null, null, [],
    ["2026-01-05T17:00-06:00", "2026-01-06T17:00-06:00", "2026-01-06T09:00-06:00", "2026-01-06T17:00-06:00"]]]);
  const ambiguous = trace(result.originalDoc, "Ship", zones);
  assert.ok(ambiguous.ok);
  console.log("Demo: Ship", result.original.finish[1], "->", result.scenario.finish[1],
    "variance", result.comparison.finish.variance, "Procurement float +", result.comparison.procurementFloat.variance,
    "; apply-back is", result.applied.counts.previous, "undo edit");
}

async function main() {
  const started = Date.now();
  await demoCheck();
  let accepted = 0;
  for (const [number, seed] of SEEDS.entries()) accepted += await sequence(seed, number);
  python.stdin.end();
  const summary = Object.fromEntries([...tally].sort());
  console.log("Coverage", summary);
  for (const key of ["rejected Cycle", "rejected MissingTask", "rejected GroupLink", "rejected InvalidOutline",
    "rejected DuplicateKey", "rejected Ambiguous", "rejected WindowExceeded", "rejected InvalidCalendar", "variance nonzero", "baseline changed", "baseline added",
    "scenario apply-back", "scenario conflicts", "truncation checks"]) assert.ok(tally.get(key), `missing coverage: ${key}`);
  console.log(`Stage 2 PASS: ${SEEDS.length} seeds, ${accepted} accepted batches, ${asked} reference queries, ${Date.now() - started} ms`);
}

await main();
