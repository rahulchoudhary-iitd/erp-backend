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

    // --- regularisation: employee asks, a person with approve rights decides; nobody approves their own
    const reg = await asha.post('/attendance/regularisations', { date: wed, type: 'in', inTime: '09:30', reason: 'Forgot to punch in' }).expect(201);
    await asha.post(`/attendance/regularisations/${reg.body._id ?? reg.body.id}/approve`, {}).expect(403);
    const inbox = await admin.get('/attendance/regularisations?scope=approvals&status=pending').expect(200);
    expect(inbox.body).toHaveLength(1);
    await admin.post(`/attendance/regularisations/${inbox.body[0].id}/approve`, { note: 'ok' }).expect(201);
    month = (await asha.get(`/attendance/me?year=${y}&month=${m}`).expect(200)).body;
    expect(dayOf(month, wed)).toMatchObject({ status: 'present', firstIn: '09:30' });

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

    // --- mobile check-in with a geofence
    await admin.post('/attendance/sites', { name: 'HQ', lat: 12.9716, lng: 77.5946, radiusMeters: 150 }).expect(201);
    await admin.put('/attendance/settings', { requireGeofence: true }).expect(200);
    const emp2 = h.api(adminToken); // admin holds attendance.checkin
    await emp2.post('/attendance/check-in', { lat: 13.5, lng: 78.5 }).expect(400);
    const ok = await emp2.post('/attendance/check-in', { lat: 12.9717, lng: 77.5947, accuracy: 12 }).expect(201);
    expect(ok.body.geo.siteName).toBe('HQ');
    void enterpriseId;
  });
});
