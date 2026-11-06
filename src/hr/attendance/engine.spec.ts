import { evaluateRange, evaluateDay, ShiftRules, EvalContext, isWeeklyOff, dedupePunches, windowsOverlap } from './engine';

const rules: ShiftRules = {
  startTime: '09:00',
  endTime: '18:00',
  weeklyOffs: [{ weekday: 0, weeks: [] }, { weekday: 6, weeks: [2] }],
  lateToleranceMinutes: 5,
  earlyExitToleranceMinutes: 5,
  graceBudgetPerMonth: 3,
  slabs: [
    { upToMinutes: 30, fraction: 0.25, graceEligible: true },
    { upToMinutes: 60, fraction: 0.25, graceEligible: false },
    { upToMinutes: 300, fraction: 0.5, graceEligible: false },
    { upToMinutes: null, fraction: 1, graceEligible: false },
  ],
  singlePunch: 'absent',
  minPunchGapMinutes: 5,
};
const ctx: EvalContext = { today: '2026-11-30', nowMinutes: 12 * 60, tracked: true };
const hm = (s: string) => Number(s.split(':')[0]) * 60 + Number(s.split(':')[1]);
const day = (date: string, punches: string[], extra: any = {}, graceLeft = 3, c = ctx) => evaluateDay(rules, { date, punches: punches.map(hm), ...extra }, c, graceLeft);

describe('attendance engine', () => {
  it('treats Sundays and the 2nd Saturday as off, other Saturdays as working', () => {
    expect(isWeeklyOff(rules, '2026-10-04')).toBe(true); // Sunday
    expect(isWeeklyOff(rules, '2026-10-10')).toBe(true); // 2nd Saturday
    expect(isWeeklyOff(rules, '2026-10-03')).toBe(false); // 1st Saturday
  });
  it('on-time full day is present', () => {
    const r = day('2026-10-05', ['08:58', '18:10']);
    expect(r.status).toBe('present');
    expect(r.absentFraction).toBe(0);
  });
  it('5 minute tolerance on both sides', () => {
    expect(day('2026-10-05', ['09:05', '17:55']).status).toBe('present');
    expect(day('2026-10-05', ['09:06', '17:55']).status).not.toBe('present');
  });
  it('minor shortfall uses grace budget then becomes a quarter-day deduction', () => {
    const g = day('2026-10-05', ['09:20', '18:00'], {}, 3);
    expect(g.status).toBe('grace');
    expect(g.absentFraction).toBe(0);
    const s = day('2026-10-05', ['09:20', '18:00'], {}, 0);
    expect(s.status).toBe('short');
    expect(s.absentFraction).toBe(0.25);
  });
  it('maps shortfall to slabs', () => {
    expect(day('2026-10-05', ['09:45', '18:00'], {}, 0).absentFraction).toBe(0.25); // 45m
    expect(day('2026-10-05', ['11:00', '18:00'], {}, 0).absentFraction).toBe(0.5); // 120m
    expect(day('2026-10-05', ['09:00', '12:00'], {}, 0).absentFraction).toBe(1); // 360m
  });
  it('no punch on a working day is absent; one punch is a missing punch', () => {
    expect(day('2026-10-05', []).status).toBe('absent');
    const m = day('2026-10-05', ['09:00']);
    expect(m.status).toBe('missing_punch');
    expect(m.absentFraction).toBe(1);
  });
  it('double swipes collapse', () => {
    expect(dedupePunches([540, 541, 543, 1080], 5)).toEqual([540, 1080]);
    expect(day('2026-10-05', ['09:00', '09:02']).status).toBe('missing_punch');
  });
  it('holiday and weekly off beat everything', () => {
    expect(day('2026-10-05', [], { holiday: 'Diwali' }).status).toBe('holiday');
    expect(day('2026-10-04', []).status).toBe('weekly_off');
  });
  it('approved paid leave is not absence; unpaid leave is a full deduction', () => {
    expect(day('2026-10-05', [], { leave: { days: 1, paid: true, approved: true } }).absentFraction).toBe(0);
    expect(day('2026-10-05', [], { leave: { days: 1, paid: false, approved: true } }).absentFraction).toBe(1);
  });
  it('a pending leave does not hide an absence', () => {
    expect(day('2026-10-05', [], { leave: { days: 1, paid: true, approved: false } }).status).toBe('absent');
  });
  it('half-day leave halves a missing day', () => {
    expect(day('2026-10-05', [], { leave: { days: 0.5, paid: true, approved: true } }).absentFraction).toBe(0.5);
  });
  it('regularised arrival is excused and the lone punch becomes the departure', () => {
    const r = day('2026-10-05', ['18:00'], { excuse: { in: true, inTime: '09:00' } });
    expect(r.status).toBe('present');
    expect(r.firstIn).toBe('09:00');
  });
  it('excused departure ignores early exit', () => {
    expect(day('2026-10-05', ['09:00', '15:00'], { excuse: { out: true, outTime: '18:00' } }).status).toBe('present');
  });
  it('manual deduction overrides punches', () => {
    const r = day('2026-10-05', ['09:00', '18:00'], { manualDeduction: { fraction: 0.5, reason: 'Unapproved absence in afternoon' } });
    expect(r.status).toBe('deducted');
    expect(r.absentFraction).toBe(0.5);
  });
  it('today is "working" until the shift ends, future days are upcoming', () => {
    const c = { ...ctx, today: '2026-10-05', nowMinutes: 11 * 60 };
    expect(day('2026-10-05', ['09:00'], {}, 3, c).status).toBe('working');
    expect(day('2026-10-06', [], {}, 3, c).status).toBe('upcoming');
  });
  it('days outside employment or untracked people are not graded', () => {
    expect(day('2026-10-05', [], {}, 3, { ...ctx, joiningDate: '2026-10-06' }).status).toBe('na');
    expect(day('2026-10-05', [], {}, 3, { ...ctx, tracked: false }).status).toBe('na');
  });
  it('month summary spends the grace budget in chronological order', () => {
    const punches = new Map<string, number[]>();
    for (const d of ['2026-10-01', '2026-10-05', '2026-10-06', '2026-10-07', '2026-10-08']) punches.set(d, [hm('09:20'), hm('18:00')]);
    const { days, summary } = evaluateRange(
      { from: '2026-10-01', to: '2026-10-08', rules, punchesByDate: punches, holidays: new Map(), leaves: new Map(), deductions: new Map(), excuses: new Map() },
      ctx,
    );
    expect(days.filter((d) => d.status === 'grace').length).toBe(3);
    expect(days.filter((d) => d.status === 'short').length).toBe(2);
    expect(summary.absentDays).toBe(2.5); // 2 absent weekdays without punches + 2 x 0.25
    expect(summary.graceUsed).toBe(3);
  });
});

describe('extra hours overlap', () => {
  it('touching windows do not overlap, crossing ones do', () => {
    expect(windowsOverlap({ start: 1080, end: 1200 }, { start: 540, end: 1080 })).toBe(false);
    expect(windowsOverlap({ start: 1070, end: 1200 }, { start: 540, end: 1080 })).toBe(true);
  });
});
