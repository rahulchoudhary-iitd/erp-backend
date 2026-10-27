import { zonedToInstant } from '../common/utils/dates';
import { WorkWindow, autoHoldAt, countedMinutes, countingNow } from './work-window';

const TZ = 'Asia/Kolkata';
const at = (local: string) => zonedToInstant(local, TZ).getTime();
const ev = (type: string, local: string) => ({ type, time: new Date(at(local)) });
const win = (days: Record<string, [string, string]>, now: string, tracked = true): WorkWindow => ({
  tracked,
  days: new Map(Object.entries(days).map(([d, [s, e]]) => [d, [at(`${d} ${s}`), at(`${d} ${e}`)]])),
  today: now.slice(0, 10),
  now: at(now),
  tz: TZ,
});

describe('time tracker inside the attendance window', () => {
  it('counts only between first in and last out of each day', () => {
    const w = win({ '2026-10-20': ['09:30', '18:30'] }, '2026-10-22 12:00');
    expect(countedMinutes([ev('start', '2026-10-20 08:00'), ev('complete', '2026-10-20 20:00')], w)).toBe(9 * 60);
  });

  it('splits a timer across days and clips each day to its own window', () => {
    const w = win({ '2026-10-20': ['09:00', '18:00'], '2026-10-21': ['10:00', '19:00'] }, '2026-10-22 12:00');
    // 17:00 -> next day 11:00 : 1h on the 20th (17-18) + 1h on the 21st (10-11)
    expect(countedMinutes([ev('start', '2026-10-20 17:00'), ev('hold', '2026-10-21 11:00')], w)).toBe(120);
  });

  it('counts nothing on a day without attendance', () => {
    const w = win({}, '2026-10-22 12:00');
    expect(countedMinutes([ev('start', '2026-10-20 10:00'), ev('complete', '2026-10-20 12:00')], w)).toBe(0);
  });

  it('today counts from the first in up to now, and not before the first in', () => {
    const run = [ev('start', '2026-10-22 08:00')];
    expect(countedMinutes(run, win({ '2026-10-22': ['09:00', '09:00'] }, '2026-10-22 12:00'))).toBe(180);
    expect(countingNow(run, win({ '2026-10-22': ['09:00', '09:00'] }, '2026-10-22 12:00'))).toBe(true);
    // started before arriving: nothing counts until the punch-in
    expect(countedMinutes(run, win({}, '2026-10-22 08:45'))).toBe(0);
    expect(countingNow(run, win({}, '2026-10-22 08:45'))).toBe(false);
  });

  it('pauses a timer at the last out of the day it was running on, and never on a day still in progress', () => {
    const days = { '2026-10-21': ['09:00', '18:30'] as [string, string] };
    expect(autoHoldAt([ev('start', '2026-10-21 10:00')], win(days, '2026-10-22 09:10'))).toBe(at('2026-10-21 18:30'));
    // resumed after leaving: paused where it was resumed, so the evening adds nothing
    const late = [ev('start', '2026-10-21 10:00'), ev('hold', '2026-10-21 13:00'), ev('resume', '2026-10-21 19:00')];
    expect(autoHoldAt(late, win(days, '2026-10-22 09:10'))).toBe(at('2026-10-21 19:00'));
    expect(countedMinutes([...late, { type: 'hold', time: new Date(at('2026-10-21 19:00')) }], win(days, '2026-10-22 09:10'))).toBe(180);
    // today is not over yet
    expect(autoHoldAt([ev('start', '2026-10-22 09:30')], win({ '2026-10-22': ['09:00', '09:00'] }, '2026-10-22 18:00'))).toBeNull();
    // a held timer is left alone
    expect(autoHoldAt([ev('start', '2026-10-21 10:00'), ev('hold', '2026-10-21 12:00')], win(days, '2026-10-22 09:10'))).toBeNull();
  });

  it('people without attendance keep raw time with the 12 hour cap and are not paused', () => {
    const w = win({}, '2026-10-22 12:00', false);
    expect(countedMinutes([ev('start', '2026-10-20 08:00'), ev('complete', '2026-10-20 20:00')], w)).toBe(12 * 60);
    expect(countedMinutes([ev('start', '2026-10-20 08:00')], w)).toBe(12 * 60);
    expect(autoHoldAt([ev('start', '2026-10-20 08:00')], w)).toBeNull();
  });
});
