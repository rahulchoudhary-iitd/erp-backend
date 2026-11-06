import { addDays, eachDay, hmToMinutes, weekdayOccurrence, weekdayOf } from '../../common/utils/dates';

/**
 * Pure attendance grading. No database, no clock: everything arrives as arguments, so the rules are easy to
 * reason about and to unit-test. The service layer gathers the inputs.
 */
export interface ShiftRules {
  startTime: string;
  endTime: string;
  weeklyOffs: Array<{ weekday: number; weeks: number[] }>;
  lateToleranceMinutes: number;
  earlyExitToleranceMinutes: number;
  graceBudgetPerMonth: number;
  slabs: Array<{ upToMinutes: number | null; fraction: number; graceEligible: boolean }>;
  singlePunch: 'absent' | 'half' | 'present';
  minPunchGapMinutes: number;
}

export type DayStatus =
  | 'present'
  | 'grace' // minor shortfall forgiven from the monthly grace budget
  | 'short' // partial-day deduction
  | 'absent'
  | 'missing_punch'
  | 'leave'
  | 'holiday'
  | 'weekly_off'
  | 'deducted' // manual deduction by HR
  | 'working' // today, shift still running
  | 'upcoming'
  | 'na'; // before joining / after exit / not tracked

export interface DayInput {
  date: string;
  /** punch minute-of-day values */
  punches: number[];
  holiday?: string | null;
  leave?: { days: number; paid: boolean; approved: boolean; name?: string } | null;
  manualDeduction?: { fraction: number; reason: string } | null;
  /** approved regularisation: excused sides and optional display times */
  excuse?: { in?: boolean; out?: boolean; inTime?: string; outTime?: string };
}

export interface DayResult {
  date: string;
  status: DayStatus;
  /** fraction of the day counted against the person (0..1) */
  absentFraction: number;
  /** working day (not weekly off / holiday)? */
  isWorkingDay: boolean;
  firstIn: string | null;
  lastOut: string | null;
  workedMinutes: number;
  shortfallMinutes: number;
  graceUsed: boolean;
  punchCount: number;
  holiday: string | null;
  leave: { days: number; paid: boolean; approved: boolean; name?: string } | null;
  excused: { in: boolean; out: boolean };
  deductionReason: string | null;
}

export interface EvalContext {
  today: string;
  nowMinutes: number;
  joiningDate?: string | null;
  exitDate?: string | null;
  tracked: boolean;
}

export const fmt = (m: number | null | undefined) => (m === null || m === undefined ? null : `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`);

export function isWeeklyOff(rules: Pick<ShiftRules, 'weeklyOffs'>, date: string): boolean {
  const wd = weekdayOf(date);
  const occ = weekdayOccurrence(date);
  return rules.weeklyOffs.some((r) => r.weekday === wd && (!r.weeks?.length || r.weeks.includes(occ)));
}

/** Collapses double swipes: punches closer than `gap` minutes to the previous kept one are dropped. */
export function dedupePunches(minutes: number[], gap: number): number[] {
  const sorted = [...minutes].sort((a, b) => a - b);
  const out: number[] = [];
  for (const m of sorted) if (!out.length || m - out[out.length - 1] >= gap) out.push(m);
  return out;
}

function grade(rules: ShiftRules, inMin: number, outMin: number, graceLeft: number): { status: DayStatus; fraction: number; shortfall: number; graceUsed: boolean } {
  const start = hmToMinutes(rules.startTime);
  const end = hmToMinutes(rules.endTime);
  const onTime = inMin <= start + rules.lateToleranceMinutes;
  const stayed = outMin >= end - rules.earlyExitToleranceMinutes;
  if (onTime && stayed) return { status: 'present', fraction: 0, shortfall: 0, graceUsed: false };

  const covered = Math.max(0, Math.min(outMin, end) - Math.max(inMin, start));
  const shortfall = Math.max(0, end - start - covered);
  const slabs = [...rules.slabs].sort((a, b) => (a.upToMinutes ?? Infinity) - (b.upToMinutes ?? Infinity));
  const slab = slabs.find((s) => s.upToMinutes === null || shortfall < s.upToMinutes) ?? slabs[slabs.length - 1];
  if (!slab) return { status: 'absent', fraction: 1, shortfall, graceUsed: false };
  if (slab.graceEligible && graceLeft > 0) return { status: 'grace', fraction: 0, shortfall, graceUsed: true };
  return { status: slab.fraction >= 1 ? 'absent' : 'short', fraction: slab.fraction, shortfall, graceUsed: false };
}

export function evaluateDay(rules: ShiftRules, input: DayInput, ctx: EvalContext, graceLeft: number): DayResult {
  const base: DayResult = {
    date: input.date,
    status: 'na',
    absentFraction: 0,
    isWorkingDay: false,
    firstIn: null,
    lastOut: null,
    workedMinutes: 0,
    shortfallMinutes: 0,
    graceUsed: false,
    punchCount: 0,
    holiday: input.holiday ?? null,
    leave: input.leave ?? null,
    excused: { in: !!input.excuse?.in, out: !!input.excuse?.out },
    deductionReason: null,
  };

  const punches = dedupePunches(input.punches, Math.max(1, rules.minPunchGapMinutes));
  base.punchCount = punches.length;
  const rawIn = punches.length ? punches[0] : undefined;
  const rawOut = punches.length > 1 ? punches[punches.length - 1] : undefined;
  base.firstIn = input.excuse?.in && input.excuse.inTime ? input.excuse.inTime : fmt(rawIn);
  base.lastOut = input.excuse?.out && input.excuse.outTime ? input.excuse.outTime : fmt(rawOut);
  if (rawIn !== undefined && rawOut !== undefined) base.workedMinutes = rawOut - rawIn;

  if (!ctx.tracked) return base;
  if ((ctx.joiningDate && input.date < ctx.joiningDate) || (ctx.exitDate && input.date > ctx.exitDate)) return base;

  if (input.holiday) return { ...base, status: 'holiday' };
  if (isWeeklyOff(rules, input.date)) return { ...base, status: 'weekly_off' };
  base.isWorkingDay = true;

  // approved leave
  const leave = input.leave;
  if (leave && leave.approved && leave.days >= 1) {
    return { ...base, status: 'leave', absentFraction: leave.paid ? 0 : 1 };
  }
  const halfLeave = leave && leave.approved && leave.days > 0 && leave.days < 1 ? leave : null;

  if (input.manualDeduction) {
    const f = Math.max(0, input.manualDeduction.fraction - (halfLeave ? halfLeave.days : 0));
    return { ...base, status: 'deducted', absentFraction: f, deductionReason: input.manualDeduction.reason };
  }

  if (input.date > ctx.today) return { ...base, status: 'upcoming' };

  const end = hmToMinutes(rules.endTime);
  const excusedIn = !!input.excuse?.in;
  const excusedOut = !!input.excuse?.out;
  // A lone punch is the departure when arrival is excused (the person came in "unrecorded").
  const effIn = rawIn;
  const effOut = rawOut ?? (excusedIn ? rawIn : undefined);
  const hasIn = excusedIn || effIn !== undefined;
  const hasOut = excusedOut || effOut !== undefined;

  // today and the day is still in progress
  if (input.date === ctx.today && ctx.nowMinutes < end - rules.earlyExitToleranceMinutes && !(hasIn && hasOut && rawOut !== undefined)) {
    return { ...base, status: hasIn ? 'working' : 'working' };
  }

  const applyHalf = (f: number) => Math.max(0, f - (halfLeave ? halfLeave.days : 0));

  if (!hasIn || !hasOut) {
    if (punches.length === 0 && !excusedIn && !excusedOut) {
      return { ...base, status: 'absent', absentFraction: applyHalf(1) };
    }
    if (rules.singlePunch === 'present') return { ...base, status: 'present' };
    const f = rules.singlePunch === 'half' ? 0.5 : 1;
    return { ...base, status: 'missing_punch', absentFraction: applyHalf(f), shortfallMinutes: 0 };
  }

  const start = hmToMinutes(rules.startTime);
  const gIn = excusedIn ? start : effIn!;
  const gOut = excusedOut ? end : effOut!;
  const g = grade(rules, gIn, gOut, graceLeft);
  return { ...base, status: g.status, absentFraction: applyHalf(g.fraction), shortfallMinutes: g.shortfall, graceUsed: g.graceUsed };
}

export interface MonthSummary {
  workingDays: number;
  presentDays: number;
  absentDays: number; // sum of fractions incl. unpaid leave
  paidLeaveDays: number;
  unpaidLeaveDays: number;
  holidays: number;
  weeklyOffs: number;
  graceUsed: number;
  lateDays: number;
  missingPunchDays: number;
  /** Approved extra working hours, and what they are worth in days of the person's shift (added by the service) */
  extraHours: number;
  extraDays: number;
  payableDays: number;
}

export interface MonthInput {
  from: string;
  to: string;
  rules: ShiftRules;
  punchesByDate: Map<string, number[]>;
  holidays: Map<string, string>;
  leaves: Map<string, { days: number; paid: boolean; approved: boolean; name?: string }>;
  deductions: Map<string, { fraction: number; reason: string }>;
  excuses: Map<string, { in?: boolean; out?: boolean; inTime?: string; outTime?: string }>;
}

export function evaluateRange(input: MonthInput, ctx: EvalContext): { days: DayResult[]; summary: MonthSummary } {
  const days: DayResult[] = [];
  let graceLeft = input.rules.graceBudgetPerMonth;
  for (const date of eachDay(input.from, input.to)) {
    const r = evaluateDay(
      input.rules,
      {
        date,
        punches: input.punchesByDate.get(date) ?? [],
        holiday: input.holidays.get(date) ?? null,
        leave: input.leaves.get(date) ?? null,
        manualDeduction: input.deductions.get(date) ?? null,
        excuse: input.excuses.get(date),
      },
      ctx,
      graceLeft,
    );
    if (r.graceUsed) graceLeft--;
    days.push(r);
  }
  const s: MonthSummary = { workingDays: 0, presentDays: 0, absentDays: 0, paidLeaveDays: 0, unpaidLeaveDays: 0, holidays: 0, weeklyOffs: 0, graceUsed: 0, lateDays: 0, missingPunchDays: 0, extraHours: 0, extraDays: 0, payableDays: 0 };
  for (const d of days) {
    if (d.status === 'holiday') s.holidays++;
    if (d.status === 'weekly_off') s.weeklyOffs++;
    if (!d.isWorkingDay) continue;
    s.workingDays++;
    if (d.status === 'leave') {
      if (d.leave?.paid) s.paidLeaveDays += 1;
      else s.unpaidLeaveDays += 1;
    }
    if (d.status === 'grace') s.graceUsed++;
    if (d.status === 'short' || d.status === 'grace') s.lateDays++;
    if (d.status === 'missing_punch') s.missingPunchDays++;
    if (d.status === 'upcoming' || d.status === 'working') continue;
    s.absentDays += d.absentFraction;
    if (['present', 'grace', 'short', 'absent', 'missing_punch', 'deducted'].includes(d.status)) s.presentDays += 1 - d.absentFraction;
  }
  s.absentDays = Math.round(s.absentDays * 100) / 100;
  s.presentDays = Math.round(s.presentDays * 100) / 100;
  s.payableDays = Math.round((s.workingDays + s.holidays + s.weeklyOffs - s.absentDays) * 100) / 100;
  return { days, summary: s };
}

export { addDays };

export interface TimeWindow {
  start: number;
  end: number;
}

/** Touching windows (one ends when the next starts) do not overlap. */
export function windowsOverlap(a: TimeWindow, b: TimeWindow): boolean {
  return a.start < b.end && b.start < a.end;
}
