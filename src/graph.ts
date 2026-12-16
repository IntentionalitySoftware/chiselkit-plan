import { Rejection, type Link, type Plan, type Task } from "./types.ts";

export interface Vertex {
  task: Task;
  incoming: Edge[];
  outgoing: Edge[];
}

export interface Edge {
  link: Link;
  from: Vertex;
  to: Vertex;
}

function compare(a: string, b: string) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function unique<T extends { id: string }>(items: readonly T[], error: "DuplicateTask" | "DuplicateLink") {
  const ordered = [...items].sort((a, b) => compare(a.id, b.id));
  for (let i = 1; i < ordered.length; i++) {
    if (ordered[i - 1].id === ordered[i].id) throw new Rejection({ error, id: ordered[i].id });
  }
  return ordered;
}

function topological(vertices: Vertex[]): Vertex[] {
  const finished = new Set<Vertex>();
  const order: Vertex[] = [];
  const active = new Map<Vertex, number>();
  const stack: { vertex: Vertex; next: number; via: string }[] = [];
  for (const root of vertices) {
    if (finished.has(root)) continue;
    active.set(root, 0);
    stack.push({ vertex: root, next: 0, via: "" });
    while (stack.length) {
      const frame = stack[stack.length - 1];
      const edge = frame.vertex.outgoing[frame.next++];
      if (!edge) {
        stack.pop();
        active.delete(frame.vertex);
        finished.add(frame.vertex);
        order.push(frame.vertex);
        continue;
      }
      const { to, link } = edge;
      if (finished.has(to)) continue;
      const ancestor = active.get(to);
      if (ancestor !== undefined) {
        throw new Rejection({
          error: "Cycle",
          tasks: [...stack.slice(ancestor).map(item => item.vertex.task.id), to.task.id],
          links: [...stack.slice(ancestor + 1).map(item => item.via), link.id],
        });
      }
      active.set(to, stack.length);
      stack.push({ vertex: to, next: 0, via: link.id });
    }
  }
  return order.reverse();
}

export function graph(plan: Plan) {
  const tasks = unique(plan.tasks, "DuplicateTask");
  const links = unique(plan.links, "DuplicateLink");
  const byId = new Map<string, Vertex>();
  for (const task of tasks) {
    const { id, duration, floor = 0 } = task;
    if (!Number.isSafeInteger(duration) || duration < 0 || !Number.isSafeInteger(floor) || floor < 0) {
      throw new Rejection({ error: "InvalidTask", id });
    }
    byId.set(id, { task, incoming: [], outgoing: [] });
  }
  for (const link of links) {
    if (!["FS", "SS", "FF", "SF"].includes(link.type) || !Number.isSafeInteger(link.lag)) {
      throw new Rejection({ error: "InvalidLink", id: link.id });
    }
    const from = byId.get(link.from);
    const to = byId.get(link.to);
    if (!from || !to) {
      throw new Rejection({ error: "MissingTask", link: link.id, task: !from ? link.from : link.to });
    }
    const edge = { link, from, to };
    from.outgoing.push(edge);
    to.incoming.push(edge);
  }
  const vertices = [...byId.values()];
  for (const vertex of vertices) {
    vertex.outgoing.sort((a, b) => compare(a.link.to, b.link.to) || compare(a.link.id, b.link.id));
  }
  return { vertices, order: topological(vertices) };
}
