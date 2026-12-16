import { Rejection, type Calendar, type Day, type ZoneRule, type ZoneRules } from "./types.ts";

const DAY = 1440;

function invalid(field: keyof Calendar): never {
  throw new Rejection({ error: "InvalidCalendar", field });
}

function iso(local: number): string {
  return new Date(local * 60_000).toISOString().slice(0, 16);
}

function parse(value: string, field: "start" | "until" | "overrides"): number {
  if (typeof value !== "string" || value.startsWith("0000")) invalid(field);
  const text = field === "start" ? value : `${value}T00:00`;
  if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d$/.test(text)) invalid(field);
  const local = Date.parse(`${text}:00Z`) / 60_000;
  if (!Number.isSafeInteger(local) || iso(local) !== text) invalid(field);
  return local;
}

function validate(day: Day, field: "overrides" | "week") {
  if (!Array.isArray(day)) invalid(field);
  let previous = 0;
  for (const shift of day) {
    if (!Array.isArray(shift) || shift.length !== 2) invalid(field);
    const [begin, end] = shift;
    if (!Number.isSafeInteger(begin) || !Number.isSafeInteger(end)
      || begin < previous || end <= begin || end > DAY) invalid(field);
    previous = end;
  }
}

function offsetAt(rule: ZoneRule, local: number): number {
  const offset = rule(local);
  if (offset === "unsupported") invalid("zone");
  if (typeof offset !== "number") {
    throw new Rejection({ error: "InvalidWallTime", local: iso(local), reason: offset });
  }
  return offset;
}

function formatOffset(offset: number): string {
  const minutes = Math.abs(offset);
  const hours = String(Math.floor(minutes / 60)).padStart(2, "0");
  return `${offset < 0 ? "-" : "+"}${hours}:${String(minutes % 60).padStart(2, "0")}`;
}

interface Interval {
  workEnd: number;
  localEnd: number;
  offset: number;
}

export function indexCalendar(calendar: Calendar, zones: ZoneRules) {
  const rule = zones.get(calendar.zone);
  if (!rule) invalid("zone");
  const start = parse(calendar.start, "start");
  const first = Math.floor(start / DAY) * DAY;
  const stop = parse(calendar.until, "until");
  if (first >= stop) invalid("until");
  const { week, minutesPerDay, overrides } = calendar;
  if (!Number.isSafeInteger(minutesPerDay) || minutesPerDay <= 0) invalid("minutesPerDay");
  if (!Array.isArray(week) || week.length !== 7) invalid("week");
  for (const day of week) validate(day, "week");
  if (!overrides || typeof overrides !== "object" || Array.isArray(overrides)) invalid("overrides");
  const replacements = new Map<number, Day>();
  for (const key of Object.keys(overrides).sort()) {
    const date = parse(key, "overrides");
    if (date < first || date >= stop) invalid("overrides");
    validate(overrides[key], "overrides");
    replacements.set(date, overrides[key]);
  }

  offsetAt(rule, start);
  const intervals: Interval[] = [];
  let available = 0;
  for (let day = first; day < stop; day += DAY) {
    const weekday = (new Date(day * 60_000).getUTCDay() + 6) % 7;
    const shifts = replacements.get(day) ?? week[weekday];
    for (const [begin, end] of shifts) {
      const left = day + begin;
      const right = day + end;
      const offset = offsetAt(rule, left);
      if (offset !== offsetAt(rule, right)) {
        throw new Rejection({ error: "InvalidWallTime", local: iso(left), reason: "transition" });
      }
      if (right <= start) continue;
      available += right - Math.max(left, start);
      intervals.push({ workEnd: available, localEnd: right, offset });
    }
  }
  if (!available) throw new Rejection({ error: "NoWork" });

  function stamp(work: number, opening: boolean): string {
    const slot = opening || work === 0 ? work : work - 1;
    let low = 0;
    let high = intervals.length;
    while (low < high) {
      const mid = Math.floor((low + high) / 2);
      if (intervals[mid].workEnd <= slot) low = mid + 1;
      else high = mid;
    }
    const { localEnd, workEnd, offset } = intervals[low];
    return iso(localEnd - (workEnd - work)) + formatOffset(offset);
  }

  return { available, stamp, intervals };
}
