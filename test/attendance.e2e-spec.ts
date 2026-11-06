import { addDays, parseYmd, toZoned, weekdayOf } from '../src/common/utils/dates';
import { Harness, startHarness } from './helpers/harness';

/** A Monday in the previous month so every date is safely in the past. */
function lastMonthMonday() {
  const t = toZoned(new Date(), 'Asia/Kolkata').date;
  let d = addDays(t.slice(0, 8) + '01', -1); // last day of prev month
  d = d.slice(0, 8) + '01';
  while (weekdayOf(d) !== 1) d = addDays(d, 1);
  return d;
}

describe('attendance, eSSL push, regularisation and leave (e2e)', () => {
  let h: Harness;
  beforeAll(async () => {
    h = await startHarness();
  });
  afterAll(async () => h.close());

  it('full flow', async () => {
    const { adminToken, enterpriseId } = await h.createEnterprise('Punch Co', ['attendance', 'leave'], 'admin@punch.test');
    const admin = h.api(adminToken);
    const roles = (await admin.get('/roles').expect(200)).body as any[];
    const emp = roles.find((r) => r.name === 'Employee');

    const mon = lastMonthMonday();
    const [y, m] = [parseYmd(mon).y, parseYmd(mon).m];
    const [tue, wed, thu, fri, sat] = [1, 2, 3, 4, 5].map((n) => addDays(mon, n));

    // employee with a biometric PIN
    const created = await admin.post('/users', { name: 'Asha', email: 'asha@punch.test', roleId: emp.id, biometricId: '7', employeeCode: 'E7', joiningDate: '2020-01-01' }).expect(201);
    const ashaId = created.body.user.id;
    const token = new URL(created.body.setPasswordUrl).searchParams.get('token')!;
    await h.http().post('/api/v1/auth/set-password').send({ token, password: 'asha-password-1' }).expect(200);
    const asha = h.api(await h.login('asha@punch.test', 'asha-password-1'));

    // --- unregistered device is refused (so it keeps its data), then registered
    const post = (sn: string, body: string) => h.http().post(`/iclock/cdata?SN=${sn}&table=ATTLOG&Stamp=9999`).set('Content-Type', 'text/plain').send(body);
    await post('SN-1', `7\t${mon} 09:28:11\t0\t1\t0\t0\n`).expect(403);
    await h.http().get('/iclock/cdata?SN=SN-1&options=all').expect(200);
    const unclaimed = await admin.get('/attendance/devices/unclaimed').expect(200);
    expect(unclaimed.body.map((d: any) => d.serial)).toContain('SN-1');
    await admin.post('/attendance/devices', { serial: 'SN-1', name: 'Front door', location: 'HQ' }).expect(201);
    await admin.post('/attendance/devices', { serial: 'SN-1', name: 'dup' }).expect(409);

    // --- ADMS push. Monday on time; Tuesday a 20 min shortfall (grace); Wednesday only an exit punch
    const lines = [`7\t${mon} 09:28:11\t0\t1\t0\t0`, `7\t${mon} 18:35:00\t1\t1\t0\t0`, `7\t${tue} 09:50:00\t0\t1\t0\t0`, `7\t${tue} 18:31:00\t1\t1\t0\t0`, `7\t${wed} 18:40:00\t1\t1\t0\t0`, `99\t${mon} 09:00:00\t0\t1\t0\t0`].join('\n');
    const r1 = await post('SN-1', lines + '\n').expect(200);
    expect(r1.text).toBe('OK:6');
    await post('SN-1', lines + '\n').expect(200); // resend: idempotent
    const raw = await admin.get(`/attendance/punches?userId=${ashaId}&date=${mon}`).expect(200);
    expect(raw.body).toHaveLength(2);
    const unmapped = await admin.get('/attendance/unmapped-pins').expect(200);
    expect(unmapped.body.find((p: any) => p.pin === '99')?.punches).toBe(1);

    const dayOf = (body: any, date: string) => body.days.find((d: any) => d.date === date);
    let month = (await asha.get(`/attendance/me?year=${y}&month=${m}`).expect(200)).body;
    expect(dayOf(month, mon)).toMatchObject({ status: 'present', firstIn: '09:28', lastOut: '18:35' });
    expect(dayOf(month, tue).status).toBe('grace');
    expect(dayOf(month, wed).status).toBe('missing_punch');
    expect(dayOf(month, addDays(mon, 6)).status).toBe('weekly_off'); // Sunday

    // --- requests that go to the person you report to are refused until someone (active) is set
    expect((await asha.get('/me/bootstrap').expect(200)).body.user.manager).toBeNull();
    const noBoss = await asha.post('/attendance/regularisations', { date: wed, type: 'in', inTime: '09:30', reason: 'Forgot to punch in' }).expect(400);
    expect(noBoss.body.message).toMatch(/Reports to/);
    const balNow = (await asha.get(`/leave/balances?year=${y}`).expect(200)).body as any[];
    expect(balNow.find((b) => b.code === 'CL').requiresApproval).toBe(true);
    await asha.post('/leave/requests', { leaveTypeId: balNow.find((b) => b.code === 'CL').leaveTypeId, startDate: thu, endDate: thu, reason: 'x' }).expect(400);
    const bossRole = (await admin.post('/roles', { name: 'Lead', permissions: [] }).expect(201)).body;
    const boss = (await admin.post('/users', { name: 'Ravi Lead', email: 'ravi@punch.test', roleId: bossRole._id ?? bossRole.id, designation: 'Team lead' }).expect(201)).body.user;
    await admin.patch(`/users/${ashaId}`, { managerId: boss.id ?? boss._id }).expect(200);
    await admin.patch(`/users/${boss.id ?? boss._id}`, { status: 'disabled' }).expect(200);
    const inactive = await asha.post('/attendance/regularisations', { date: wed, type: 'in', inTime: '09:30', reason: 'Forgot to punch in' }).expect(400);
    expect(inactive.body.message).toMatch(/no longer active/);
    const adminId = (await admin.get('/me/bootstrap').expect(200)).body.user.id;
    await admin.patch(`/users/${ashaId}`, { managerId: adminId }).expect(200);
    expect((await asha.get('/me/bootstrap').expect(200)).body.user.manager).toMatchObject({ id: adminId, active: true });

    // --- regularisation: employee asks, a person with approve rights decides; nobody approves their own
    const reg = await asha.post('/attendance/regularisations', { date: wed, type: 'in', inTime: '09:30', reason: 'Forgot to punch in' }).expect(201);
    await asha.post(`/attendance/regularisations/${reg.body._id ?? reg.body.id}/approve`, {}).expect(403);
    const inbox = await admin.get('/attendance/regularisations?scope=approvals&status=pending').expect(200);
    expect(inbox.body).toHaveLength(1);
    await admin.post(`/attendance/regularisations/${inbox.body[0].id}/approve`, { note: 'ok' }).expect(201);
    const rdet = (await admin.get(`/attendance/regularisations/${inbox.body[0].id}`).expect(200)).body;
    expect(rdet.history.map((h: any) => h.action)).toEqual(['created', 'approved']);
    expect(rdet).toMatchObject({ user: { name: expect.any(String) }, decidedByName: expect.any(String), punches: expect.any(Array) });
    month = (await asha.get(`/attendance/me?year=${y}&month=${m}`).expect(200)).body;
    expect(dayOf(month, wed)).toMatchObject({ status: 'present', firstIn: '09:30' });

    // --- extra hours: outside the shift on a working day (any time on a day off) and clear of other extra entries
    const sun = addDays(mon, 6);
    const ex = (date: string, startTime: string, endTime: string) => asha.post('/attendance/extra-work', { date, startTime, endTime, reason: 'Urgent dispatch' });
    expect((await ex(mon, '10:00', '11:00').expect(400)).body.message).toMatch(/overlaps the shift/);
    await ex(mon, '18:00', '19:00').expect(400); // runs into the end of the shift
    expect((await ex(mon, '20:00', '19:00').expect(400)).body.message).toMatch(/end time/);
    const e1 = (await ex(mon, '18:40', '21:40').expect(201)).body;
    expect((await ex(mon, '21:00', '22:00').expect(400)).body.message).toMatch(/another extra/);
    const e2 = (await ex(sun, '10:00', '14:00').expect(201)).body; // weekly off: any time
    await asha.post(`/attendance/extra-work/${e1._id ?? e1.id}/approve`, {}).expect(403);
    await admin.post(`/attendance/extra-work/${e1._id ?? e1.id}/approve`, {}).expect(201);
    await admin.post(`/attendance/extra-work/${e2._id ?? e2.id}/approve`, {}).expect(201);
    const payableBefore = (await asha.get(`/attendance/me?year=${y}&month=${m}`).expect(200)).body.summary;
    expect(payableBefore).toMatchObject({ extraHours: 7, extraDays: 0.78 });

    // --- leave: balance, request, approval, effect on attendance
    const bal = (await asha.get(`/leave/balances?year=${y}`).expect(200)).body as any[];
    const cl = bal.find((b) => b.code === 'CL');
    expect(cl.available).toBe(12);
    const lr = await asha.post('/leave/requests', { leaveTypeId: cl.leaveTypeId, startDate: thu, endDate: thu, reason: 'Family function' }).expect(201);
    await asha.post(`/leave/requests/${lr.body.id}/approve`, {}).expect(403);
    await asha.post('/leave/requests', { leaveTypeId: cl.leaveTypeId, startDate: thu, endDate: thu, reason: 'dup' }).expect(409);
    expect(((await asha.get(`/leave/balances?year=${y}`)).body as any[]).find((b) => b.code === 'CL').pending).toBe(1);
    await admin.post(`/leave/requests/${lr.body.id}/approve`, {}).expect(201);
    expect(((await asha.get(`/leave/balances?year=${y}`)).body as any[]).find((b) => b.code === 'CL')).toMatchObject({ used: 1, pending: 0, available: 11 });
    const det = (await admin.get(`/leave/requests/${lr.body.id}`).expect(200)).body;
    expect(det.history.map((h: any) => h.action)).toEqual(['created', 'approved']);
    expect(det).toMatchObject({ user: { name: expect.any(String) }, decidedByName: expect.any(String), balance: { code: 'CL', used: 1 } });
    expect(det.history[0].byName).toBeTruthy();
    month = (await asha.get(`/attendance/me?year=${y}&month=${m}`).expect(200)).body;
    expect(dayOf(month, thu).status).toBe('leave');

    // --- manual deduction & holiday
    await admin.post('/attendance/deductions', { userId: ashaId, date: fri, fraction: 0.5, reason: 'Left early without approval' }).expect(201);
    await admin.post('/holidays', { items: [{ date: sat, name: 'Founders Day' }] }).expect(201);
    month = (await asha.get(`/attendance/me?year=${y}&month=${m}`).expect(200)).body;
    expect(dayOf(month, fri)).toMatchObject({ status: 'deducted', absentFraction: 0.5 });
    expect(dayOf(month, sat).status).toBe('holiday');

    // --- team board + export
    const team = (await admin.get(`/attendance/team?year=${y}&month=${m}`).expect(200)).body;
    expect(team.rows.find((r: any) => r.name === 'Asha').summary.graceUsed).toBe(1);
    await asha.get(`/attendance/team?year=${y}&month=${m}`).expect(403);
    const x = await admin.get(`/attendance/export?year=${y}&month=${m}&format=xlsx`).buffer(true).parse((res, cb) => { const c: Buffer[] = []; res.on('data', (d: Buffer) => c.push(d)); res.on('end', () => cb(null, Buffer.concat(c))); }).expect(200);
    expect(x.headers['content-type']).toContain('spreadsheetml');
    expect((x.body as Buffer).slice(0, 2).toString()).toBe('PK');

    // --- mapping a PIN attributes earlier punches
    const bob = await admin.post('/users', { name: 'Bob', email: 'bob@punch.test', roleId: emp.id }).expect(201);
    await admin.post('/attendance/map-pin', { pin: '99', userId: bob.body.user.id }).expect(201);
    expect((await admin.get(`/attendance/punches?userId=${bob.body.user.id}&date=${mon}`).expect(200)).body).toHaveLength(1);
    await admin.post('/attendance/map-pin', { pin: '7', userId: bob.body.user.id }).expect(400);

    void enterpriseId;
  });

  it('attendance policies decide how each person may mark attendance', async () => {
    const { adminToken } = await h.createEnterprise('Policy Co', ['attendance'], 'admin@policy.test');
    const admin = h.api(adminToken);
    const emp = ((await admin.get('/roles').expect(200)).body as any[]).find((r) => r.name === 'Employee');
    const person = async (name: string, pin: string) => {
      const email = `${name.toLowerCase()}@policy.test`;
      const c = await admin.post('/users', { name, email, roleId: emp.id, biometricId: pin, joiningDate: '2020-01-01' }).expect(201);
      const token = new URL(c.body.setPasswordUrl).searchParams.get('token')!;
      await h.http().post('/api/v1/auth/set-password').send({ token, password: 'password-12345' }).expect(200);
      return { id: c.body.user.id as string, api: h.api(await h.login(email, 'password-12345')) };
    };
    const asha = await person('Asha', '7');   // biometric on one machine only
    const ravi = await person('Ravi', '8');   // check-in only at HQ
    const meera = await person('Meera', '9'); // check-in from anywhere, location required

    const hq = (await admin.post('/attendance/sites', { name: 'HQ', lat: 12.9716, lng: 77.5946, radiusMeters: 150 }).expect(201)).body;
    for (const [sn, name] of [['PSN-1', 'Front door'], ['PSN-2', 'Back gate']]) {
      await h.http().get(`/iclock/cdata?SN=${sn}&options=all`).expect(200);
      await admin.post('/attendance/devices', { serial: sn, name }).expect(201);
    }

    // everyone starts on the permissive default
    let list = (await admin.get('/attendance/policies').expect(200)).body as any[];
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ name: 'Everyone', isDefault: true, biometric: true, siteCheckIn: true, remoteCheckIn: true });
    expect((await ravi.api.get('/attendance/my-methods').expect(200)).body).toMatchObject({ canCheckInFromApp: true, remoteCheckIn: true });

    const mk = async (b: any) => (await admin.post('/attendance/policies', b).expect(201)).body;
    const floor = await mk({ name: 'Floor staff', biometric: true, deviceSerials: ['PSN-1'], siteCheckIn: false, remoteCheckIn: false });
    const office = await mk({ name: 'Office staff', biometric: true, siteCheckIn: true, remoteCheckIn: false, siteIds: [hq.id ?? hq._id] });
    const field = await mk({ name: 'Field staff', biometric: false, siteCheckIn: false, remoteCheckIn: true, requireLocation: true });
    await admin.post('/attendance/policies', { name: 'Nothing', biometric: false, siteCheckIn: false, remoteCheckIn: false }).expect(400); // must allow something
    await admin.post('/attendance/policies', { name: 'Floor staff' }).expect(409);
    const pid = (p: any) => p.id ?? p._id;
    await admin.put(`/attendance/policies/${pid(floor)}/people`, { userIds: [asha.id] }).expect(200);
    await admin.put(`/attendance/policies/${pid(office)}/people`, { userIds: [ravi.id] }).expect(200);
    await admin.put(`/attendance/policies/${pid(field)}/people`, { userIds: [meera.id] }).expect(200);
    const def = (await admin.get('/attendance/policies').expect(200)).body.find((p: any) => p.isDefault);
    await admin.put(`/attendance/policies/${def.id}/people`, { userIds: [asha.id] }).expect(400);

    // biometric: only SN-1 counts for Asha, and Meera's biometric punches do not count at all
    const mon = lastMonthMonday();
    const [y, m] = [parseYmd(mon).y, parseYmd(mon).m];
    const post = (sn: string, body: string) => h.http().post(`/iclock/cdata?SN=${sn}&table=ATTLOG&Stamp=1`).set('Content-Type', 'text/plain').send(body);
    await post('PSN-2', `7\t${mon} 09:00:00\t0\t1\t0\t0\n`).expect(200);
    await post('PSN-1', `7\t${mon} 10:00:00\t0\t1\t0\t0\n7\t${mon} 18:30:00\t1\t1\t0\t0\n9\t${mon} 09:10:00\t0\t1\t0\t0\n`).expect(200);
    const raw = (await admin.get(`/attendance/punches?userId=${asha.id}&date=${mon}`).expect(200)).body as any[];
    expect(raw).toHaveLength(3); // everything is kept for the record...
    expect(raw.filter((p) => p.rejected)).toHaveLength(1);
    expect(raw.find((p) => p.rejected).rejected).toContain('specific machines');
    const day = ((await asha.api.get(`/attendance/me?year=${y}&month=${m}`).expect(200)).body.days as any[]).find((d) => d.date === mon);
    expect(day).toMatchObject({ firstIn: '10:00', lastOut: '18:30' }); // ...but only accepted punches are counted
    const mday = ((await admin.get(`/attendance/team?year=${y}&month=${m}`).expect(200)).body.rows as any[]).find((r) => r.name === 'Meera');
    expect(JSON.stringify(mday)).not.toContain('09:10');

    // app check-in: floor staff cannot, office staff only inside HQ, field staff from anywhere (with location)
    const mine = (await asha.api.get('/attendance/my-methods').expect(200)).body;
    expect(mine).toMatchObject({ canCheckInFromApp: false, policy: { name: 'Floor staff' } });
    await asha.api.post('/attendance/check-in', { lat: 12.9717, lng: 77.5947 }).expect(403);
    await ravi.api.post('/attendance/check-in', {}).expect(400); // no location
    await ravi.api.post('/attendance/check-in', { lat: 13.5, lng: 78.5 }).expect(400); // too far from HQ
    const ok = await ravi.api.post('/attendance/check-in', { lat: 12.9717, lng: 77.5947, accuracy: 10 }).expect(201);
    expect(ok.body.geo.siteName).toBe('HQ');
    await meera.api.post('/attendance/check-in', {}).expect(400); // location required
    const far = await meera.api.post('/attendance/check-in', { lat: 19.07, lng: 72.87 }).expect(201); // Mumbai - fine for field staff
    expect(far.body.geo.siteId).toBeUndefined();

    // update the policy: office staff may now also work from anywhere; deleting a policy sends people back to the default
    await admin.put(`/attendance/policies/${pid(office)}`, { name: 'Office staff', biometric: true, siteCheckIn: true, remoteCheckIn: true, siteIds: [hq.id ?? hq._id] }).expect(200);
    expect((await ravi.api.get('/attendance/my-methods').expect(200)).body.remoteCheckIn).toBe(true);
    const del = (await admin.del(`/attendance/policies/${pid(office)}`).expect(200)).body;
    expect(del.movedToDefault).toBe(1);
    expect((await ravi.api.get('/attendance/my-methods').expect(200)).body.policy.name).toBe('Everyone');
    await admin.del(`/attendance/policies/${def.id}`).expect(400); // the default cannot go
    await admin.post(`/attendance/policies/${pid(field)}/default`).expect(201);
    list = (await admin.get('/attendance/policies').expect(200)).body;
    expect(list.find((p: any) => p.isDefault).name).toBe('Field staff');
    expect((await ravi.api.get('/attendance/my-methods').expect(200)).body.policy.name).toBe('Field staff');
  });
});
