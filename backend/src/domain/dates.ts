import { config } from "../config.js";
import { DomainError } from "./errors.js";

const dayFormat = new Intl.DateTimeFormat("en-CA", { timeZone: config.timeZone, year: "numeric", month: "2-digit", day: "2-digit" });
const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

/** Calendar day in India for an instant, as YYYY-MM-DD. */
export const dayOf = (at: Date): string => dayFormat.format(at);
export const today = (): string => dayOf(new Date());

export function addDays(day: string, n: number): string {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

/** Inclusive day count. */
export const daysBetween = (start: string, end: string): number =>
  Math.round((Date.parse(end) - Date.parse(start)) / 86_400_000) + 1;

/** True for a real calendar day. "2026-02-30" is rejected. */
export function isDay(s: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

/** A time without an offset is read as India time. A bare day means noon. */
export function parseInstant(s: string): Date {
  const value = s.trim();
  let iso = value;
  if (isDay(value)) iso = `${value}T12:00:00+05:30`;
  else if (!/(Z|[+-]\d{2}:?\d{2})$/i.test(value)) iso = `${value}+05:30`;
  const d = new Date(iso);
  if (!isDay(value.slice(0, 10)) || Number.isNaN(d.getTime())) {
    throw new DomainError(400, `"${s}" is not a valid date or time. Use 2026-12-30 or 2026-12-30T13:15:00+05:30.`);
  }
  return d;
}

/** A cycle is labelled by the month it starts in, e.g. 2026-12. */
export const labelFor = (startDate: string): string => startDate.slice(0, 7);

/** Accepts 2026-12, "Dec 2026" or "December 2026". */
export function parseLabel(s: string): string {
  const value = s.trim().toLowerCase();
  if (/^\d{4}-(0[1-9]|1[0-2])$/.test(value)) return value;
  const m = /^([a-z]{3,9})[\s,-]+(\d{4})$/.exec(value);
  const month = m ? MONTHS.indexOf(m[1]!.slice(0, 3)) : -1;
  if (m && month >= 0) return `${m[2]}-${String(month + 1).padStart(2, "0")}`;
  throw new DomainError(400, `"${s}" is not a cycle label. Use the month the cycle starts in, such as 2026-12 or Dec 2026.`);
}
