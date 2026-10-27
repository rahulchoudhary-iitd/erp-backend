import { toZoned } from '../common/utils/dates';

/**
 * Time-tracker rules tied to attendance, as pure functions:
 * - a person's tracked time only counts inside their attendance window of each day - first in to last out;
 * - a timer still running when a day is over is paused at that day's last out, and stays paused (no auto-resume).
 * Today has no "last out" yet, so it counts from the first in up to now; once the day is over it is clipped to the last out.
 * People whose attendance is not tracked (or enterprises without the attendance module) keep raw timer time.
 */
export interface WorkWindow {
  /** false = attendance does not apply to this person: count raw timer time */
  tracked: boolean;
  /** local date -> [first in, last out] in epoch ms (punches and approved regularisations) */
  days: Map<string, [number, number]>;
  today: string;
  now: number;
  tz: string;
}

type Ev = { type: string; time: Date | string };

/** A forgotten running timer of someone without attendance is capped so it cannot silently book a whole weekend. */
export const MAX_OPEN_HOURS = 12;

export function intervalsOf(events: Ev[], now = Date.now(), capHours: number = MAX_OPEN_HOURS): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  let open: number | null = null;
  for (const e of events) {
    const t = new Date(e.time).getTime();
    if (e.type === 'start' || e.type === 'resume') open = t;
    else if ((e.type === 'hold' || e.type === 'complete') && open !== null) {
      out.push([open, t]);
      open = null;
    }
  }
  if (open !== null) out.push([open, Math.min(now, open + capHours * 3600_000)]);
  return out;
}

const nextMidnight = (ms: number, tz: string) => {
  const z = toZoned(new Date(ms), tz);
  return ms + ((24 * 60 - z.minutes) * 60 - z.seconds) * 1000;
};

/** Cuts an interval at local midnights so each piece belongs to one calendar day. */
export function splitByDay(s: number, e: number, tz: string): Array<{ date: string; s: number; e: number }> {
  const out: Array<{ date: string; s: number; e: number }> = [];
  for (let cur = s; cur < e; ) {
    const next = Math.min(e, nextMidnight(cur, tz));
    out.push({ date: toZoned(new Date(cur), tz).date, s: cur, e: next });
    cur = next;
  }
  return out;
}

/** The parts of the timer's intervals that count, per day. */
export function countedPieces(events: Ev[], w: WorkWindow): Array<{ date: string; s: number; e: number }> {
  const pieces = intervalsOf(events, w.now, w.tracked ? Infinity : MAX_OPEN_HOURS).flatMap(([s, e]) => splitByDay(s, e, w.tz));
  if (!w.tracked) return pieces;
  const out: Array<{ date: string; s: number; e: number }> = [];
  for (const p of pieces) {
    const win = w.days.get(p.date);
    if (!win) continue; // no attendance that day: nothing counts
    const end = p.date === w.today ? w.now : win[1];
    const s = Math.max(p.s, win[0]);
    const e = Math.min(p.e, end);
    if (e > s) out.push({ date: p.date, s, e });
  }
  return out;
}

export const countedSeconds = (events: Ev[], w: WorkWindow) => Math.round(countedPieces(events, w).reduce((a, p) => a + (p.e - p.s), 0) / 1000);
export const countedMinutes = (events: Ev[], w: WorkWindow) => Math.round(countedSeconds(events, w) / 60);

const openSince = (events: Ev[]) => {
  let open: number | null = null;
  for (const e of events) {
    if (e.type === 'start' || e.type === 'resume') open = new Date(e.time).getTime();
    else if (e.type === 'hold' || e.type === 'complete') open = null;
  }
  return open;
};

/** Is a running timer adding time right now? (No punch-in yet today = not counting.) */
export function countingNow(events: Ev[], w: WorkWindow): boolean {
  const open = openSince(events);
  if (open === null) return false;
  if (!w.tracked) return w.now < open + MAX_OPEN_HOURS * 3600_000;
  const win = w.days.get(w.today);
  return !!win && w.now >= win[0];
}

/**
 * When a running timer must be paused: at the last out of the day its current run started on, once that day is over.
 * null = leave it running (today still in progress, or attendance does not apply). A run started after the last out
 * (or on a day without attendance) is paused where it started, so it adds nothing.
 */
export function autoHoldAt(events: Ev[], w: WorkWindow): number | null {
  const open = openSince(events);
  if (open === null || !w.tracked) return null;
  const day = toZoned(new Date(open), w.tz).date;
  if (day >= w.today) return null;
  const win = w.days.get(day);
  return win ? Math.max(open, win[1]) : open;
}
