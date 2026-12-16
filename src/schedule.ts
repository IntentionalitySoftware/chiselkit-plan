import { indexCalendar } from "./calendar.ts";
import { graph, type Edge, type Vertex } from "./graph.ts";
import { Rejection, type Diagnostic, type Plan, type Row, type Schedule, type ZoneRules } from "./types.ts";

interface Dates {
  start: number;
  finish: number;
  opening: boolean;
}

type Pass = Map<Vertex, Dates>;

function checked(value: number): number {
  if (!Number.isSafeInteger(value)) throw new Rejection({ error: "MinuteOverflow" });
  return value;
}

function required(edge: Edge, dates: Pass) {
  const source = dates.get(edge.from)!;
  const endpoint = edge.link.type[0] === "S" ? source.start : source.finish;
  return checked(endpoint + edge.link.lag);
}

function margin(edge: Edge, dates: Pass) {
  const target = dates.get(edge.to)!;
  const endpoint = edge.link.type[1] === "S" ? target.start : target.finish;
  return checked(endpoint - required(edge, dates));
}

function forward(order: Vertex[]) {
  const early: Pass = new Map();
  const slack = new Map<Edge, number>();
  let finish = 0;
  for (const vertex of order) {
    const { duration, floor = 0 } = vertex.task;
    let start = floor;
    for (const edge of vertex.incoming) {
      const bound = required(edge, early);
      if (bound > 0) start = Math.max(start, bound - (edge.link.type[1] === "F" ? duration : 0));
    }
    const end = checked(start + duration);
    early.set(vertex, { start, finish: end, opening: duration > 0 });
    finish = Math.max(finish, end);
    for (const edge of vertex.incoming) slack.set(edge, margin(edge, early));
  }
  return { early, finish, slack };
}

function backward(order: Vertex[], finish: number): Pass {
  const late: Pass = new Map();
  for (let i = order.length - 1; i >= 0; i--) {
    const vertex = order[i];
    const { duration } = vertex.task;
    let start = finish - duration;
    for (const { link, to } of vertex.outgoing) {
      const successor = late.get(to)!;
      const endpoint = link.type[1] === "S" ? successor.start : successor.finish;
      if (link.lag <= endpoint - finish) continue;
      const limit = checked(endpoint - link.lag);
      start = Math.min(start, checked(limit - (link.type[0] === "F" ? duration : 0)));
    }
    late.set(vertex, { start, finish: start + duration, opening: duration > 0 });
    for (const edge of vertex.outgoing) margin(edge, late);
  }
  return late;
}

function propagateOpenings(order: Vertex[], pass: Pass) {
  for (const vertex of order) {
    const dates = pass.get(vertex)!;
    if (vertex.task.duration) continue;
    dates.opening = vertex.incoming.some(edge => {
      const source = pass.get(edge.from)!;
      return source.opening && edge.link.lag === 0
        && (edge.link.type[0] === "S" || edge.from.task.duration === 0)
        && source.start === dates.start;
    });
  }
}

function compute(plan: Plan, zones: ZoneRules): Schedule {
  const { available, stamp } = indexCalendar(plan.calendar, zones);
  const { vertices, order } = graph(plan);
  const { early, finish, slack } = forward(order);
  if (finish > available) throw new Rejection({ error: "WindowExceeded", needed: finish, available });
  const late = backward(order, finish);
  propagateOpenings(order, early);
  propagateOpenings(order, late);

  const criticalTasks: string[] = [];
  const criticalLinks: string[] = [];
  const rows: Row[] = [];
  let finishAtOpening = false;
  for (const vertex of vertices) {
    const { id, duration, floor } = vertex.task;
    const first = early.get(vertex)!;
    const last = late.get(vertex)!;
    const total = last.start - first.start;
    if (total === 0) criticalTasks.push(id);
    let free = finish - first.finish;
    for (const edge of vertex.outgoing) free = Math.min(free, slack.get(edge)!);
    const drivers: string[] = [];
    if (first.start === 0) drivers.push("project");
    if (first.start === floor) drivers.push("floor");
    for (const edge of vertex.incoming) {
      if (slack.get(edge) !== 0) continue;
      drivers.push(`link:${edge.link.id}`);
      if (total === 0 && early.get(edge.from)!.start === late.get(edge.from)!.start) {
        criticalLinks.push(edge.link.id);
      }
    }
    const es = stamp(first.start, first.opening);
    const ls = stamp(last.start, last.opening);
    if (duration === 0 && first.finish === finish && first.opening) finishAtOpening = true;
    rows.push([id, first.start, first.finish, last.start, last.finish, total, free, drivers,
      [es, duration ? stamp(first.finish, false) : es, ls, duration ? stamp(last.finish, false) : ls]]);
  }
  return { finish: [finish, stamp(finish, finishAtOpening)], criticalTasks, criticalLinks: criticalLinks.sort(), rows };
}

export function schedule(plan: Plan, zones: ZoneRules): Schedule | Diagnostic {
  try {
    return compute(plan, zones);
  } catch (error) {
    if (error instanceof Rejection) return error.diagnostic;
    throw error;
  }
}
