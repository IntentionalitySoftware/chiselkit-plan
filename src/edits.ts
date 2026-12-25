import type { Failure } from "./brain-shape.ts";
import { canonical } from "./canonical.ts";
import { digest, FORMAT, ID, project, snapshot, type AuthoredTask, type Baseline, type PlanDoc } from "./model.ts";
import type { Calendar, Day, Link, ZoneRules } from "./types.ts";

export type { Failure };

export type Ref = string | { id: string } | { key: string } | { title: string };
export type LinkRef = string | { from: Ref; to: Ref };
export type LinkType = Link["type"];

export interface TaskFields {
  duration?: number;
  floor?: number | null;
  key?: string | null;
  title?: string | null;
  external?: Record<string, string> | null;
}

export type Edit =
  | { op: "addTask"; id?: string; kind?: "leaf" | "group"; parent?: Ref | null; index?: number;
    duration?: number; floor?: number; key?: string; title?: string; external?: Record<string, string> }
  | { op: "updateTask"; task: Ref; set: TaskFields }
  | { op: "moveTask"; task: Ref; parent: Ref | null; index?: number }
  | { op: "removeTask"; task: Ref }
  | { op: "addLink"; id?: string; from: Ref; to: Ref; type?: LinkType; lag?: number }
  | { op: "updateLink"; link: LinkRef; set: { from?: Ref; to?: Ref; type?: LinkType; lag?: number } }
  | { op: "removeLink"; link: LinkRef }
  | { op: "updateCalendar"; set: Partial<Omit<Calendar, "overrides">> }
  | { op: "setOverride"; date: string; day: Day | null }
  | { op: "captureBaseline"; name: string }
  | { op: "removeBaseline"; name: string }
  | { op: "restoreBaseline"; baseline: Baseline }
  | { op: "applyPatch"; base: string; edits: Edit[] };


const HINTS: Record<string, string> = {
  InvalidEdit: "Correct the edit shape or value.",
  Ambiguous: "Choose one of the listed task or link IDs.",
  MissingTask: "Correct the task ID, key or title.",
  MissingLink: "Correct the link ID or endpoints.",
  MissingBaseline: "Use an existing baseline name.",
  DuplicateTask: "Choose an unused task ID.",
  DuplicateLink: "Choose an unused link ID.",
  DuplicateKey: "Choose a key not used as another task's key or ID.",
  DuplicateBaseline: "Choose an unused baseline name.",
  InvalidTask: "Use a nonnegative integer number of working minutes.",
  InvalidLink: "Use FS, SS, FF or SF and an integer working-minute lag.",
  InvalidOutline: "Choose a group parent that is not the task itself or inside it.",
  GroupLink: "Link leaf tasks or milestones; groups roll up and take no links.",
  Conflict: "The source changed since the preview; re-preview against the current plan.",
  Cycle: "Break or redirect an indicated link.",
  InvalidCalendar: "Correct the indicated calendar field.",
  InvalidWallTime: "Correct the hours or choose an unambiguous start.",
  NoWork: "Supply working hours or extend the window.",
  MinuteOverflow: "Reduce the value.",
  WindowExceeded: "Extend the calendar window or shorten the plan.",
  BudgetTooSmall: "Raise the budget to at least the reported minimum.",
  InvalidState: "Supply a plan document that passes verifyIntegrity.",
  InvalidRequest: "Use a supported command and fields.",
  ImportBlocked: "Fix the listed problems and preview the import again; nothing was changed.",
};

export class EditError extends Error {
  readonly code: string;
  readonly details: Record<string, unknown>;

  constructor(code: string, details: Record<string, unknown> = {}) {
    super(code);
    this.code = code;
    this.details = details;
  }

  failure(extra: Record<string, unknown> = {}): Failure {
    return { ok: false, code: this.code, message: HINTS[this.code] ?? this.code, details: { ...extra, ...this.details } };
  }
}

const TYPES: readonly string[] = ["FS", "SS", "FF", "SF"];
const TASK_FIELDS = ["duration", "floor", "key", "title", "external"];
const CALENDAR_FIELDS = ["zone", "start", "until", "minutesPerDay", "week"];

function fail(code: string, details: Record<string, unknown> = {}): never {
  throw new EditError(code, details);
}

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function record(value: unknown, reason: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) fail("InvalidEdit", { reason });
  return value as Record<string, unknown>;
}

function only(value: Record<string, unknown>, allowed: readonly string[], reason: string) {
  for (const key of Object.keys(value)) if (!allowed.includes(key)) fail("InvalidEdit", { reason, field: key });
}

function identifier(value: unknown, reason: string): string {
  if (typeof value !== "string" || !ID.test(value)) fail("InvalidEdit", { reason });
  return value;
}

function text(value: unknown, reason: string): string {
  if (typeof value !== "string") fail("InvalidEdit", { reason });
  for (let i = 0; i < value.length; i++) {
    const unit = value.charCodeAt(i);
    if (unit >= 0xdc00 && unit <= 0xdfff) fail("InvalidEdit", { reason });
    if (unit >= 0xd800 && unit <= 0xdbff) {
      const next = value.charCodeAt(++i);
      if (!(next >= 0xdc00 && next <= 0xdfff)) fail("InvalidEdit", { reason });
    }
  }
  return value;
}

function minutes(value: unknown, id: string): number {
  if (!Number.isSafeInteger(value) || (value as number) < 0) fail("InvalidTask", { id });
  return value as number;
}

function external(value: unknown): Record<string, string> {
  const map = record(value, "external");
  for (const [key, item] of Object.entries(map)) {
    if (!ID.test(key)) fail("InvalidEdit", { reason: "external" });
    text(item, "external");
  }
  return { ...(map as Record<string, string>) };
}

function compare(a: string, b: string) {
  return a < b ? -1 : a > b ? 1 : 0;
}

export class Work {
  id: string;
  calendar: Calendar;
  origin: { digest: string } | undefined;
  readonly tasks = new Map<string, AuthoredTask>();
  readonly children = new Map<string | null, string[]>([[null, []]]);
  readonly links = new Map<string, Link>();
  readonly baselines = new Map<string, Baseline>();
  zones: ZoneRules;

  constructor(doc: PlanDoc, zones: ZoneRules) {
    this.zones = zones;
    this.id = doc.id;
    this.calendar = clone(doc.calendar);
    this.origin = doc.origin && { digest: doc.origin.digest };
    for (const task of clone(doc.tasks)) {
      this.tasks.set(task.id, task);
      if (task.kind === "group") this.children.set(task.id, []);
      this.children.get(task.parent)!.push(task.id);
    }
    for (const link of clone(doc.links)) this.links.set(link.id, link);
    for (const baseline of clone(doc.baselines)) this.baselines.set(baseline.name, baseline);
  }

  doc(): PlanDoc {
    const tasks: AuthoredTask[] = [];
    const visit = (parent: string | null) => {
      for (const id of this.children.get(parent) ?? []) {
        tasks.push(this.tasks.get(id)!);
        visit(id);
      }
    };
    visit(null);
    const doc: PlanDoc = {
      format: FORMAT, id: this.id, calendar: this.calendar, tasks,
      links: [...this.links.values()].sort((a, b) => compare(a.id, b.id)),
      baselines: [...this.baselines.values()].sort((a, b) => compare(a.name, b.name)),
    };
    return clone(this.origin ? { ...doc, origin: this.origin } : doc);
  }

  preorder(): string[] {
    return this.doc().tasks.map(task => task.id);
  }

  choice(id: string) {
    const task = this.tasks.get(id)!;
    const path: string[] = [];
    for (let parent = task.parent; parent !== null; parent = this.tasks.get(parent)!.parent) {
      const group = this.tasks.get(parent)!;
      path.unshift(group.title ?? group.key ?? group.id);
    }
    return { id, ...task.key === undefined ? {} : { key: task.key },
      ...task.title === undefined ? {} : { title: task.title }, path };
  }

  resolve(ref: unknown): string {
    let matches: string[];
    if (typeof ref === "string") {
      if (this.tasks.has(ref)) return ref;
      matches = [...this.tasks.values()].filter(task => task.key === ref).map(task => task.id);
      if (!matches.length) matches = [...this.tasks.values()].filter(task => task.title === ref).map(task => task.id);
    } else {
      const query = record(ref, "ref");
      const [field, ...rest] = Object.keys(query);
      if (rest.length || !field || !["id", "key", "title"].includes(field) || typeof query[field] !== "string") {
        fail("InvalidEdit", { reason: "ref" });
      }
      const value = query[field];
      matches = [...this.tasks.values()].filter(task => task[field as "id" | "key" | "title"] === value)
        .map(task => task.id);
    }
    if (!matches.length) fail("MissingTask", { task: ref });
    if (matches.length > 1) fail("Ambiguous", { ref, choices: matches.sort(compare).map(id => this.choice(id)) });
    return matches[0]!;
  }

  linkId(ref: unknown): string {
    if (typeof ref === "string") {
      if (!this.links.has(ref)) fail("MissingLink", { link: ref });
      return ref;
    }
    const query = record(ref, "link");
    only(query, ["from", "to"], "link");
    const from = this.resolve(query["from"]);
    const to = this.resolve(query["to"]);
    const matches = [...this.links.values()].filter(link => link.from === from && link.to === to);
    if (!matches.length) fail("MissingLink", { link: ref });
    if (matches.length > 1) fail("Ambiguous", { ref, choices: matches.map(link => ({ id: link.id, type: link.type, lag: link.lag })) });
    return matches[0]!.id;
  }

  keyFree(value: unknown, self: string | null): string {
    const key = identifier(value, "key");
    if ((this.tasks.has(key) && key !== self) || [...this.tasks.values()].some(task => task.key === key && task.id !== self)) {
      fail("DuplicateKey", { key });
    }
    return key;
  }

  parent(ref: unknown): string | null {
    if (ref === null || ref === undefined) return null;
    const id = this.resolve(ref);
    if (this.tasks.get(id)!.kind !== "group") fail("InvalidOutline", { parent: id, reason: "leaf-parent" });
    return id;
  }

  place(id: string, parent: string | null, index: unknown) {
    const siblings = this.children.get(parent)!;
    const at = index === undefined ? siblings.length : index;
    if (!Number.isSafeInteger(at) || (at as number) < 0 || (at as number) > siblings.length) {
      fail("InvalidEdit", { reason: "index" });
    }
    siblings.splice(at as number, 0, id);
  }

  leaf(id: string) {
    if (this.tasks.get(id)!.kind !== "leaf") fail("GroupLink", { task: id });
    return id;
  }

  apply(edit: Edit) {
    const value = record(edit, "edit");
    switch (value["op"]) {
      case "addTask": return this.addTask(value);
      case "updateTask": return this.updateTask(value);
      case "moveTask": return this.moveTask(value);
      case "removeTask": return this.removeTask(value);
      case "addLink": return this.addLink(value);
      case "updateLink": return this.updateLink(value);
      case "removeLink": return this.removeLink(value);
      case "updateCalendar": return this.updateCalendar(value);
      case "setOverride": return this.setOverride(value);
      case "captureBaseline": return this.captureBaseline(value);
      case "removeBaseline": return this.removeBaseline(value);
      case "restoreBaseline": return this.restoreBaseline(value);
      case "applyPatch": return this.applyPatch(value);
      default: fail("InvalidEdit", { reason: "op" });
    }
  }

  addTask(edit: Record<string, unknown>) {
    only(edit, ["op", "id", "kind", "parent", "index", ...TASK_FIELDS], "addTask");
    let id: string;
    if (edit["id"] === undefined) {
      let n = 1;
      while (this.tasks.has(`t${n}`) || [...this.tasks.values()].some(task => task.key === `t${n}`)) n++;
      id = `t${n}`;
    } else {
      id = identifier(edit["id"], "id");
      if (this.tasks.has(id)) fail("DuplicateTask", { id });
      if ([...this.tasks.values()].some(task => task.key === id)) fail("DuplicateKey", { key: id });
    }
    const kind = edit["kind"] ?? "leaf";
    if (kind !== "leaf" && kind !== "group") fail("InvalidEdit", { reason: "kind" });
    const task: Record<string, unknown> = { id, kind };
    if (kind === "leaf") {
      task["duration"] = minutes(edit["duration"], id);
      if (edit["floor"] !== undefined) task["floor"] = minutes(edit["floor"], id);
    } else if (edit["duration"] !== undefined || edit["floor"] !== undefined) {
      fail("InvalidEdit", { reason: "group", task: id });
    }
    if (edit["key"] !== undefined) {
      task["key"] = this.keyFree(edit["key"], null);
    }
    if (edit["title"] !== undefined) {
      task["title"] = text(edit["title"], "title");
    }
    if (edit["external"] !== undefined) task["external"] = external(edit["external"]);
    const parent = this.parent(edit["parent"]);
    task["parent"] = parent;
    this.place(id, parent, edit["index"]);
    this.tasks.set(id, task as unknown as AuthoredTask);
    if (kind === "group") this.children.set(id, []);
  }

  updateTask(edit: Record<string, unknown>) {
    only(edit, ["op", "task", "set"], "updateTask");
    const id = this.resolve(edit["task"]);
    const set = record(edit["set"], "set");
    only(set, TASK_FIELDS, "set");
    const task: Record<string, unknown> = { ...this.tasks.get(id)! };
    if ((set["duration"] !== undefined || set["floor"] !== undefined) && task["kind"] === "group") {
      fail("InvalidEdit", { reason: "group", task: id });
    }
    if (set["duration"] !== undefined) task["duration"] = minutes(set["duration"], id);
    if (set["floor"] === null) delete task["floor"];
    else if (set["floor"] !== undefined) task["floor"] = minutes(set["floor"], id);
    if (set["key"] === null) delete task["key"];
    else if (set["key"] !== undefined) {
      task["key"] = this.keyFree(set["key"], id);
    }
    if (set["title"] === null) delete task["title"];
    else if (set["title"] !== undefined) {
      task["title"] = text(set["title"], "title");
    }
    if (set["external"] === null) delete task["external"];
    else if (set["external"] !== undefined) task["external"] = external(set["external"]);
    this.tasks.set(id, task as unknown as AuthoredTask);
  }

  moveTask(edit: Record<string, unknown>) {
    only(edit, ["op", "task", "parent", "index"], "moveTask");
    if (!("parent" in edit)) fail("InvalidEdit", { reason: "parent" });
    const id = this.resolve(edit["task"]);
    const parent = this.parent(edit["parent"]);
    for (let up = parent; up !== null; up = this.tasks.get(up)!.parent) {
      if (up === id) fail("InvalidOutline", { task: id, parent, reason: "cycle" });
    }
    const task = this.tasks.get(id)!;
    const siblings = this.children.get(task.parent)!;
    const at = siblings.indexOf(id);
    siblings.splice(at, 1);
    try {
      this.place(id, parent, edit["index"]);
    } catch (error) {
      siblings.splice(at, 0, id);
      throw error;
    }
    this.tasks.set(id, { ...task, parent });
  }

  subtree(id: string): string[] {
    return [id, ...(this.children.get(id) ?? []).flatMap(child => this.subtree(child))];
  }

  removeTask(edit: Record<string, unknown>) {
    only(edit, ["op", "task"], "removeTask");
    const id = this.resolve(edit["task"]);
    const gone = new Set(this.subtree(id));
    for (const link of [...this.links.values()]) {
      if (gone.has(link.from) || gone.has(link.to)) this.links.delete(link.id);
    }
    const siblings = this.children.get(this.tasks.get(id)!.parent)!;
    siblings.splice(siblings.indexOf(id), 1);
    for (const item of gone) {
      this.tasks.delete(item);
      this.children.delete(item);
    }
  }

  linkFields(id: string, from: string, to: string, type: unknown, lag: unknown): Link {
    if (typeof type !== "string" || !TYPES.includes(type) || !Number.isSafeInteger(lag)) fail("InvalidLink", { id });
    return { id, from: this.leaf(from), to: this.leaf(to), type: type as LinkType, lag: lag as number };
  }

  addLink(edit: Record<string, unknown>) {
    only(edit, ["op", "id", "from", "to", "type", "lag"], "addLink");
    const from = this.resolve(edit["from"]);
    const to = this.resolve(edit["to"]);
    let id: string;
    if (edit["id"] === undefined) {
      id = `${from}-${to}`;
      for (let n = 2; this.links.has(id); n++) id = `${from}-${to}-${n}`;
    } else {
      id = identifier(edit["id"], "id");
      if (this.links.has(id)) fail("DuplicateLink", { id });
    }
    this.links.set(id, this.linkFields(id, from, to, edit["type"] ?? "FS", edit["lag"] ?? 0));
  }

  updateLink(edit: Record<string, unknown>) {
    only(edit, ["op", "link", "set"], "updateLink");
    const id = this.linkId(edit["link"]);
    const set = record(edit["set"], "set");
    only(set, ["from", "to", "type", "lag"], "set");
    const link = this.links.get(id)!;
    const from = set["from"] === undefined ? link.from : this.resolve(set["from"]);
    const to = set["to"] === undefined ? link.to : this.resolve(set["to"]);
    this.links.set(id, this.linkFields(id, from, to, set["type"] ?? link.type, set["lag"] ?? link.lag));
  }

  removeLink(edit: Record<string, unknown>) {
    only(edit, ["op", "link"], "removeLink");
    this.links.delete(this.linkId(edit["link"]));
  }

  updateCalendar(edit: Record<string, unknown>) {
    only(edit, ["op", "set"], "updateCalendar");
    const set = record(edit["set"], "set");
    only(set, CALENDAR_FIELDS, "set");
    this.calendar = { ...this.calendar, ...clone(set) } as Calendar;
  }

  setOverride(edit: Record<string, unknown>) {
    only(edit, ["op", "date", "day"], "setOverride");
    if (typeof edit["date"] !== "string" || !("day" in edit)) fail("InvalidEdit", { reason: "override" });
    const overrides: Record<string, Day> = { ...this.calendar.overrides };
    if (edit["day"] === null) delete overrides[edit["date"]];
    else overrides[edit["date"]] = clone(edit["day"] as Day);
    this.calendar = { ...this.calendar, overrides };
  }

  captureBaseline(edit: Record<string, unknown>) {
    only(edit, ["op", "name"], "captureBaseline");
    const name = identifier(edit["name"], "name");
    if (this.baselines.has(name)) fail("DuplicateBaseline", { name });
    const doc = this.doc();
    const result = project(doc, this.zones);
    if ("error" in result) fail(result.error, { ...result });
    this.baselines.set(name, clone({ name, digest: digest(doc), calendar: doc.calendar,
      finish: result.finish, tasks: snapshot(doc, result) }));
  }

  removeBaseline(edit: Record<string, unknown>) {
    only(edit, ["op", "name"], "removeBaseline");
    if (!this.baselines.delete(edit["name"] as string)) fail("MissingBaseline", { name: edit["name"] });
  }

  restoreBaseline(edit: Record<string, unknown>) {
    only(edit, ["op", "baseline"], "restoreBaseline");
    const baseline = record(edit["baseline"], "baseline");
    only(baseline, ["name", "digest", "calendar", "finish", "tasks"], "baseline");
    const name = identifier(baseline["name"], "name");
    if (typeof baseline["digest"] !== "string" || !Array.isArray(baseline["tasks"]) || !Array.isArray(baseline["finish"])) {
      fail("InvalidEdit", { reason: "baseline" });
    }
    if (this.baselines.has(name)) fail("DuplicateBaseline", { name });
    try {
      canonical(baseline);
    } catch {
      fail("InvalidEdit", { reason: "baseline" });
    }
    this.baselines.set(name, clone(baseline) as unknown as Baseline);
  }

  applyPatch(edit: Record<string, unknown>) {
    only(edit, ["op", "base", "edits"], "applyPatch");
    const edits = edit["edits"];
    if (typeof edit["base"] !== "string" || !Array.isArray(edits)) fail("InvalidEdit", { reason: "patch" });
    const actual = digest(this.doc());
    if (actual !== edit["base"]) fail("Conflict", { expected: edit["base"], actual });
    edits.forEach((item: Edit, index) => {
      if (record(item, "edit")["op"] === "applyPatch") fail("InvalidEdit", { reason: "nested", patchEdit: index });
      try {
        this.apply(item);
      } catch (error) {
        if (error instanceof EditError) error.details["patchEdit"] ??= index;
        throw error;
      }
    });
  }
}

function increasing<T>(items: T[], rank: (item: T) => number): T[] {
  const tails: number[] = [];
  const parent: number[] = [];
  items.forEach((item, i) => {
    let low = 0;
    let high = tails.length;
    while (low < high) {
      const mid = (low + high) >> 1;
      if (rank(items[tails[mid]!]!) < rank(item)) low = mid + 1;
      else high = mid;
    }
    parent[i] = low ? tails[low - 1]! : -1;
    tails[low] = i;
  });
  const result: T[] = [];
  for (let i = tails.length ? tails[tails.length - 1]! : -1; i >= 0; i = parent[i]!) result.unshift(items[i]!);
  return result;
}

export function transition(a: PlanDoc, b: PlanDoc, zones: ZoneRules): Edit[] {
  const work = new Work(a, zones);
  const out: Edit[] = [];
  const emit = (edit: Edit) => {
    work.apply(edit);
    out.push(edit);
  };
  const same = (x: unknown, y: unknown) => canonical(x ?? null) === canonical(y ?? null);

  const set: Record<string, unknown> = {};
  for (const field of CALENDAR_FIELDS) {
    const value = b.calendar[field as keyof Calendar];
    if (!same(a.calendar[field as keyof Calendar], value)) set[field] = clone(value);
  }
  if (Object.keys(set).length) emit({ op: "updateCalendar", set });
  const dates = [...new Set([...Object.keys(a.calendar.overrides), ...Object.keys(b.calendar.overrides)])].sort();
  for (const date of dates) {
    const day = b.calendar.overrides[date];
    if (!same(a.calendar.overrides[date], day)) emit({ op: "setOverride", date, day: day ? clone(day) : null });
  }

  const target = new Map(b.links.map(link => [link.id, link]));
  for (const link of a.links) {
    const next = target.get(link.id);
    if (!next || next.from !== link.from || next.to !== link.to) {
      emit({ op: "removeLink", link: link.id });
      continue;
    }
    const change: { type?: LinkType; lag?: number } = {};
    if (next.type !== link.type) change.type = next.type;
    if (next.lag !== link.lag) change.lag = next.lag;
    if (Object.keys(change).length) emit({ op: "updateLink", link: link.id, set: change });
  }

  const wanted = new Map(b.tasks.map(task => [task.id, task]));
  const replaced = new Set(a.tasks.filter(task => wanted.get(task.id)?.kind !== task.kind).map(task => task.id));
  for (const task of a.tasks) {
    if (!replaced.has(task.id) && task.key !== undefined && task.key !== wanted.get(task.id)!.key) {
      emit({ op: "updateTask", task: task.id, set: { key: null } });
    }
  }
  for (const id of work.preorder()) {
    const parent = work.tasks.get(id)?.parent;
    if (!replaced.has(id) && parent && replaced.has(parent)) emit({ op: "moveTask", task: id, parent: null });
  }
  for (const id of work.preorder().reverse()) if (replaced.has(id)) emit({ op: "removeTask", task: id });

  const fixed = new Set<string>();
  for (const [parent, list] of work.children) {
    const rank = new Map(list.map((id, i) => [id, i]));
    const kept = b.tasks.filter(task => task.parent === parent && rank.has(task.id)).map(task => task.id);
    for (const id of increasing(kept, id => rank.get(id)!)) fixed.add(id);
  }
  const previous = new Map<string | null, string>();
  for (const task of b.tasks) {
    const prior = previous.get(task.parent);
    previous.set(task.parent, task.id);
    if (fixed.has(task.id)) continue;
    const siblings = work.children.get(task.parent)!.filter(id => id !== task.id);
    const index = prior === undefined ? 0 : siblings.indexOf(prior) + 1;
    const current = work.tasks.get(task.id);
    if (!current) {
      const { id, kind, parent, ...fields } = task;
      emit({ op: "addTask", id, kind, parent, index, ...clone(fields) });
    } else if (current.parent !== task.parent || work.children.get(task.parent)!.indexOf(task.id) !== index) {
      emit({ op: "moveTask", task: task.id, parent: task.parent, index });
    }
  }
  const originals = new Map(a.tasks.map(task => [task.id, task]));
  for (const task of b.tasks) {
    const old = originals.get(task.id);
    if (!old || replaced.has(task.id)) continue;
    const change: Record<string, unknown> = {};
    for (const field of TASK_FIELDS) {
      const before = field === "key" ? work.tasks.get(task.id)!.key : old[field as keyof AuthoredTask];
      const after = task[field as keyof AuthoredTask];
      if (!same(before, after)) change[field] = after === undefined ? null : clone(after);
    }
    if (Object.keys(change).length) emit({ op: "updateTask", task: task.id, set: change as TaskFields });
  }
  for (const link of b.links) {
    if (!work.links.has(link.id)) emit({ op: "addLink", ...clone(link) });
  }

  const baselines = new Map(b.baselines.map(item => [item.name, item]));
  for (const item of a.baselines) {
    if (!same(item, baselines.get(item.name))) emit({ op: "removeBaseline", name: item.name });
  }
  for (const item of b.baselines) {
    if (!work.baselines.has(item.name)) emit({ op: "restoreBaseline", baseline: clone(item) });
  }
  return out;
}
