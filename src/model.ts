import { indexCalendar } from "./calendar.ts";
import { canonical, sha256 } from "./canonical.ts";
import { schedule } from "./schedule.ts";
import type { Calendar, Diagnostic, Link, Plan, Row, Schedule, ZoneRules } from "./types.ts";

export const FORMAT = "chiselkit-plan/1";
export const ID = /^[A-Za-z0-9_-]+$/;

export interface AuthoredTask {
  readonly id: string;
  readonly parent: string | null;
  readonly kind: "leaf" | "group";
  readonly duration?: number;
  readonly floor?: number;
  readonly key?: string;
  readonly title?: string;
  readonly external?: Readonly<Record<string, string>>;
}

export interface BaselineTask {
  readonly id: string;
  readonly duration?: number;
  readonly totalFloat?: number;
  readonly start: readonly [number, string];
  readonly finish: readonly [number, string];
}

export interface Baseline {
  readonly name: string;
  readonly digest: string;
  readonly calendar: Calendar;
  readonly finish: readonly [number, string];
  readonly tasks: readonly BaselineTask[];
}

export interface PlanDoc {
  readonly format: typeof FORMAT;
  readonly id: string;
  readonly calendar: Calendar;
  readonly tasks: readonly AuthoredTask[];
  readonly links: readonly Link[];
  readonly baselines: readonly Baseline[];
  readonly origin?: { readonly digest: string };
}

export type GroupRow = [
  id: string, es: number, ef: number, ls: number, lf: number,
  totalFloat: null, freeFloat: null, drivers: string[],
  times: [es: string, ef: string, ls: string, lf: string],
];

export interface PlanSchedule extends Schedule {
  groups: GroupRow[];
}

export function blankPlan(id: string, calendar: Calendar): PlanDoc {
  return { format: FORMAT, id, calendar, tasks: [], links: [], baselines: [] };
}

export function digest(doc: PlanDoc): string {
  return sha256(canonical(doc));
}

export function normalize(doc: PlanDoc): Plan {
  return {
    version: 1,
    calendar: doc.calendar,
    tasks: doc.tasks.filter(task => task.kind === "leaf").map(({ id, duration, floor }) =>
      floor === undefined ? { id, duration: duration! } : { id, duration: duration!, floor }),
    links: doc.links,
  };
}

export function instantMinute(text: string): number {
  const match = /^(\d{4}-\d\d-\d\dT\d\d:\d\d)([+-])(\d\d):(\d\d)$/.exec(text);
  if (!match) throw new TypeError(`not an instant: ${text}`);
  const offset = (Number(match[3]) * 60 + Number(match[4])) * (match[2] === "-" ? -1 : 1);
  return Date.parse(`${match[1]}:00Z`) / 60_000 - offset;
}

function earlier(a: string, b: string) {
  return instantMinute(a) < instantMinute(b);
}

export function project(doc: PlanDoc, zones: ZoneRules): PlanSchedule | Diagnostic {
  const result = schedule(normalize(doc), zones);
  if ("error" in result) return result;
  const rows = new Map(result.rows.map(row => [row[0], row]));
  const below = new Map<string, Row[]>();
  for (let i = doc.tasks.length - 1; i >= 0; i--) {
    const task = doc.tasks[i]!;
    const mine = task.kind === "leaf" ? [rows.get(task.id)!] : below.get(task.id) ?? [];
    below.set(task.id, mine);
    if (task.parent !== null) below.set(task.parent, [...below.get(task.parent) ?? [], ...mine]);
  }
  const groups: GroupRow[] = [];
  for (const task of [...doc.tasks].sort((a, b) => a.id < b.id ? -1 : 1)) {
    const leaves = below.get(task.id)!;
    if (task.kind !== "group" || !leaves.length) continue;
    const pick = (index: 1 | 2 | 3 | 4, time: 0 | 1 | 2 | 3, latest: boolean) => leaves.reduce((best, row) => {
      if (row[index] !== best[index]) return (row[index] > best[index]) === latest ? row : best;
      return earlier(row[8][time], best[8][time]) !== latest ? row : best;
    });
    const es = pick(1, 0, false);
    const ef = pick(2, 1, true);
    const ls = pick(3, 2, false);
    const lf = pick(4, 3, true);
    groups.push([task.id, es[1], ef[2], ls[3], lf[4], null, null, [],
      [es[8][0], ef[8][1], ls[8][2], lf[8][3]]]);
  }
  return { ...result, groups };
}

export function workBy(calendar: Calendar, zones: ZoneRules, instant: string): number | null {
  const { intervals } = indexCalendar(calendar, zones);
  const at = instantMinute(instant);
  let previous = 0;
  let count = 0;
  for (const { workEnd, localEnd, offset } of intervals) {
    const end = localEnd - offset;
    const start = end - (workEnd - previous);
    if (!previous && at < start) return null;
    previous = workEnd;
    if (at <= start) return count;
    count += Math.min(at, end) - start;
    if (at <= end) return count;
  }
  return null;
}

export function snapshot(doc: PlanDoc, result: PlanSchedule): BaselineTask[] {
  const leaves = new Map(result.rows.map(row => [row[0], row]));
  const groups = new Map(result.groups.map(row => [row[0], row]));
  const tasks: BaselineTask[] = [];
  for (const task of [...doc.tasks].sort((a, b) => a.id < b.id ? -1 : 1)) {
    const row = leaves.get(task.id);
    if (row) {
      tasks.push({ id: task.id, duration: task.duration!, totalFloat: row[5],
        start: [row[1], row[8][0]], finish: [row[2], row[8][1]] });
      continue;
    }
    const group = groups.get(task.id);
    if (group) tasks.push({ id: task.id, start: [group[1], group[8][0]], finish: [group[2], group[8][1]] });
  }
  return tasks;
}
