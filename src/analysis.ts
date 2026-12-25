import { indexCalendar } from "./calendar.ts";
import { canonical, copy, type Json } from "./canonical.ts";
import { EditError, transition, Work, type Edit, type Failure } from "./edits.ts";
import {
  digest, FORMAT, ID, project, snapshot, workBy,
  type BaselineTask, type PlanDoc, type PlanSchedule,
} from "./model.ts";
import type { Calendar, ZoneRules } from "./types.ts";

type Result<T> = { ok: true; value: T } | Failure;

function scheduled(doc: PlanDoc, zones: ZoneRules): PlanSchedule {
  const result = project(doc, zones);
  if ("error" in result) throw new EditError(result.error, { ...result });
  return result;
}

function guarded<T>(step: () => T): Result<T> {
  try {
    return { ok: true, value: step() };
  } catch (error) {
    if (error instanceof EditError) return error.failure();
    throw error;
  }
}

export interface Pair<T> {
  before: T | null;
  after: T | null;
  variance: number | null;
}

export interface TaskComparison {
  id: string;
  status: "added" | "removed" | "changed" | "unchanged";
  start: Pair<[number, string]>;
  finish: Pair<[number, string]>;
  duration: Pair<number>;
  totalFloat: Pair<number>;
}

export interface Comparison {
  calendar: "same" | "changed";
  finish: Pair<[number, string]>;
  criticalTasks: { before: string[]; after: string[] };
  tasks: TaskComparison[];
  counts: { added: number; removed: number; changed: number; unchanged: number };
}

interface Frozen {
  calendar: Calendar;
  finish: readonly [number, string];
  tasks: readonly BaselineTask[];
  criticalTasks?: string[];
}

function compareFrozen(frozen: Frozen, doc: PlanDoc, result: PlanSchedule, zones: ZoneRules): Comparison {
  const work = (time: string) => workBy(frozen.calendar, zones, time);
  const dates = (a: readonly [number, string] | undefined, b: readonly [number, string] | undefined) => {
    const x = a ? work(a[1]) : null;
    const y = b ? work(b[1]) : null;
    return { before: a ? [a[0], a[1]] as [number, string] : null, after: b ? [b[0], b[1]] as [number, string] : null,
      variance: x === null || y === null ? null : y - x };
  };
  const numbers = (a: number | undefined, b: number | undefined) => ({
    before: a ?? null, after: b ?? null, variance: a === undefined || b === undefined ? null : b - a,
  });
  const old = new Map(frozen.tasks.map(task => [task.id, task]));
  const next = new Map(snapshot(doc, result).map(task => [task.id, task]));
  const counts = { added: 0, removed: 0, changed: 0, unchanged: 0 };
  const tasks: TaskComparison[] = [];
  for (const id of [...new Set([...old.keys(), ...next.keys()])].sort()) {
    const a = old.get(id);
    const b = next.get(id);
    const status = !a ? "added" : !b ? "removed" : canonical(a) === canonical(b) ? "unchanged" : "changed";
    counts[status]++;
    tasks.push({ id, status, start: dates(a?.start, b?.start), finish: dates(a?.finish, b?.finish),
      duration: numbers(a?.duration, b?.duration), totalFloat: numbers(a?.totalFloat, b?.totalFloat) });
  }
  return {
    calendar: canonical(frozen.calendar) === canonical(doc.calendar) ? "same" : "changed",
    finish: dates(frozen.finish, result.finish),
    criticalTasks: { before: frozen.criticalTasks ?? [], after: result.criticalTasks },
    tasks, counts,
  };
}

export function compareBaseline(doc: PlanDoc, name: string, zones: ZoneRules): Result<Comparison & { baseline: string; digest: string }> {
  return guarded(() => {
    const baseline = doc.baselines.find(item => item.name === name);
    if (!baseline) throw new EditError("MissingBaseline", { name });
    const frozen = { ...baseline, criticalTasks: baseline.tasks.filter(task => task.totalFloat === 0).map(task => task.id) };
    return { baseline: name, digest: baseline.digest, ...compareFrozen(frozen, doc, scheduled(doc, zones), zones) };
  });
}

export function fork(source: PlanDoc): PlanDoc {
  return { ...copy(source), origin: { digest: digest(source) } };
}

export function compareScenario(source: PlanDoc, scenario: PlanDoc, zones: ZoneRules) {
  return guarded(() => {
    const base = scheduled(source, zones);
    const frozen = { calendar: source.calendar, finish: base.finish, tasks: snapshot(source, base),
      criticalTasks: base.criticalTasks };
    const sourceDigest = digest(source);
    return {
      source: sourceDigest, pinned: scenario.origin?.digest ?? null, sourceChanged: scenario.origin?.digest !== sourceDigest,
      criticalLinks: { before: base.criticalLinks, after: scheduled(scenario, zones).criticalLinks },
      ...compareFrozen(frozen, scenario, scheduled(scenario, zones), zones),
    };
  });
}

export function scenarioPatch(source: PlanDoc, scenario: PlanDoc, zones: ZoneRules): Result<Edit & { op: "applyPatch" }> {
  return guarded(() => {
    if (!scenario.origin) throw new EditError("InvalidEdit", { reason: "scenario" });
    const actual = digest(source);
    if (actual !== scenario.origin.digest) throw new EditError("Conflict", { expected: scenario.origin.digest, actual });
    return { op: "applyPatch" as const, base: actual, edits: transition(source, scenario, zones) };
  });
}

function bytes(value: unknown) {
  let size = 0;
  for (const char of canonical(value)) {
    const code = char.codePointAt(0)!;
    size += code < 0x80 ? 1 : code < 0x800 ? 2 : code < 0x10000 ? 3 : 4;
  }
  return size;
}

export function describe(doc: PlanDoc, budget: number, zones: ZoneRules): Result<Json> {
  return guarded(() => {
    if (!Number.isSafeInteger(budget) || budget < 0) throw new EditError("InvalidEdit", { reason: "budget" });
    const result = scheduled(doc, zones);
    const leaves = doc.tasks.filter(task => task.kind === "leaf");
    const rows = new Map([...result.rows, ...result.groups].map(row => [row[0], row]));
    const label = (id: string) => {
      const task = doc.tasks.find(item => item.id === id)!;
      return task.key ?? task.id;
    };
    const summary: Record<string, Json> = {
      plan: doc.id, digest: digest(doc),
      counts: { tasks: doc.tasks.length, leaves: leaves.length, groups: doc.tasks.length - leaves.length,
        milestones: leaves.filter(task => task.duration === 0).length, links: doc.links.length,
        baselines: doc.baselines.length },
      calendar: { zone: doc.calendar.zone, start: doc.calendar.start, until: doc.calendar.until,
        minutesPerDay: doc.calendar.minutesPerDay, overrides: Object.keys(doc.calendar.overrides).length },
      finish: [...result.finish],
      critical: result.criticalTasks.map(label),
      baselines: doc.baselines.map(item => item.name),
      outline: [],
    };
    if (doc.origin) summary["origin"] = doc.origin.digest;
    const outline = summary["outline"] as Json[];
    const final = () => {
      const omitted = doc.tasks.length - outline.length;
      const cut = omitted > 0 || (summary["critical"] as Json[]).length < result.criticalTasks.length
        || (summary["baselines"] as Json[]).length < doc.baselines.length;
      return cut ? { ...summary, omitted, truncated: true } : { ...summary, omitted };
    };
    const minimum = bytes({ ...final(), critical: [], baselines: [], truncated: true });
    if (budget < minimum) throw new EditError("BudgetTooSmall", { minimum });
    for (const field of ["baselines", "critical"]) if (bytes(final()) > budget) summary[field] = [];
    const depth = new Map<string | null, number>([[null, -1]]);
    for (const task of doc.tasks) {
      depth.set(task.id, depth.get(task.parent)! + 1);
      const row = rows.get(task.id);
      outline.push([task.id, task.key ?? null, task.title ?? null, depth.get(task.id)!,
        row ? row[8][0] : null, row ? row[8][1] : null, row && task.kind === "leaf" ? row[5] : null]);
      if (bytes(final()) > budget) {
        outline.pop();
        break;
      }
    }
    return final();
  });
}

export function trace(doc: PlanDoc, ref: unknown, zones: ZoneRules): Result<Json> {
  return guarded(() => {
    const work = new Work(doc, zones);
    const id = work.resolve(ref);
    const result = scheduled(doc, zones);
    const task = work.tasks.get(id)!;
    const label = work.choice(id);
    if (task.kind === "group") {
      const group = result.groups.find(row => row[0] === id);
      const leaves = work.subtree(id).filter(item => work.tasks.get(item)!.kind === "leaf");
      const children = result.rows.filter(row => leaves.includes(row[0]));
      return { task: label, kind: "group", start: group ? [group[1], group[8][0]] : null,
        finish: group ? [group[2], group[8][1]] : null,
        startFrom: children.filter(row => row[1] === group?.[1]).map(row => row[0]),
        finishFrom: children.filter(row => row[2] === group?.[2]).map(row => row[0]) };
    }
    const rows = new Map(result.rows.map(row => [row[0], row]));
    const links = new Map(doc.links.map(link => [link.id, link]));
    const { stamp } = indexCalendar(doc.calendar, zones);
    const explain = (row: typeof result.rows[number]) => row[7].map(driver => {
      if (driver === "project") return { kind: "project", minute: 0, time: stamp(0, true) };
      if (driver === "floor") return { kind: "floor", minute: row[1] };
      const link = links.get(driver.slice(5))!;
      const source = rows.get(link.from)!;
      const minute = link.type[0] === "S" ? source[1] : source[2];
      return { kind: "link", link: link.id, from: link.from, type: link.type, lag: link.lag,
        predecessor: [minute, link.type[0] === "S" ? source[8][0] : source[8][1]] };
    });
    const row = rows.get(id)!;
    const chain: string[] = [id];
    for (let current = row; ;) {
      const first = current[7].find(driver => driver.startsWith("link:"));
      if (!first) break;
      const from = links.get(first.slice(5))!.from;
      if (chain.includes(from)) break;
      chain.push(from);
      current = rows.get(from)!;
    }
    const close = stamp(row[1], false);
    return {
      task: label, kind: task.duration ? "task" : "milestone",
      start: [row[1], row[8][0]], finish: [row[2], row[8][1]],
      late: [[row[3], row[8][2]], [row[4], row[8][3]]],
      totalFloat: row[5], freeFloat: row[6], critical: row[5] === 0,
      drivers: explain(row), ties: row[7].length > 1,
      calendar: close === row[8][0] ? null : { previousClose: close, startsAt: row[8][0] },
      chain: chain.reverse(),
    };
  }) as Result<Json>;
}

function shaped(doc: unknown): boolean {
  const object = (value: unknown): value is Record<string, unknown> =>
    !!value && typeof value === "object" && !Array.isArray(value);
  if (!object(doc) || !object(doc["calendar"]) || !object(doc["calendar"]["overrides"])) return false;
  const { tasks, links, baselines } = doc;
  if (!Array.isArray(tasks) || !Array.isArray(links) || !Array.isArray(baselines)) return false;
  return tasks.every(task => object(task) && typeof task["id"] === "string"
      && (task["parent"] === null || typeof task["parent"] === "string") && ["leaf", "group"].includes(task["kind"] as string)
      && ["key", "title"].every(field => task[field] === undefined || typeof task[field] === "string")
      && (task["external"] === undefined || object(task["external"])))
    && links.every(link => object(link) && ["id", "from", "to", "type"].every(field => typeof link[field] === "string"))
    && baselines.every(item => object(item) && typeof item["name"] === "string" && Array.isArray(item["tasks"])
      && object(item["calendar"]));
}

export function verifyIntegrity(doc: PlanDoc, zones: ZoneRules): Json {
  if (!shaped(doc)) return { ok: false, digest: null, problems: [{ code: "Shape" }], counts: null };
  const problems: Json[] = [];
  const problem = (code: string, details: Record<string, Json> = {}) => problems.push({ code, ...details });
  if (doc.format !== FORMAT) problem("Format");
  if (typeof doc.id !== "string" || !ID.test(doc.id)) problem("PlanId");
  const seen = new Map<string, string>();
  const keys = new Map<string, string>();
  const outline = new Map<string | null, string[]>([[null, []]]);
  for (const task of doc.tasks) {
    if (!ID.test(task.id)) problem("TaskId", { id: task.id });
    if (seen.has(task.id)) problem("DuplicateTask", { id: task.id });
    seen.set(task.id, task.kind);
    if (task.key !== undefined) {
      if (!ID.test(task.key) || keys.has(task.key)) problem("DuplicateKey", { key: task.key });
      keys.set(task.key, task.id);
    }
    if (task.kind === "leaf" ? !Number.isSafeInteger(task.duration) || task.duration! < 0
      : task.duration !== undefined || task.floor !== undefined) problem("InvalidTask", { id: task.id });
    if (task.floor !== undefined && (!Number.isSafeInteger(task.floor) || task.floor < 0)) problem("InvalidTask", { id: task.id });
    if (!outline.has(task.parent)) problem("Outline", { id: task.id });
    else outline.get(task.parent)!.push(task.id);
    if (task.kind === "group") outline.set(task.id, []);
  }
  for (const [key, owner] of keys) if (seen.has(key) && key !== owner) problem("DuplicateKey", { key });
  const order: string[] = [];
  const visit = (parent: string | null) => outline.get(parent)?.forEach(id => { order.push(id); visit(id); });
  visit(null);
  if (canonical(order) !== canonical(doc.tasks.map(task => task.id))) problem("Outline", { reason: "preorder" });
  const sorted = (items: string[]) => canonical(items) === canonical([...items].sort());
  if (!sorted(doc.links.map(link => link.id))) problem("Order", { field: "links" });
  if (!sorted(doc.baselines.map(item => item.name))) problem("Order", { field: "baselines" });
  for (const link of doc.links) {
    for (const end of [link.from, link.to]) if (seen.get(end) === "group") problem("GroupLink", { link: link.id, task: end });
  }
  let result: PlanSchedule | null = null;
  const projected = project(doc, zones);
  if ("error" in projected) problem("Schedule", projected as unknown as Record<string, Json>);
  else result = projected;
  if (result) {
    const rows = new Map(result.rows.map(row => [row[0], row]));
    for (const task of doc.tasks) {
      const row = rows.get(task.id);
      if (!row) continue;
      const [, es, ef, ls, lf, total, free] = row;
      if (es < (task.floor ?? 0) || ef - es !== task.duration || lf - ls !== task.duration || ls - es !== total
        || free < 0 || free > total || lf > result.finish[0]) problem("Bounds", { task: task.id });
    }
    for (const link of doc.links) {
      const p = rows.get(link.from)!;
      const q = rows.get(link.to)!;
      for (const offset of [1, 3]) {
        const at = (row: typeof p, end: string) => row[offset + Number(end === "F")] as number;
        if (at(q, link.type[1]!) < at(p, link.type[0]!) + link.lag) {
          problem("Bounds", { link: link.id });
        }
      }
    }
    if (result.finish[0] !== Math.max(0, ...result.rows.map(row => row[2]))) problem("Bounds", { field: "finish" });
  }
  let stored: string | null = null;
  try {
    stored = digest(doc);
  } catch {
    problem("Canonical");
  }
  return { ok: !problems.length, digest: stored, problems,
    counts: { tasks: doc.tasks.length, links: doc.links.length, baselines: doc.baselines.length } };
}
