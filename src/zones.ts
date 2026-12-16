import type { ZoneRule, ZoneRules } from "./types.ts";

function sunday(year: number, month: number, onOrAfter: number): number {
  const day = Date.UTC(year, month - 1, onOrAfter);
  const daysUntilSunday = (7 - new Date(day).getUTCDay()) % 7;
  return day / 60_000 + daysUntilSunday * 1440;
}

const chicago: ZoneRule = local => {
  const year = new Date(local * 60_000).getUTCFullYear();
  if (year < 2007) return "unsupported";
  const spring = sunday(year, 3, 8) + 120;
  const fall = sunday(year, 11, 1) + 60;
  if (local < spring || local >= fall + 60) return -360;
  if (local < spring + 60) return "missing";
  if (local >= fall) return "ambiguous";
  return -300;
};

export function modernZones(): ZoneRules {
  return new Map<string, ZoneRule>([
    ["UTC", () => 0],
    ["America/Chicago", chicago],
  ]);
}
