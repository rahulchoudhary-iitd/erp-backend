/**
 * Date helpers working on plain "YYYY-MM-DD" strings (calendar days) and
 * "HH:mm" strings (wall-clock times). Calendar days are timezone-free by design:
 * a holiday on 2026-01-26 is the 26th regardless of where the server runs.
 */
export const pad = (n: number) => String(n).padStart(2, '0');

export const ymd = (y: number, m: number, d: number) => `${y}-${pad(m)}-${pad(d)}`;

export function parseYmd(s: string): { y: number; m: number; d: number } {
  const [y, m, d] = s.split('-').map(Number);
  return { y, m, d };
}

export function daysInMonth(y: number, m: number): number {
  return new Date(Date.UTC(y, m, 0)).getUTCDate();
}

/** 0 = Sunday ... 6 = Saturday */
export function weekdayOf(s: string): number {
  const { y, m, d } = parseYmd(s);
  return new Date(Date.UTC(y, m - 1, d)).getUTCDay();
}

/** 1-based occurrence of this weekday within its month (the "2nd Saturday" => 2). */
export function weekdayOccurrence(s: string): number {
  return Math.floor((parseYmd(s).d - 1) / 7) + 1;
}

export function addDays(s: string, n: number): string {
  const { y, m, d } = parseYmd(s);
  const dt = new Date(Date.UTC(y, m - 1, d + n));
  return ymd(dt.getUTCFullYear(), dt.getUTCMonth() + 1, dt.getUTCDate());
}

export function eachDay(from: string, to: string): string[] {
  const out: string[] = [];
  for (let c = from; c <= to; c = addDays(c, 1)) out.push(c);
  return out;
}

export function monthRange(y: number, m: number): { from: string; to: string } {
  return { from: ymd(y, m, 1), to: ymd(y, m, daysInMonth(y, m)) };
}

export function hmToMinutes(hm: string): number {
  const [h, m] = hm.split(':').map(Number);
  return h * 60 + (m || 0);
}

export function minutesToHm(min: number): string {
  return `${pad(Math.floor(min / 60))}:${pad(min % 60)}`;
}

/** Converts an instant into the wall-clock date/time of an IANA timezone. */
export function toZoned(date: Date, timeZone: string): { date: string; minutes: number; seconds: number } {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  }).formatToParts(date);
  const g = (t: string) => Number(parts.find((p) => p.type === t)!.value);
  return { date: ymd(g('year'), g('month'), g('day')), minutes: g('hour') * 60 + g('minute'), seconds: g('second') };
}

/** Interprets a naive wall-clock "YYYY-MM-DD HH:mm:ss" as being in `timeZone`, returning the true instant. */
export function zonedToInstant(local: string, timeZone: string): Date {
  const m = local.match(/^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?/);
  if (!m) throw new Error(`Bad local datetime "${local}"`);
  const [, y, mo, d, h, mi, s] = m;
  const asUtc = Date.UTC(+y, +mo - 1, +d, +h, +mi, +(s || 0));
  // Find the offset of the zone at that moment (two-pass handles DST edges).
  let guess = asUtc;
  for (let i = 0; i < 2; i++) {
    const z = toZoned(new Date(guess), timeZone);
    const zp = parseYmd(z.date);
    const zonedAsUtc = Date.UTC(zp.y, zp.m - 1, zp.d, 0, 0, 0) + z.minutes * 60000 + z.seconds * 1000;
    guess = guess - (zonedAsUtc - asUtc);
  }
  return new Date(guess);
}

export const todayIn = (timeZone: string) => toZoned(new Date(), timeZone).date;
