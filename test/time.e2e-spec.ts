import { getModelToken } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import { toZoned, zonedToInstant } from '../src/common/utils/dates';
import { TimeEntry } from '../src/timetracking/time.schemas';
import { TimeService } from '../src/timetracking/time.service';
import { Harness, startHarness } from './helpers/harness';

const TZ = 'Asia/Kolkata';
const localDay = (offsetDays: number) => toZoned(new Date(Date.now() + offsetDays * 86400_000), TZ).date;
const at = (date: string, hm: string) => zonedToInstant(`${date} ${hm}`, TZ);

describe('time tracker follows attendance (e2e)', () => {
  let h: Harness;
  beforeAll(async () => {
    h = await startHarness();
  });
  afterAll(async () => h.close());

  it('counts only inside first in - last out, pauses at the last out of a finished day, lists unfinished timers first', async () => {
    const { adminToken, adminId } = await h.createEnterprise('Timers Co', ['studio', 'timetracking', 'attendance', 'tasks'], 'admin@timers.test');
    const a = h.api(adminToken);
    const entries = h.app.get<Model<TimeEntry>>(getModelToken(TimeEntry.name));
    const project = (await a.post('/projects', { name: 'Villa', customer: { name: 'Rao' } }).expect(201)).body;
    const dl = (await a.post(`/projects/${project._id ?? project.id}/deliverables`, { name: 'Drawings', kind: 'studio' }).expect(201)).body;
    const dlId = dl._id ?? dl.id;
    await a.patch(`/deliverables/${dlId}`, { ownerId: adminId }).expect(200);

    // yesterday: in 09:00, out 18:30; a timer was started at 10:00 and left running overnight
    const y = localDay(-1);
    await a.post('/attendance/punches', { userId: adminId, date: y, time: '09:00' }).expect(201);
    await a.post('/attendance/punches', { userId: adminId, date: y, time: '18:30' }).expect(201);
    // timers link to a task; the task's deliverable still gets the time
    const task = (await a.post('/tasks', { title: 'Elevations', deliverableId: dlId, assigneeId: adminId, estimateMinutes: 480 }).expect(201)).body;
    const t = (await a.post('/time/timers', { taskId: task.id }).expect(201)).body;
    expect(t).toMatchObject({ title: 'Elevations', taskKey: task.key, deliverableName: 'Drawings' });
    await entries.updateOne({ _id: t.id }, { date: y, events: [{ type: 'start', time: at(y, '10:00') }] });

    // opening the tracker closes yesterday: paused at the last out, 8h30 counted, not resumed
    let mine = (await a.get('/time/mine').expect(200)).body as any[];
    const e = mine.find((x) => x.id === t.id);
    expect(e).toMatchObject({ status: 'held', minutes: 510, running: false, attendanceTracked: true });
    expect(new Date(e.autoPausedAt).getTime()).toBe(at(y, '18:30').getTime());
    expect(e.events.at(-1)).toMatchObject({ type: 'hold', auto: true });
    expect((await a.get(`/deliverables/${dlId}`).expect(200)).body.trackedMinutes).toBe(510); // booked once, at the pause
    const booked = (await a.get(`/tasks/${task.id}`).expect(200)).body;
    expect(booked).toMatchObject({ loggedMinutes: 510, remainingMinutes: 0, overEstimate: true });
    expect((await a.get(`/tasks/${task.id}/worklogs`).expect(200)).body).toMatchObject([{ source: 'timer', minutes: 510, date: y }]);
    expect((await h.app.get(TimeService).closeDays()).paused).toBe(0); // running it again changes nothing

    // resumed today before any punch-in: running, but not counting
    const r = (await a.post(`/time/timers/${t.id}/resume`).expect(201)).body;
    expect(r).toMatchObject({ status: 'active', counting: false, notCounting: 'no_punch_in', minutes: 510 });

    // an unfinished timer from months ago and a finished one from this month: the unfinished ones come first
    await a.post(`/time/timers/${t.id}/complete`).expect(201);
    const old = (await a.post('/time/timers', { title: 'Old task' }).expect(201)).body;
    await a.post(`/time/timers/${old.id}/hold`).expect(201);
    const longAgo = localDay(-75);
    await entries.updateOne({ _id: old.id }, { date: longAgo, events: [{ type: 'start', time: at(longAgo, '11:00') }, { type: 'hold', time: at(longAgo, '12:00') }] });
    const [yy, mm] = localDay(0).split('-').map(Number);
    mine = (await a.get(`/time/mine?year=${yy}&month=${mm}`).expect(200)).body;
    expect(mine[0]).toMatchObject({ id: old.id, status: 'held', minutes: 0 }); // no attendance that day: nothing counted
    expect(mine.map((x) => x.status).indexOf('completed')).toBeGreaterThan(0);

    // without attendance tracking the old behaviour stays: raw time, never paused automatically
    await a.patch(`/users/${adminId}`, { attendanceTracked: false }).expect(200);
    const raw = (await a.post('/time/timers', { title: 'Untracked' }).expect(201)).body;
    await entries.updateOne({ _id: raw.id }, { events: [{ type: 'start', time: at(y, '07:00') }] });
    mine = (await a.get('/time/mine').expect(200)).body;
    expect(mine.find((x) => x.id === raw.id)).toMatchObject({ status: 'active', minutes: 12 * 60, attendanceTracked: false });
  });
  it('a timer is on a task assigned to you or on free text, never a link between the two', async () => {
    const { adminToken, adminId } = await h.createEnterprise('Assigned Co', ['studio', 'timetracking', 'tasks'], 'admin@assigned.test');
    const a = h.api(adminToken);
    const role = (await a.post('/roles', { name: 'Doer', permissions: ['tasks.use', 'time.self'] }).expect(201)).body;
    const u = (await a.post('/users', { name: 'Dee Doer', email: 'dee@assigned.test', roleId: role.id ?? role._id }).expect(201)).body;
    await h.http().post('/api/v1/auth/set-password').send({ token: new URL(u.setPasswordUrl).searchParams.get('token'), password: 'password1234' }).expect(200);
    const dee = h.api(await h.login('dee@assigned.test', 'password1234'));
    const deeId = (u.user.id ?? u.user._id) as string;

    const mine = (await a.post('/tasks', { title: 'My drawing', assigneeId: adminId }).expect(201)).body;
    const theirs = (await a.post('/tasks', { title: 'Dee drawing', assigneeId: deeId }).expect(201)).body;
    const unassigned = (await a.post('/tasks', { title: 'Nobody yet' }).expect(201)).body;

    // the picker for timers lists only my assigned open tasks
    expect((await a.get('/tasks/options?mine=true').expect(200)).body.map((t: any) => t.title)).toEqual(['My drawing']);
    expect((await a.get('/tasks/options').expect(200)).body.length).toBe(3);

    // a task assigned to you starts a timer named after the task; the typed text is ignored
    const t1 = (await a.post('/time/timers', { taskId: mine.id, title: 'something else' }).expect(201)).body;
    expect(t1).toMatchObject({ title: 'My drawing', taskKey: mine.key });
    // someone else's task, or one nobody has, cannot be timed
    await a.post('/time/timers', { taskId: theirs.id }).expect(403);
    await a.post('/time/timers', { taskId: unassigned.id }).expect(403);
    // free text works as before and is not linked to any task
    const t2 = (await a.post('/time/timers', { title: 'Site visit' }).expect(201)).body;
    expect(t2.title).toBe('Site visit');
    expect(t2.taskKey ?? null).toBeNull();
    await a.post('/time/timers', {}).expect(400);
    await dee.post('/time/timers', { taskId: theirs.id }).expect(201);
  });
});
