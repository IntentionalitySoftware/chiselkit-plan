export type Day = readonly (readonly [begin: number, end: number])[];

export interface Calendar {
  readonly zone: string;
  readonly start: string;
  readonly until: string;
  readonly minutesPerDay: number;
  readonly week: readonly Day[];
  readonly overrides: Readonly<Record<string, Day>>;
}

export interface Task {
  readonly id: string;
  readonly duration: number;
  readonly floor?: number;
}

export interface Link {
  readonly id: string;
  readonly from: string;
  readonly to: string;
  readonly type: "FS" | "SS" | "FF" | "SF";
  readonly lag: number;
}

export interface Plan {
  readonly version: 1;
  readonly calendar: Calendar;
  readonly tasks: readonly Task[];
  readonly links: readonly Link[];
}

export type ZoneRule = (localMinute: number) => number | "missing" | "ambiguous" | "unsupported";
export type ZoneRules = ReadonlyMap<string, ZoneRule>;

export type Row = [
  id: string, es: number, ef: number, ls: number, lf: number,
  totalFloat: number, freeFloat: number, drivers: string[],
  times: [es: string, ef: string, ls: string, lf: string],
];

export interface Schedule {
  finish: [minute: number, time: string];
  criticalTasks: string[];
  criticalLinks: string[];
  rows: Row[];
}

export type Diagnostic =
  | { error: "InvalidCalendar"; field: keyof Calendar }
  | { error: "InvalidWallTime"; local: string; reason: "missing" | "ambiguous" | "transition" }
  | { error: "NoWork" | "MinuteOverflow" }
  | { error: "DuplicateTask" | "DuplicateLink" | "InvalidTask" | "InvalidLink"; id: string }
  | { error: "MissingTask"; link: string; task: string }
  | { error: "Cycle"; tasks: string[]; links: string[] }
  | { error: "WindowExceeded"; needed: number; available: number };

export class Rejection extends Error {
  readonly diagnostic: Diagnostic;

  constructor(diagnostic: Diagnostic) {
    super(diagnostic.error);
    this.diagnostic = diagnostic;
  }
}
