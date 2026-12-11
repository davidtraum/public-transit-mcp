import { UserFacingError } from "./errors";

/** All user-facing times are interpreted and shown in German local time. */
export const TIME_ZONE = "Europe/Berlin";

const MINUTE = 60_000;

const partsFormatter = new Intl.DateTimeFormat("en-US", {
  timeZone: TIME_ZONE,
  hourCycle: "h23",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  weekday: "short",
});

interface LocalParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
  weekday: string;
}

export function localParts(date: Date): LocalParts {
  const parts: Record<string, string> = {};
  for (const p of partsFormatter.formatToParts(date)) parts[p.type] = p.value;
  return {
    year: Number(parts.year),
    month: Number(parts.month),
    day: Number(parts.day),
    hour: Number(parts.hour) % 24,
    minute: Number(parts.minute),
    second: Number(parts.second),
    weekday: parts.weekday ?? "",
  };
}

/** Offset of German local time to UTC at the given instant, in minutes (60 or 120). */
function offsetMinutes(date: Date): number {
  const p = localParts(date);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  return Math.round((asUtc - Math.floor(date.getTime() / 1000) * 1000) / MINUTE);
}

/** Converts a German local wall-clock time to an absolute Date. */
export function localToDate(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  second = 0,
): Date {
  const naiveUtc = Date.UTC(year, month - 1, day, hour, minute, second);
  const first = naiveUtc - offsetMinutes(new Date(naiveUtc)) * MINUTE;
  const second_ = naiveUtc - offsetMinutes(new Date(first)) * MINUTE;
  return new Date(second_);
}

/**
 * Parses a user supplied time.
 *
 * Accepted: empty/"now"/"jetzt", "HH:mm" (today, or tomorrow if that time is
 * more than 6 hours ago), "+30"/"in 30 min", "YYYY-MM-DD", "YYYY-MM-DDTHH:mm"
 * (German local time) and full ISO 8601 timestamps with offset.
 */
export function parseTimeInput(input: string | undefined, now: Date = new Date()): Date {
  const value = input?.trim().toLowerCase() ?? "";
  if (value === "" || ["now", "jetzt", "sofort", "heute"].includes(value)) return now;

  const relative = /^(?:\+|in\s+)(\d{1,4})\s*(?:m|min|mins|minute|minutes|minuten)?$/.exec(value);
  if (relative) return new Date(now.getTime() + Number(relative[1]) * MINUTE);

  const clock = /^(\d{1,2})[:.h](\d{2})(?:\s*uhr)?$/.exec(value);
  if (clock) {
    const hour = Number(clock[1]);
    const minute = Number(clock[2]);
    if (hour > 23 || minute > 59) throw invalidTime(input);
    const today = localParts(now);
    let date = localToDate(today.year, today.month, today.day, hour, minute);
    if (date.getTime() < now.getTime() - 6 * 60 * MINUTE) {
      const tomorrow = localParts(new Date(date.getTime() + 24 * 60 * MINUTE));
      date = localToDate(tomorrow.year, tomorrow.month, tomorrow.day, hour, minute);
    }
    return date;
  }

  const local = /^(\d{4})-(\d{2})-(\d{2})(?:[t ](\d{1,2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?)?$/.exec(value);
  if (local) {
    const [, y, mo, d, h = "0", mi = "0", s = "0"] = local;
    return localToDate(Number(y), Number(mo), Number(d), Number(h), Number(mi), Number(s));
  }

  const parsed = Date.parse(input ?? "");
  if (Number.isNaN(parsed)) throw invalidTime(input);
  return new Date(parsed);
}

function invalidTime(input: string | undefined): UserFacingError {
  return new UserFacingError(
    `Ungültige Zeitangabe "${input}". Erlaubt: "jetzt", "HH:mm", "+30", "YYYY-MM-DDTHH:mm" (deutsche Ortszeit) oder ISO 8601 mit Zeitzone.`,
  );
}

const pad = (n: number) => String(n).padStart(2, "0");

/** "16:42" in German local time. */
export function formatClock(value: string | Date): string {
  const p = localParts(new Date(value));
  return `${pad(p.hour)}:${pad(p.minute)}`;
}

/** "2026-12-11 16:42" in German local time. */
export function formatDateTime(value: string | Date): string {
  const p = localParts(new Date(value));
  return `${p.year}-${pad(p.month)}-${pad(p.day)} ${pad(p.hour)}:${pad(p.minute)}`;
}

/** "Fr 2026-12-11 16:42 (Europe/Berlin)" */
export function describeNow(now: Date = new Date()): string {
  return `${localParts(now).weekday} ${formatDateTime(now)} (${TIME_ZONE})`;
}

/**
 * Compact time relative to a reference day: "16:42" if on the same local day,
 * otherwise "12.12. 00:15".
 */
export function formatTimeRelative(value: string | Date, reference: Date): string {
  const p = localParts(new Date(value));
  const r = localParts(reference);
  const clock = `${pad(p.hour)}:${pad(p.minute)}`;
  if (p.year === r.year && p.month === r.month && p.day === r.day) return clock;
  return `${pad(p.day)}.${pad(p.month)}. ${clock}`;
}

export function minutesBetween(from: string | Date, to: string | Date): number {
  return Math.round((new Date(to).getTime() - new Date(from).getTime()) / MINUTE);
}

export function addMinutes(date: Date, minutes: number): Date {
  return new Date(date.getTime() + minutes * MINUTE);
}

/** ISO 8601 in UTC without milliseconds, as expected by most APIs. */
export function toApiTime(date: Date): string {
  return date.toISOString().replace(/\.\d{3}Z$/, "Z");
}

export function formatDuration(minutes: number): string {
  if (minutes < 60) return `${minutes} min`;
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return m === 0 ? `${h} h` : `${h} h ${m} min`;
}
