import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { schedule } from "../src/schedule.ts";
import { modernZones } from "../src/zones.ts";

const cases = JSON.parse(execFileSync("python3", ["-IB", "checks/oracle.py"], {
  stdio: ["ignore", "pipe", "inherit"], encoding: "utf8", maxBuffer: 8 * 1024 * 1024,
}));
const zones = modernZones();

function freeze(value) {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    for (const item of Object.values(value)) freeze(item);
    Object.freeze(value);
  }
  return value;
}

function compare(plan, expected) {
  const tasks = plan.tasks.toReversed();
  const links = plan.links.toReversed();
  let original;
  for (const input of [plan, { ...plan, tasks }, { ...plan, links }, { ...plan, tasks, links }]) {
    const snapshot = structuredClone(input);
    const result = schedule(freeze(input), zones);
    assert.deepStrictEqual(input, snapshot);
    assert.deepStrictEqual(result, expected);
    if (input === plan) original = result;
  }
  return original;
}

const coverage = new Map();
function count(label) {
  coverage.set(label, (coverage.get(label) ?? 0) + 1);
}

function checkNetwork(plan, result) {
  assert.ok(!result.error, `expected a schedulable DAG, got ${JSON.stringify(result)}`);
  const byId = new Map(result.rows.map(row => [row[0], row]));
  assert.equal(byId.size, plan.tasks.length);
  assert.equal(result.finish[0], Math.max(...result.rows.map(row => row[2])));
  count(plan.calendar.zone);
  if (plan.calendar.week.some(day => day.length > 1)) count("split");
  if (Object.values(plan.calendar.overrides).some(day => !day.length)) count("holiday");
  if (Object.values(plan.calendar.overrides).some(day => day.length)) count("replacement");
  const offsets = new Set(result.rows.flatMap(row => row[8].map(stamp => stamp.slice(-6))));
  if (offsets.size > 1) count(plan.calendar.start.includes("-03-") ? "spring" : "fall");
  for (const task of plan.tasks) {
    count("tasks");
    if (!task.duration) count("milestones");
    if (task.floor !== undefined) count("floors");
    const [, es, ef, ls, lf, total, free, drivers, times] = byId.get(task.id);
    if (drivers.length > 1) count("ties");
    assert.ok(es >= (task.floor ?? 0) && lf <= result.finish[0]);
    assert.equal(ef - es, task.duration);
    assert.equal(lf - ls, task.duration);
    assert.equal(ls - es, total);
    assert.ok(total >= free && free >= 0);
    if (!task.duration) {
      assert.equal(times[0], times[1]);
      assert.equal(times[2], times[3]);
    }
  }
  for (const link of plan.links) {
    count("links");
    const kind = `${link.type}/${Math.sign(link.lag)}`;
    count(kind);
    const source = byId.get(link.from);
    const target = byId.get(link.to);
    for (const start of [1, 3]) {
      const p = source[start + Number(link.type[0] === "F")];
      const q = target[start + Number(link.type[1] === "F")];
      assert.ok(q >= p + link.lag);
      if (start === 1 && q === p + link.lag) count(`tight ${kind}`);
    }
  }
}

const counts = { handwritten: 0, seeded: 0, probe: 0 };
for (const [group, name, plan, expected] of cases) {
  try {
    const result = compare(plan, expected);
    counts[group]++;
    if (group === "seeded") checkNetwork(plan, result);
    if (name === "blank") {
      assert.deepStrictEqual(schedule(plan, new Map()), { error: "InvalidCalendar", field: "zone" });
    }
    if (name === "release" || name === "release-slip") {
      console.log(name, result.finish, result.criticalLinks, "Procurement TF",
        result.rows.find(row => row[0] === "procure")[5]);
    }
  } catch (error) {
    console.error(`Failed ${group} ${name}`);
    throw error;
  }
}

assert.deepStrictEqual(counts, { handwritten: 22, seeded: 250, probe: 11 });
for (const key of ["UTC", "America/Chicago", "split", "holiday", "replacement", "spring", "fall",
  "milestones", "floors", "ties"]) assert.ok(coverage.get(key), `missing seeded coverage: ${key}`);
console.log("Seeded coverage", Object.fromEntries([...coverage].filter(([key]) => !/\/-?\d$/.test(key))));
for (const type of ["FS", "SS", "FF", "SF"]) {
  const links = [-1, 0, 1].map(sign => {
    const key = `${type}/${sign}`;
    assert.ok(coverage.get(`tight ${key}`), `no active seeded link: ${key}`);
    return `${coverage.get(key)} (${coverage.get(`tight ${key}`)})`;
  });
  console.log(type, "lead / zero / lag (tight):", links.join(" / "));
}
console.log("Stage 1 PASS", counts, "full values, 4 input orders, frozen inputs and mutation checks");
