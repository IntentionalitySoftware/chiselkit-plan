import { indexCalendar } from "./calendar.ts";
import { canonical, type Json } from "./canonical.ts";
import { applyEdits, authoredChanges, type ChangeSet } from "./changes.ts";
import { parseCsv, protect, unprotect, writeCsv, type CsvRecord } from "./csv.ts";
import { EditError, transition, type Edit, type Failure } from "./edits.ts";
import { digest, ID, instantMinute, project, workBy, type AuthoredTask, type PlanDoc, type PlanSchedule } from "./model.ts";
import type { Calendar, Link, ZoneRules } from "./types.ts";

export type Problem = { [key: string]: Json };
export type Outcome<T> = { ok: true; value: T } | Failure;

export interface CsvFiles {
  tasks?: string;
  links?: string;
}

export interface CsvOptions {
  removeMissing?: boolean;
}

export interface ListDiff {
  add: string[];
  change: { id: string; fields: Record<string, [Json, Json]> }[];
  remove: string[];
  absent: string[];
}

export interface CsvPreview {
  base: string;
  digest: string | null;
  blocked: boolean;
  removeMissing: boolean;
  tasks: ListDiff;
  links: ListDiff;
  outline: { parent: string | null; before: Json; after: Json }[];
  finish: { before: [number, string] | null; after: [number, string] } | null;
  critical: { tasks: { added: string[]; removed: string[] }; links: { added: string[]; removed: string[] } } | null;
  problems: Problem[];
  edit: (Edit & { op: "applyPatch" }) | null;
}

export interface CsvExport {
  tasks: string;
  links: string;
  warnings: Problem[];
}

export const LIMITS = { characters: 4_000_000, rows: 10_000 } as const;

type Table = "tasks" | "links";
type Column = { name: string; minutes?: true; computed?: true };

const TASK_COLUMNS: Record<string, Column> = {
  id: { name: "id" }, key: { name: "key" }, title: { name: "title" }, name: { name: "title" },
  kind: { name: "kind" }, parent: { name: "parent" },
  duration: { name: "duration" }, duration_minutes: { name: "duration", minutes: true },
  start_no_earlier_than: { name: "start_no_earlier_than" }, snet: { name: "start_no_earlier_than" },
  floor_minutes: { name: "start_no_earlier_than", minutes: true },
  predecessors: { name: "predecessors" }, predecessor: { name: "predecessors" },
  early_start: { name: "early_start", computed: true }, early_finish: { name: "early_finish", computed: true },
  late_start: { name: "late_start", computed: true }, late_finish: { name: "late_finish", computed: true },
  total_float: { name: "total_float", computed: true }, free_float: { name: "free_float", computed: true },
  critical: { name: "critical", computed: true },
  es_minutes: { name: "es_minutes", computed: true }, ef_minutes: { name: "ef_minutes", computed: true },
  ls_minutes: { name: "ls_minutes", computed: true }, lf_minutes: { name: "lf_minutes", computed: true },
  total_float_minutes: { name: "total_float_minutes", computed: true },
  free_float_minutes: { name: "free_float_minutes", computed: true },
};

const LINK_COLUMNS: Record<string, Column> = {
  id: { name: "id" }, from: { name: "from" }, from_id: { name: "from" }, to: { name: "to" }, to_id: { name: "to" },
  type: { name: "type" }, lag: { name: "lag" }, lag_minutes: { name: "lag", minutes: true },
  critical: { name: "critical", computed: true },
};

const SCHEDULE_WORDS = /start|finish|end|deadline|constraint|lag|duration|resource|work|effort|actual|complete|calendar|baseline|milestone|outline|wbs|level|summary|depend|success/;

const HINTS: Record<string, string> = {
  Malformed: "Fix the CSV quoting: quote fields containing commas, quotes or line breaks and double inner quotes.",
  MissingHeader: "Put a header row first.",
  Delimiter: "The file uses this delimiter instead of a comma (a spreadsheet locale setting); it was read accordingly.",
  MissingColumn: "Add the required column.",
  DuplicateColumn: "Keep one column for this field.",
  UnsupportedColumn: "Remove the column: Plan cannot represent it and will not drop it silently.",
  IgnoredColumn: "This column is not a Plan field and is ignored.",
  RaggedRow: "Give every row the same number of fields as the header.",
  TooLarge: "Split the import or reduce its size.",
  ReplacementCharacter: "The file contains U+FFFD; it may have been decoded with the wrong encoding. Save it as UTF-8.",
  MissingId: "Give every row a stable ID.",
  InvalidId: "Use letters, digits, _ or - only.",
  DuplicateId: "Use each ID once.",
  ChangedId: "A spreadsheet may have reformatted this ID. Restore the original text or format the column as text.",
  InvalidKind: "Use task, milestone or group (leaf is also accepted).",
  InvalidKey: "Use letters, digits, _ or - only.",
  DuplicateKey: "Choose a key that is not another task's key or ID.",
  InvalidText: "Remove the unpaired surrogate code unit.",
  InvalidDuration: "Write a working duration with explicit units, e.g. 3d, 4h, 90m or 1d4h.",
  InvalidFloor: "Write a working offset such as 5d, or a local date or date-time such as 2026-01-12 or 2026-01-12T09:00.",
  FloorBeforeStart: "The date is before the project's first working minute, so the floor is 0.",
  InvalidType: "Use FS, SS, FF or SF.",
  InvalidLag: "Write a signed working duration, e.g. +2d, -4h or 0.",
  InvalidPredecessor: "Write entries like: design, build FS+2d, qa SS-4h.",
  MissingTask: "Refer to an existing task ID, key or title.",
  MissingParent: "Refer to an existing group, or leave parent empty for top level.",
  Ambiguous: "Several tasks match; use the task ID.",
  ParentNotGroup: "Only groups can have children; set the parent's kind to group.",
  InvalidOutline: "A group cannot be inside itself.",
  GroupLink: "Groups roll up and take no links; link the leaf tasks.",
  DuplicateLink: "Use each link ID once.",
  ConflictingLinkSources: "Supply links either in the predecessors column or in a links table, not both.",
  ComputedIgnored: "Computed columns are read-only; this edit is ignored and recomputed.",
  AbsentRows: "Rows absent from the file are kept. Pass removeMissing to remove them.",
  Cycle: "Break or redirect one of the listed links.",
  WindowExceeded: "Extend the calendar window or shorten the plan.",
  MinuteOverflow: "Reduce the value.",
  Rejected: "The plan edit path rejected the import.",
  Protected: "These cells start with a character a spreadsheet would treat as a formula or number, so an apostrophe was prepended; Plan removes it on import.",
  LineBreakNormalized: "Carriage returns in these titles become line feeds on re-import.",
};

function compare(a: string, b: string) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function columnName(index: number): string {
  let name = "";
  for (let n = index + 1; n > 0; n = Math.floor((n - 1) / 26)) name = String.fromCharCode(65 + (n - 1) % 26) + name;
  return name;
}

function wellFormed(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const unit = text.charCodeAt(i);
    if (unit >= 0xdc00 && unit <= 0xdfff) return false;
    if (unit >= 0xd800 && unit <= 0xdbff) {
      const next = text.charCodeAt(++i);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return false;
    }
  }
  return true;
}

const UNITS: Record<string, "d" | "h" | "m"> = {
  d: "d", day: "d", days: "d", h: "h", hr: "h", hrs: "h", hour: "h", hours: "h",
  m: "m", min: "m", mins: "m", minute: "m", minutes: "m",
};

export function parseDuration(text: string, minutesPerDay: number): number | string {
  const value = text.trim();
  if (!value) return "empty";
  if (value === "0") return 0;
  if (/^[0-9.]+$/.test(value)) return "unit";
  const term = /\s*([0-9]+)(?:\.([0-9]+))?\s*([A-Za-z]+)\s*/y;
  const seen = new Set<string>();
  let total = 0;
  let at = 0;
  while (at < value.length) {
    term.lastIndex = at;
    const match = term.exec(value);
    if (!match) return "syntax";
    const unit = UNITS[match[3]!.toLowerCase()];
    if (!unit) return "unit";
    if (seen.has(unit)) return "syntax";
    seen.add(unit);
    const whole = match[1]!;
    const fraction = match[2] ?? "";
    if (whole.length > 15 || fraction.length > 6) return "range";
    const factor = unit === "d" ? minutesPerDay : unit === "h" ? 60 : 1;
    const scale = 10 ** fraction.length;
    const part = Number(fraction || "0") * factor;
    if (part % scale) return "inexact";
    total += Number(whole) * factor + part / scale;
    if (!Number.isSafeInteger(total)) return "range";
    at = term.lastIndex;
  }
  return total;
}

export function parseLag(text: string, minutesPerDay: number): number | string {
  const value = text.trim();
  const sign = value[0] === "-" ? -1 : 1;
  const rest = value[0] === "-" || value[0] === "+" ? value.slice(1) : value;
  const amount = parseDuration(rest, minutesPerDay);
  return typeof amount === "number" ? (amount === 0 ? 0 : sign * amount) : amount;
}

export function formatDuration(minutes: number, minutesPerDay: number): string {
  if (minutes === 0) return "0d";
  let rest = Math.abs(minutes);
  const days = Math.floor(rest / minutesPerDay);
  rest -= days * minutesPerDay;
  const hours = Math.floor(rest / 60);
  rest -= hours * 60;
  return (minutes < 0 ? "-" : "") + (days ? days + "d" : "") + (hours ? hours + "h" : "") + (rest ? rest + "m" : "");
}

function formatLag(lag: number, minutesPerDay: number): string {
  return (lag > 0 ? "+" : "") + formatDuration(lag, minutesPerDay);
}

function integer(text: string, signed: boolean): number | string {
  const value = text.trim();
  if (!(signed ? /^-?[0-9]+$/ : /^[0-9]+$/).test(value)) return "syntax";
  const number = Number(value);
  return Number.isSafeInteger(number) ? (number === 0 ? 0 : number) : "range";
}

function formatOffset(offset: number): string {
  const minutes = Math.abs(offset);
  return (offset < 0 ? "-" : "+") + String(Math.floor(minutes / 60)).padStart(2, "0") + ":" + String(minutes % 60).padStart(2, "0");
}

function localText(local: number): string {
  return new Date(local * 60_000).toISOString().slice(0, 16);
}

type Floor = { floor: number; before?: true } | { reason: string };

export function parseFloor(text: string, calendar: Calendar, zones: ZoneRules, milestone: boolean): Floor {
  const value = text.trim();
  if (!/^[0-9]{4}-/.test(value)) {
    const amount = parseDuration(value, calendar.minutesPerDay);
    return typeof amount === "number" ? { floor: amount } : { reason: amount };
  }
  const match = /^([0-9]{4}-[0-9]{2}-[0-9]{2})(?:[T ]([0-9]{2}):([0-9]{2}))?(?:(Z)|([+-])([0-9]{2}):([0-9]{2}))?$/.exec(value);
  if (!match) return { reason: "date" };
  const wall = match[1] + "T" + (match[2] ?? "00") + ":" + (match[3] ?? "00");
  const local = Date.parse(wall + ":00Z") / 60_000;
  if (!Number.isSafeInteger(local) || localText(local) !== wall) return { reason: "date" };
  let offset: number;
  if (match[4]) offset = 0;
  else if (match[5]) offset = (Number(match[6]) * 60 + Number(match[7])) * (match[5] === "-" ? -1 : 1);
  else {
    const rule = zones.get(calendar.zone)!;
    const found = rule(local);
    if (typeof found !== "number") return { reason: found };
    offset = found;
  }
  const instant = wall + formatOffset(offset);
  const at = instantMinute(instant);
  const { stamp, available } = indexCalendar(calendar, zones);
  if (at < instantMinute(stamp(0, true))) return { floor: 0, before: true };
  const floor = workBy(calendar, zones, instant);
  if (floor === null || floor > available) return { reason: "window" };
  if (milestone && instantMinute(stamp(floor, false)) < at) return { reason: "milestone" };
  return { floor };
}

interface Cell {
  text: string;
  field: number;
}

interface Row {
  row: number;
  line: number;
  cells: Map<string, Cell>;
}

interface Sheet {
  table: Table;
  columns: Map<string, { field: number; header: string; minutes: boolean; computed: boolean }>;
  rows: Row[];
}

interface Draft {
  id: string;
  kind: "leaf" | "group";
  parent: string | null;
  duration?: number;
  floor?: number;
  key?: string;
  title?: string;
  external?: Record<string, string>;
}

interface Origin {
  table: Table;
  row: Row;
  column: string;
}

function structured(text: string): string {
  return unprotect(text.trim()).trim();
}

function numericLike(a: string, b: string): boolean {
  if (!/^[0-9]+$/.test(b)) return false;
  if (/^[0-9]+$/.test(a)) return a !== b && BigInt(a) === BigInt(b);
  if (!/^[0-9.]+(?:e[+-]?[0-9]+)?$/i.test(a)) return false;
  const x = Number(a);
  const y = Number(b);
  return Number.isFinite(x) && y > 0 && Math.abs(x - y) <= y * 1e-5;
}

class Importer {
  readonly problems: Problem[] = [];
  readonly doc: PlanDoc;
  readonly zones: ZoneRules;
  readonly removeMissing: boolean;
  readonly minutesPerDay: number;

  constructor(doc: PlanDoc, zones: ZoneRules, options: CsvOptions) {
    this.doc = doc;
    this.zones = zones;
    this.removeMissing = options.removeMissing === true;
    this.minutesPerDay = doc.calendar.minutesPerDay;
  }

  blocked() {
    return this.problems.some(problem => problem["severity"] === "block");
  }

  report(severity: "block" | "warn", code: string, where: { table?: Table; row?: Row; column?: string; sheet?: Sheet } = {},
    details: Record<string, Json> = {}) {
    const problem: Problem = { severity, code, message: HINTS[code] ?? code };
    if (where.table) problem["table"] = where.table;
    if (where.row) {
      problem["row"] = where.row.row;
      problem["line"] = where.row.line;
    }
    if (where.column) {
      problem["column"] = where.column;
      const field = where.row?.cells.get(where.column)?.field ?? where.sheet?.columns.get(where.column)?.field;
      if (field !== undefined) problem["cell"] = columnName(field) + (where.row ? where.row.row : 1);
      const text = where.row?.cells.get(where.column)?.text;
      if (text !== undefined) problem["value"] = text.length > 200 ? text.slice(0, 200) + "\u2026" : text;
    }
    this.problems.push({ ...problem, ...details });
  }

  read(table: Table, text: string): Sheet | null {
    const spec = table === "tasks" ? TASK_COLUMNS : LINK_COLUMNS;
    if (text.length > LIMITS.characters) {
      this.report("block", "TooLarge", { table }, { limit: LIMITS.characters, characters: text.length });
      return null;
    }
    const first = /^\ufeff?([^\r\n]*)/.exec(text)![1]!;
    const delimiter = first.includes(",") ? undefined : ([";", "\t"] as const).find(item => first.includes(item));
    if (delimiter) this.report("warn", "Delimiter", { table }, { delimiter });
    const parsed = parseCsv(text, delimiter);
    if ("error" in parsed) {
      const { line, record, field, reason } = parsed.error;
      this.report("block", "Malformed", { table }, { row: record, line, cell: columnName(field - 1) + record, reason });
      return null;
    }
    const records: CsvRecord[] = parsed.records;
    if (!records.length || records[0]!.fields.every(field => !field.trim())) {
      this.report("block", "MissingHeader", { table });
      return null;
    }
    if (records.length - 1 > LIMITS.rows) {
      this.report("block", "TooLarge", { table }, { limit: LIMITS.rows, rows: records.length - 1 });
      return null;
    }
    if (text.includes("\ufffd")) this.report("warn", "ReplacementCharacter", { table });
    const header = records[0]!.fields;
    const sheet: Sheet = { table, columns: new Map(), rows: [] };
    const ignored: number[] = [];
    header.forEach((raw, field) => {
      const normal = raw.trim().toLowerCase().replace(/[\s-]+/g, "_");
      const column = spec[normal];
      if (!normal) {
        if (records.some(record => record.fields[field]?.trim())) {
          this.report("warn", "IgnoredColumn", { table }, { header: raw, cell: columnName(field) + 1 });
        }
        ignored.push(field);
        return;
      }
      if (!column) {
        this.report(SCHEDULE_WORDS.test(normal) ? "block" : "warn", SCHEDULE_WORDS.test(normal) ? "UnsupportedColumn" : "IgnoredColumn",
          { table }, { header: raw, cell: columnName(field) + 1 });
        ignored.push(field);
        return;
      }
      if (sheet.columns.has(column.name)) {
        this.report("block", "DuplicateColumn", { table }, { header: raw, cell: columnName(field) + 1, column: column.name });
        return;
      }
      sheet.columns.set(column.name, { field, header: raw, minutes: column.minutes === true, computed: column.computed === true });
    });
    const required = table === "tasks" ? ["id"] : ["from", "to"];
    const missing = required.filter(name => !sheet.columns.has(name));
    for (const name of missing) this.report("block", "MissingColumn", { table }, { column: name });
    if (missing.length) return null;
    for (let index = 1; index < records.length; index++) {
      const record = records[index]!;
      if (record.fields.every(field => !field.trim())) continue;
      const row: Row = { row: index + 1, line: record.line, cells: new Map() };
      if (record.fields.length < header.length || record.fields.slice(header.length).some(field => field.trim())) {
        this.report("block", "RaggedRow", { table, row }, { fields: record.fields.length, expected: header.length });
        continue;
      }
      for (const [name, { field }] of sheet.columns) row.cells.set(name, { text: record.fields[field]!, field });
      sheet.rows.push(row);
    }
    return sheet;
  }

  run(files: CsvFiles): CsvPreview {
    const doc = this.doc;
    const tasks = files.tasks === undefined ? null : this.read("tasks", files.tasks);
    const links = files.links === undefined ? null : this.read("links", files.links);
    if (tasks && links && tasks.columns.has("predecessors")) {
      this.report("block", "ConflictingLinkSources", { table: "tasks", column: "predecessors", sheet: tasks });
    }
    const current = new Map(doc.tasks.map(task => [task.id, task]));
    const before = project(doc, this.zones);
    const schedule = "error" in before ? null : before;

    const present = new Map<string, Row>();
    if (tasks) {
      for (const row of tasks.rows) {
        const id = structured(row.cells.get("id")!.text);
        const at = { table: "tasks" as const, row, column: "id" };
        if (!id) this.report("block", "MissingId", at);
        else if (!ID.test(id)) {
          const original = doc.tasks.find(task => numericLike(id, task.id))?.id;
          this.report("block", "InvalidId", at, original ? { suggest: original } : {});
        } else if (present.has(id)) this.report("block", "DuplicateId", at, { id, first: present.get(id)!.row });
        else present.set(id, row);
      }
    }
    const absent = tasks ? doc.tasks.filter(task => !present.has(task.id)).map(task => task.id) : [];
    const removed = new Set(this.removeMissing ? absent : []);
    for (const [id, row] of present) {
      if (current.has(id)) continue;
      const original = absent.find(candidate => numericLike(id, candidate) || (candidate !== id && candidate.toLowerCase() === id.toLowerCase()));
      if (original) this.report("block", "ChangedId", { table: "tasks", row, column: "id" }, { id, original });
    }

    const drafts = new Map<string, Draft>();
    for (const task of doc.tasks) {
      if (!removed.has(task.id)) drafts.set(task.id, JSON.parse(JSON.stringify(task)) as Draft);
    }
    const explicit = new Map<string, "leaf" | "group" | "milestone" | null>();
    const parentRefs = new Map<string, string>();
    for (const [id, row] of present) {
      const draft: Draft = drafts.get(id) ?? { id, kind: "leaf", parent: null };
      drafts.set(id, draft);
      const cell = (name: string) => row.cells.get(name)?.text;
      const kind = cell("kind");
      if (kind !== undefined) {
        const value = structured(kind).toLowerCase();
        const mapped = value === "" ? null : value === "leaf" || value === "task" ? "leaf" : value === "milestone" ? "milestone"
          : value === "group" || value === "summary" ? "group" : undefined;
        if (mapped === undefined) this.report("block", "InvalidKind", { table: "tasks", row, column: "kind" });
        explicit.set(id, mapped ?? null);
      }
      const title = cell("title");
      if (title !== undefined) {
        const value = unprotect(title);
        if (!wellFormed(value)) this.report("block", "InvalidText", { table: "tasks", row, column: "title" });
        if (value === "") delete draft.title;
        else draft.title = value;
      }
      const key = cell("key");
      if (key !== undefined) {
        const value = structured(key);
        if (value === "") delete draft.key;
        else if (!ID.test(value)) this.report("block", "InvalidKey", { table: "tasks", row, column: "key" });
        else draft.key = value;
      }
      const parent = cell("parent");
      if (parent !== undefined) {
        const value = structured(parent);
        if (value === "") draft.parent = null;
        else parentRefs.set(id, value);
      } else if (!current.has(id)) draft.parent = null;
    }

    const byId = drafts;
    const byKey = new Map<string, string[]>();
    const byTitle = new Map<string, string[]>();
    for (const draft of drafts.values()) {
      if (draft.key !== undefined) byKey.set(draft.key, [...byKey.get(draft.key) ?? [], draft.id]);
      if (draft.title !== undefined) byTitle.set(draft.title, [...byTitle.get(draft.title) ?? [], draft.id]);
    }
    for (const [key, owners] of byKey) {
      if (owners.length > 1 || (byId.has(key) && owners[0] !== key)) {
        for (const owner of owners) {
          const row = present.get(owner);
          this.report("block", "DuplicateKey", row ? { table: "tasks", row, column: "key" } : {}, { key, task: owner });
        }
      }
    }
    const resolve = (text: string): string | { code: "MissingTask" | "Ambiguous"; details: Record<string, Json> } => {
      if (byId.has(text)) return text;
      const matches = byKey.get(text) ?? byTitle.get(text) ?? [];
      if (matches.length === 1) return matches[0]!;
      if (matches.length > 1) {
        return { code: "Ambiguous", details: { ref: text, choices: [...matches].sort(compare).map(id => {
          const draft = drafts.get(id)!;
          return { id, ...draft.key === undefined ? {} : { key: draft.key }, ...draft.title === undefined ? {} : { title: draft.title } };
        }) } };
      }
      const original = absent.find(candidate => numericLike(text, candidate));
      return { code: "MissingTask", details: { ref: text, ...original ? { suggest: original } : {} } };
    };

    const referenced = new Set<string>();
    for (const [id, text] of parentRefs) {
      const found = resolve(text);
      const row = present.get(id)!;
      if (typeof found === "string") {
        drafts.get(id)!.parent = found;
        referenced.add(found);
      } else {
        this.report("block", found.code === "MissingTask" ? "MissingParent" : found.code, { table: "tasks", row, column: "parent" }, found.details);
        drafts.get(id)!.parent = null;
      }
    }
    for (const [id, row] of present) {
      const draft = drafts.get(id)!;
      const old = current.get(id);
      const stated = explicit.get(id) ?? null;
      draft.kind = stated === "group" ? "group" : stated ? "leaf" : old && !removed.has(id) ? old.kind : referenced.has(id) ? "group" : "leaf";
      const durationColumn = tasks!.columns.get("duration");
      const floorColumn = tasks!.columns.get("start_no_earlier_than");
      const durationText = row.cells.get("duration")?.text;
      const floorText = row.cells.get("start_no_earlier_than")?.text;
      if (draft.kind === "group") {
        if (durationText !== undefined && structured(durationText)) {
          this.report("block", "InvalidDuration", { table: "tasks", row, column: "duration" }, { reason: "group" });
        }
        if (floorText !== undefined && structured(floorText)) {
          this.report("block", "InvalidFloor", { table: "tasks", row, column: "start_no_earlier_than" }, { reason: "group" });
        }
        delete draft.duration;
        delete draft.floor;
        continue;
      }
      if (durationText !== undefined) {
        const value = structured(durationText);
        const amount = value === "" ? (stated === "milestone" ? 0 : "required")
          : durationColumn!.minutes ? integer(value, false) : parseDuration(value, this.minutesPerDay);
        if (typeof amount === "number") draft.duration = amount;
        else this.report("block", "InvalidDuration", { table: "tasks", row, column: "duration" }, { reason: amount });
      } else if (old?.kind !== "leaf" || removed.has(id)) {
        if (stated === "milestone") draft.duration = 0;
        else this.report("block", "InvalidDuration", { table: "tasks", row, column: "duration", sheet: tasks! }, { reason: "required" });
      }
      if (stated === "milestone" && draft.duration !== undefined && draft.duration !== 0) {
        this.report("block", "InvalidDuration", { table: "tasks", row, column: "duration" }, { reason: "milestone" });
      }
      if (floorText !== undefined) {
        const value = structured(floorText);
        if (value === "") delete draft.floor;
        else {
          const found: Floor = floorColumn!.minutes ? ((amount: number | string) => typeof amount === "number"
            ? { floor: amount } : { reason: amount })(integer(value, false))
            : parseFloor(value, doc.calendar, this.zones, draft.duration === 0);
          if ("reason" in found) {
            this.report("block", "InvalidFloor", { table: "tasks", row, column: "start_no_earlier_than" }, { reason: found.reason });
          } else {
            draft.floor = found.floor;
            if (found.before) this.report("warn", "FloorBeforeStart", { table: "tasks", row, column: "start_no_earlier_than" });
          }
        }
      } else if (old?.kind !== "leaf" || removed.has(id)) delete draft.floor;
    }
    for (const draft of drafts.values()) {
      if (draft.parent !== null && !drafts.has(draft.parent)) {
        const row = present.get(draft.id);
        this.report("block", "MissingParent", row ? { table: "tasks", row, column: "parent" } : {}, { task: draft.id, parent: draft.parent });
        draft.parent = null;
      } else if (draft.parent !== null && drafts.get(draft.parent)!.kind !== "group") {
        const row = present.get(draft.id) ?? present.get(draft.parent);
        this.report("block", "ParentNotGroup", row ? { table: "tasks", row, column: present.has(draft.id) ? "parent" : "kind" } : {},
          { task: draft.id, parent: draft.parent });
        draft.parent = null;
      }
    }
    for (const draft of drafts.values()) {
      const seen = new Set<string>([draft.id]);
      for (let up = draft.parent; up !== null; up = drafts.get(up)!.parent) {
        if (seen.has(up)) {
          const row = present.get(draft.id);
          this.report("block", "InvalidOutline", row ? { table: "tasks", row, column: "parent" } : {}, { task: draft.id });
          draft.parent = null;
          break;
        }
        seen.add(up);
      }
    }

    const children = new Map<string | null, string[]>();
    const list = (parent: string | null) => children.get(parent) ?? children.set(parent, []).get(parent)!;
    for (const id of present.keys()) list(drafts.get(id)!.parent).push(id);
    const currentChildren = new Map<string | null, string[]>();
    for (const task of doc.tasks) {
      const siblings = currentChildren.get(task.parent) ?? currentChildren.set(task.parent, []).get(task.parent)!;
      siblings.push(task.id);
    }
    for (const task of doc.tasks) {
      if (present.has(task.id) || removed.has(task.id)) continue;
      const draft = drafts.get(task.id)!;
      const siblings = list(draft.parent);
      const old = currentChildren.get(task.parent)!;
      let index = 0;
      for (let i = old.indexOf(task.id) - 1; i >= 0; i--) {
        const at = siblings.indexOf(old[i]!);
        if (at >= 0) {
          index = at + 1;
          break;
        }
      }
      siblings.splice(index, 0, task.id);
    }
    const ordered: AuthoredTask[] = [];
    const visit = (parent: string | null) => {
      for (const id of children.get(parent) ?? []) {
        const draft = drafts.get(id)!;
        const task: Record<string, unknown> = { id, kind: draft.kind, parent: draft.parent };
        for (const field of ["duration", "floor", "key", "title", "external"] as const) {
          if (draft[field] !== undefined) task[field] = draft[field];
        }
        ordered.push(task as unknown as AuthoredTask);
        visit(id);
      }
    };
    visit(null);

    const origins = new Map<string, Origin>();
    const target = new Map<string, Link>();
    const pending: { origin: Origin; from: string; to: string; type: Link["type"]; lag: number; id?: string }[] = [];
    const linkAbsent: string[] = [];
    const linkRemoved = new Set<string>();
    const alive = (link: Link) => drafts.has(link.from) && drafts.has(link.to);
    if (links) {
      const seen = new Map<string, Row>();
      const listed = new Set<string>();
      const existing = new Map(doc.links.map(link => [link.id, link]));
      for (const row of links.rows) {
        const cell = (name: string) => row.cells.get(name)?.text;
        const at = (column: string) => ({ table: "links" as const, row, column });
        const idText = cell("id") === undefined ? "" : structured(cell("id")!);
        if (idText && !ID.test(idText)) {
          this.report("block", "InvalidId", at("id"));
          continue;
        }
        if (idText && seen.has(idText)) {
          this.report("block", "DuplicateLink", at("id"), { id: idText, first: seen.get(idText)!.row });
          continue;
        }
        if (idText) {
          seen.set(idText, row);
          listed.add(idText);
        }
        const old = idText ? existing.get(idText) : undefined;
        const ends: string[] = [];
        for (const end of ["from", "to"]) {
          const text = structured(cell(end)!);
          const found = text ? resolve(text) : { code: "MissingTask" as const, details: { ref: "" } };
          if (typeof found === "string") ends.push(found);
          else this.report("block", found.code, at(end), found.details);
        }
        const typeText = cell("type") === undefined ? "" : structured(cell("type")!).toUpperCase();
        const type = typeText === "" ? old?.type ?? "FS" : typeText;
        if (!["FS", "SS", "FF", "SF"].includes(type)) this.report("block", "InvalidType", at("type"));
        let lag: number | string = old?.lag ?? 0;
        if (cell("lag") !== undefined) {
          const value = structured(cell("lag")!);
          lag = value === "" ? 0 : links.columns.get("lag")!.minutes ? integer(value, true) : parseLag(value, this.minutesPerDay);
          if (typeof lag !== "number") this.report("block", "InvalidLag", at("lag"), { reason: lag });
        }
        if (ends.length !== 2 || typeof lag !== "number" || !["FS", "SS", "FF", "SF"].includes(type)) continue;
        const item = { origin: { table: "links" as const, row, column: "from" }, from: ends[0]!, to: ends[1]!,
          type: type as Link["type"], lag };
        pending.push(idText ? { ...item, id: idText } : item);
      }
      for (const link of doc.links) {
        if (listed.has(link.id)) continue;
        if (!alive(link) || this.removeMissing) linkRemoved.add(link.id);
        else {
          linkAbsent.push(link.id);
          target.set(link.id, link);
        }
      }
    } else {
      const predecessors = tasks?.columns.has("predecessors") ?? false;
      const incoming = new Map<string, Map<string, Link[]>>();
      for (const link of doc.links) {
        if (!alive(link)) linkRemoved.add(link.id);
        else if (predecessors && present.has(link.to)) {
          const byFrom = incoming.get(link.to) ?? incoming.set(link.to, new Map()).get(link.to)!;
          byFrom.set(link.from, [...byFrom.get(link.from) ?? [], link]);
        } else target.set(link.id, link);
      }
      if (predecessors) {
        for (const [to, row] of present) {
          const text = structured(row.cells.get("predecessors")!.text);
          const origin = { table: "tasks" as const, row, column: "predecessors" };
          const candidates = incoming.get(to) ?? new Map<string, Link[]>();
          for (const items of candidates.values()) items.sort((a, b) => compare(a.id, b.id));
          for (const entry of text.split(/[,;]/).map(part => part.trim()).filter(Boolean)) {
            const match = /^(.*?)\s+(FS|SS|FF|SF)(?:\s*([+-])\s*(\S.*))?$/i.exec(entry);
            const ref = match ? match[1]!.trim() : entry;
            const type = (match ? match[2]!.toUpperCase() : "FS") as Link["type"];
            let lag: number | string = 0;
            if (match?.[3]) {
              const amount = parseDuration(match[4]!, this.minutesPerDay);
              lag = typeof amount === "number" ? (amount === 0 ? 0 : (match[3] === "-" ? -1 : 1) * amount) : amount;
            }
            if (typeof lag !== "number") {
              this.report("block", "InvalidLag", origin, { entry, reason: lag });
              continue;
            }
            const found = resolve(ref);
            if (typeof found !== "string") {
              this.report("block", found.code, origin, { entry, ...found.details });
              continue;
            }
            const old = candidates.get(found)?.shift();
            if (old) {
              target.set(old.id, { id: old.id, from: found, to, type, lag });
              origins.set(old.id, origin);
            } else pending.push({ origin, from: found, to, type, lag });
          }
          for (const items of candidates.values()) for (const link of items) linkRemoved.add(link.id);
        }
      }
    }
    const used = new Set([...doc.links.map(link => link.id), ...target.keys(), ...pending.flatMap(item => item.id ? [item.id] : [])]);
    for (const item of pending) {
      let id = item.id;
      if (id === undefined) {
        id = item.from + "-" + item.to;
        for (let n = 2; used.has(id); n++) id = item.from + "-" + item.to + "-" + n;
        used.add(id);
      }
      target.set(id, { id, from: item.from, to: item.to, type: item.type, lag: item.lag });
      origins.set(id, item.origin);
      linkRemoved.delete(id);
    }
    for (const link of target.values()) {
      for (const end of [link.from, link.to]) {
        if (drafts.get(end)?.kind !== "group") continue;
        const origin = origins.get(link.id);
        const row = present.get(end);
        this.report("block", "GroupLink", origin ?? (row ? { table: "tasks", row, column: "kind" } : {}), { link: link.id, task: end });
      }
    }

    const next: PlanDoc = { ...doc, tasks: ordered, links: [...target.values()].sort((a, b) => compare(a.id, b.id)) };
    if (absent.length && !this.removeMissing) this.report("warn", "AbsentRows", { table: "tasks" }, { count: absent.length });
    if (linkAbsent.length) this.report("warn", "AbsentRows", { table: "links" }, { count: linkAbsent.length });

    if (tasks && schedule) this.computed(tasks, present, doc, schedule);

    let after: PlanSchedule | null = null;
    let edit: (Edit & { op: "applyPatch" }) | null = null;
    let changes: ChangeSet | null = null;
    if (!this.blocked()) {
      const result = project(next, this.zones);
      if ("error" in result) this.diagnose(result as unknown as Record<string, Json>, origins, drafts);
      else {
        after = result;
        const base = digest(doc);
        const candidate = { op: "applyPatch" as const, base, edits: transition(doc, next, this.zones) };
        const applied = applyEdits(doc, [candidate], this.zones);
        if (!applied.ok) this.report("block", "Rejected", {}, { rejection: applied as unknown as Json });
        else {
          if (digest(applied.value.state) !== digest(next)) throw new Error("import transition did not reach its target");
          edit = candidate;
          changes = applied.value.changes;
        }
      }
    }
    const blocked = this.blocked();
    return {
      base: digest(doc),
      digest: blocked ? null : digest(next),
      blocked,
      removeMissing: this.removeMissing,
      tasks: this.taskDiff(doc, next, this.removeMissing ? [] : absent),
      links: this.linkDiff(doc, next, linkAbsent),
      outline: authoredChanges(doc, next).filter(change => change.entity === "outline")
        .map(change => ({ parent: change.id === "" ? null : change.id, before: change.before, after: change.after })),
      finish: blocked || !after ? null : changes?.finish ?? null,
      critical: blocked || !changes ? null : changes.critical ?? null,
      problems: this.problems,
      edit: blocked ? null : edit,
    };
  }

  computed(sheet: Sheet, present: Map<string, Row>, doc: PlanDoc, schedule: PlanSchedule) {
    const names = [...sheet.columns.entries()].filter(([, column]) => column.computed).map(([name]) => name);
    if (!names.length) return;
    const values = computedValues(doc, schedule);
    for (const [id, row] of present) {
      const known = values.get(id);
      if (!known) continue;
      for (const name of names) {
        const text = structured(row.cells.get(name)!.text);
        if (text !== (known[name] ?? "")) this.report("warn", "ComputedIgnored", { table: "tasks", row, column: name }, { expected: known[name] ?? "" });
      }
    }
  }

  diagnose(diagnostic: Record<string, Json>, origins: Map<string, Origin>, drafts: Map<string, Draft>) {
    const { error, ...details } = diagnostic;
    const code = String(error);
    if (code === "Cycle") {
      const tasks = (details["tasks"] as string[]).map(id => {
        const draft = drafts.get(id);
        return draft?.title === undefined ? { id } : { id, title: draft.title };
      });
      const rows = (details["links"] as string[]).flatMap(id => {
        const origin = origins.get(id);
        return origin ? [{ link: id, table: origin.table, row: origin.row.row, column: origin.column }] : [{ link: id }];
      });
      this.report("block", "Cycle", {}, { tasks, links: details["links"]!, rows });
      return;
    }
    this.report("block", HINTS[code] ? code : "Rejected", {}, { diagnostic: { error: code, ...details } });
  }

  taskDiff(doc: PlanDoc, next: PlanDoc, absent: string[]): ListDiff {
    const before = new Map(doc.tasks.map(task => [task.id, task]));
    const after = new Map(next.tasks.map(task => [task.id, task]));
    const change: ListDiff["change"] = [];
    for (const task of next.tasks) {
      const old = before.get(task.id);
      if (!old) continue;
      const fields: Record<string, [Json, Json]> = {};
      for (const field of ["kind", "parent", "duration", "floor", "key", "title"] as const) {
        const x = (old[field] ?? null) as Json;
        const y = (task[field] ?? null) as Json;
        if (canonical(x) !== canonical(y)) fields[field] = [x, y];
      }
      if (Object.keys(fields).length) change.push({ id: task.id, fields });
    }
    return {
      add: next.tasks.filter(task => !before.has(task.id)).map(task => task.id),
      change,
      remove: doc.tasks.filter(task => !after.has(task.id)).map(task => task.id),
      absent,
    };
  }

  linkDiff(doc: PlanDoc, next: PlanDoc, absent: string[]): ListDiff {
    const before = new Map(doc.links.map(link => [link.id, link]));
    const after = new Map(next.links.map(link => [link.id, link]));
    const change: ListDiff["change"] = [];
    for (const link of next.links) {
      const old = before.get(link.id);
      if (!old) continue;
      const fields: Record<string, [Json, Json]> = {};
      for (const field of ["from", "to", "type", "lag"] as const) if (old[field] !== link[field]) fields[field] = [old[field], link[field]];
      if (Object.keys(fields).length) change.push({ id: link.id, fields });
    }
    return {
      add: next.links.filter(link => !before.has(link.id)).map(link => link.id),
      change,
      remove: doc.links.filter(link => !after.has(link.id)).map(link => link.id),
      absent,
    };
  }
}

function computedValues(doc: PlanDoc, schedule: PlanSchedule): Map<string, Record<string, string>> {
  const mpd = doc.calendar.minutesPerDay;
  const critical = new Set(schedule.criticalTasks);
  const values = new Map<string, Record<string, string>>();
  for (const row of schedule.rows) {
    const [id, es, ef, ls, lf, total, free, , times] = row;
    values.set(id, {
      early_start: times[0], early_finish: times[1], late_start: times[2], late_finish: times[3],
      total_float: formatDuration(total, mpd), free_float: formatDuration(free, mpd), critical: critical.has(id) ? "yes" : "no",
      es_minutes: String(es), ef_minutes: String(ef), ls_minutes: String(ls), lf_minutes: String(lf),
      total_float_minutes: String(total), free_float_minutes: String(free),
    });
  }
  for (const row of schedule.groups) {
    const [id, es, ef, ls, lf, , , , times] = row;
    values.set(id, {
      early_start: times[0], early_finish: times[1], late_start: times[2], late_finish: times[3],
      total_float: "", free_float: "", critical: "",
      es_minutes: String(es), ef_minutes: String(ef), ls_minutes: String(ls), lf_minutes: String(lf),
      total_float_minutes: "", free_float_minutes: "",
    });
  }
  return values;
}

function invalid(reason: string): Failure {
  return new EditError("InvalidRequest", { reason }).failure();
}

function checkFiles(files: unknown, options: unknown): string | null {
  if (!files || typeof files !== "object" || Array.isArray(files)) return "files";
  const record = files as Record<string, unknown>;
  if (Object.keys(record).some(key => key !== "tasks" && key !== "links")) return "files";
  if (record["tasks"] === undefined && record["links"] === undefined) return "files";
  if (["tasks", "links"].some(key => record[key] !== undefined && typeof record[key] !== "string")) return "files";
  if (!options || typeof options !== "object" || Array.isArray(options)) return "options";
  const value = (options as Record<string, unknown>)["removeMissing"];
  if (value !== undefined && typeof value !== "boolean") return "removeMissing";
  return null;
}

export function previewCsv(doc: PlanDoc, files: CsvFiles, zones: ZoneRules, options: CsvOptions = {}): Outcome<CsvPreview> {
  const problem = checkFiles(files, options);
  if (problem) return invalid(problem);
  return { ok: true, value: new Importer(doc, zones, options).run(files) };
}

export function importCsv(doc: PlanDoc, files: CsvFiles, zones: ZoneRules, options: CsvOptions & { diffLimit?: number } = {}):
  Outcome<{ state: PlanDoc; changes: ChangeSet; problems: Problem[] }> {
  const { diffLimit, ...rest } = options;
  const preview = previewCsv(doc, files, zones, rest);
  if (!preview.ok) return preview;
  const { blocked, problems, edit } = preview.value;
  if (blocked || !edit) {
    return new EditError("ImportBlocked", { problems: problems.filter(item => item["severity"] === "block") }).failure();
  }
  const applied = applyEdits(doc, [edit], zones, diffLimit === undefined ? {} : { diffLimit });
  if (!applied.ok) return applied;
  return { ok: true, value: { ...applied.value, problems } };
}

export function exportCsv(doc: PlanDoc, zones: ZoneRules, options: { bom?: boolean } = {}): Outcome<CsvExport> {
  if (options.bom !== undefined && typeof options.bom !== "boolean") return invalid("bom");
  const schedule = project(doc, zones);
  if ("error" in schedule) {
    const { error, ...details } = schedule;
    return new EditError(error, details).failure();
  }
  const mpd = doc.calendar.minutesPerDay;
  const values = computedValues(doc, schedule);
  const warnings: Problem[] = [];
  const protectedCells: { table: Table; cells: string[] }[] = [{ table: "tasks", cells: [] }, { table: "links", cells: [] }];
  const sheet = (table: Table, header: string[], rows: string[][]) => [header, ...rows.map((row, r) => row.map((text, c) => {
    const safe = protect(text);
    if (safe !== text) protectedCells[table === "tasks" ? 0 : 1]!.cells.push(columnName(c) + (r + 2));
    return safe;
  }))];
  const incoming = new Map<string, Link[]>();
  for (const link of doc.links) incoming.set(link.to, [...incoming.get(link.to) ?? [], link]);
  const crlf: string[] = [];
  const taskRows = doc.tasks.map(task => {
    const computed = values.get(task.id) ?? {};
    if (task.title?.includes("\r")) crlf.push(task.id);
    const kind = task.kind === "group" ? "group" : task.duration === 0 ? "milestone" : "task";
    const predecessors = (incoming.get(task.id) ?? []).sort((a, b) => compare(a.id, b.id)).map(link =>
      link.type === "FS" && link.lag === 0 ? link.from
        : link.from + " " + link.type + (link.lag === 0 ? "" : formatLag(link.lag, mpd))).join(", ");
    return [task.id, task.key ?? "", task.title ?? "", kind, task.parent ?? "",
      task.duration === undefined ? "" : formatDuration(task.duration, mpd),
      task.floor === undefined ? "" : formatDuration(task.floor, mpd), predecessors,
      ...["early_start", "early_finish", "late_start", "late_finish", "total_float", "free_float", "critical"].map(name => computed[name] ?? "")];
  });
  const critical = new Set(schedule.criticalLinks);
  const linkRows = doc.links.map(link => [link.id, link.from, link.to, link.type, formatDuration(link.lag, mpd), critical.has(link.id) ? "yes" : "no"]);
  const tasks = writeCsv(sheet("tasks", ["id", "key", "title", "kind", "parent", "duration", "start_no_earlier_than", "predecessors",
    "early_start", "early_finish", "late_start", "late_finish", "total_float", "free_float", "critical"], taskRows), options.bom);
  const links = writeCsv(sheet("links", ["id", "from", "to", "type", "lag", "critical"], linkRows), options.bom);
  for (const { table, cells } of protectedCells) {
    if (cells.length) warnings.push({ severity: "warn", code: "Protected", message: HINTS["Protected"]!, table, count: cells.length, cells: cells.slice(0, 20) });
  }
  if (crlf.length) warnings.push({ severity: "warn", code: "LineBreakNormalized", message: HINTS["LineBreakNormalized"]!, table: "tasks", tasks: crlf });
  return { ok: true, value: { tasks, links, warnings } };
}
