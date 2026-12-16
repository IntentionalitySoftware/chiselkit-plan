import { canonical, type Json } from "./canonical.ts";
import { EditError, transition, Work, type Edit, type Failure } from "./edits.ts";
import { digest, project, type PlanDoc, type PlanSchedule } from "./model.ts";
import type { ZoneRules } from "./types.ts";

export interface AuthoredChange {
  entity: "task" | "outline" | "link" | "calendar" | "override" | "baseline";
  id: string;
  before: Json;
  after: Json;
}

export type ScheduleRow = [string, number, number, number, number, number | null, number | null, string[], string[]];

export interface TaskChange {
  id: string;
  before: ScheduleRow | null;
  after: ScheduleRow | null;
}

export interface SetChange {
  added: string[];
  removed: string[];
}

export interface ChangeSet {
  digest: { before: string; after: string };
  finish: { before: [number, string] | null; after: [number, string] } | null;
  authored?: AuthoredChange[];
  schedule?: TaskChange[];
  critical?: { tasks: SetChange; links: SetChange };
  previous: Edit[] | null;
  counts: { authored: number; schedule: number; critical: number; previous: number };
  truncated?: true;
}

export type Applied = { ok: true; value: { state: PlanDoc; changes: ChangeSet } } | Failure;

function compare(a: string, b: string) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function entities(doc: PlanDoc): Map<string, [AuthoredChange["entity"], string, Json]> {
  const map = new Map<string, [AuthoredChange["entity"], string, Json]>();
  const put = (entity: AuthoredChange["entity"], id: string, value: unknown) =>
    map.set(`${entity}\u0000${id}`, [entity, id, JSON.parse(canonical(value)) as Json]);
  const outline = new Map<string, string[]>([["", []]]);
  for (const task of doc.tasks) {
    put("task", task.id, task);
    if (task.kind === "group") outline.set(task.id, []);
    outline.get(task.parent ?? "")!.push(task.id);
  }
  for (const [parent, children] of outline) put("outline", parent, children);
  for (const link of doc.links) put("link", link.id, link);
  const { overrides, ...calendar } = doc.calendar;
  put("calendar", "calendar", calendar);
  for (const [date, day] of Object.entries(overrides)) put("override", date, day);
  for (const { name, digest, finish, tasks } of doc.baselines) {
    put("baseline", name, { digest, finish, tasks: tasks.length });
  }
  return map;
}

const ORDER = ["calendar", "override", "task", "outline", "link", "baseline"];

export function authoredChanges(before: PlanDoc, after: PlanDoc): AuthoredChange[] {
  const a = entities(before);
  const b = entities(after);
  const changes: AuthoredChange[] = [];
  for (const key of new Set([...a.keys(), ...b.keys()])) {
    const [entity, id] = (a.get(key) ?? b.get(key))!;
    const old = a.get(key)?.[2] ?? null;
    const next = b.get(key)?.[2] ?? null;
    if (canonical(old) !== canonical(next)) changes.push({ entity, id, before: old, after: next });
  }
  return changes.sort((x, y) => ORDER.indexOf(x.entity) - ORDER.indexOf(y.entity) || compare(x.id, y.id));
}

function rows(result: PlanSchedule | null): Map<string, ScheduleRow> {
  return new Map(result ? [...result.rows, ...result.groups].map(row => [row[0], row as ScheduleRow]) : []);
}

function difference(before: string[], after: string[]): SetChange {
  return { added: after.filter(id => !before.includes(id)), removed: before.filter(id => !after.includes(id)) };
}

export function changeSet(
  before: PlanDoc, after: PlanDoc, old: PlanSchedule | null, next: PlanSchedule,
  previous: Edit[], diffLimit?: number,
): ChangeSet {
  const authored = authoredChanges(before, after);
  const a = rows(old);
  const b = rows(next);
  const schedule: TaskChange[] = [];
  for (const id of [...new Set([...a.keys(), ...b.keys()])].sort(compare)) {
    const x = a.get(id) ?? null;
    const y = b.get(id) ?? null;
    if (canonical(x) !== canonical(y)) schedule.push({ id, before: x, after: y });
  }
  const critical = {
    tasks: difference(old?.criticalTasks ?? [], next.criticalTasks),
    links: difference(old?.criticalLinks ?? [], next.criticalLinks),
  };
  const criticalCount = critical.tasks.added.length + critical.tasks.removed.length
    + critical.links.added.length + critical.links.removed.length;
  const finish = canonical(old?.finish ?? null) === canonical(next.finish) ? null
    : { before: old?.finish ?? null, after: next.finish };
  const counts = { authored: authored.length, schedule: schedule.length, critical: criticalCount, previous: previous.length };
  const limit = diffLimit ?? Infinity;
  const result: ChangeSet = {
    digest: { before: digest(before), after: digest(after) },
    finish,
    previous: previous.length <= limit ? previous : null,
    counts,
  };
  if (authored.length + schedule.length + criticalCount > limit) return { ...result, truncated: true };
  return { ...result, authored, schedule, critical };
}

export interface ApplyOptions {
  diffLimit?: number;
}

export function applyEdits(doc: PlanDoc, edits: readonly Edit[], zones: ZoneRules, options: ApplyOptions = {}): Applied {
  const { diffLimit } = options;
  if (!Array.isArray(edits)) return new EditError("InvalidEdit", { reason: "edits" }).failure();
  if (diffLimit !== undefined && (!Number.isSafeInteger(diffLimit) || diffLimit < 0)) {
    return new EditError("InvalidEdit", { reason: "diffLimit" }).failure();
  }
  const work = new Work(doc, zones);
  for (let index = 0; index < edits.length; index++) {
    try {
      work.apply(edits[index]!);
    } catch (error) {
      if (error instanceof EditError) return error.failure({ edit: index });
      throw error;
    }
  }
  const after = work.doc();
  const next = project(after, zones);
  if ("error" in next) {
    const { error, ...details } = next;
    return new EditError(error, details).failure();
  }
  const old = project(doc, zones);
  const previous = transition(after, doc, zones);
  return { ok: true, value: { state: after, changes: changeSet(doc, after, "error" in old ? null : old, next, previous, diffLimit) } };
}
