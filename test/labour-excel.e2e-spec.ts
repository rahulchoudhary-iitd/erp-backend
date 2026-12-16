import ExcelJS from 'exceljs';
import { Harness, startHarness } from './helpers/harness';
import { LOG_HEADERS } from '../src/timetracking/labour-excel';
import { ProjectsService } from '../src/projects/projects.service';

const id = (x: any) => x.id ?? x._id;
const row = (code: string, date = '2026-12-16', start = '09:00', end = '12:00', extras: Record<number, any> = {}) => {
  const r: any[] = [code, date, start, end];
  for (const [i, value] of Object.entries(extras)) r[Number(i)] = value;
  return r;
};
async function workbook(rows: any[][]) {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('Work Logs');
  ws.addRow(LOG_HEADERS);
  rows.forEach((r) => ws.addRow(r));
  return Buffer.from(await wb.xlsx.writeBuffer());
}
const binary = (res: any, callback: any) => {
  const data: Buffer[] = [];
  res.on('data', (d: Buffer) => data.push(d));
  res.on('end', () => callback(null, Buffer.concat(data)));
};

describe('worker Excel import and monthly pay (e2e)', () => {
  let h: Harness, token: string, a: ReturnType<Harness['api']>;
  let workerSequence = 0;
  beforeAll(async () => {
    h = await startHarness();
    token = (await h.createEnterprise('Worker Excel', ['projects', 'inventory', 'labour'], 'excel@test.test')).adminToken;
    a = h.api(token);
  });
  afterAll(async () => h.close());
  const worker = async (rate = 100, salaryType = 'hourly') => (await a.post('/labour/workers', { name: `Worker ${++workerSequence}`, rate, salaryType }).expect(201)).body;
  const upload = async (rows: any[][], preview = false, auth = token, assignment: Record<string, string> = {}) => h.http().post(`/api/v1/labour/logs/import?${new URLSearchParams({ preview: String(preview), confirmUnassigned: 'true', ...assignment })}`).set('Authorization', `Bearer ${auth}`).attach('file', await workbook(rows), 'work.xlsx');
  const logs = async (w: any) => (await a.get(`/labour/logs?workerId=${id(w)}`).expect(200)).body;

  it('downloads a workbook with safe examples, active worker codes and instructions', async () => {
    const w = await worker();
    const response = await a.get('/labour/logs/template').buffer(true).parse(binary).expect(200);
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(response.body);
    expect(wb.worksheets.map((s) => s.name)).toEqual(['Work Logs', 'Examples', 'Workers', 'Instructions']);
    expect(wb.getWorksheet('Work Logs')!.rowCount).toBe(1);
    expect(wb.getWorksheet('Work Logs')!.getRow(1).values).toEqual([undefined, 'Worker Code', 'Work Date', 'Start Time', 'End Time']);
    expect(wb.getWorksheet('Workers')!.getRow(2).getCell(1).text).toBe(w.code);
    const empty = await h.http().post('/api/v1/labour/logs/import').set('Authorization', `Bearer ${token}`).attach('file', response.body, 'template.xlsx');
    expect(empty.status).toBe(400);
    expect(empty.body.errors).toEqual(expect.arrayContaining([expect.objectContaining({ code: 'EMPTY_FILE' })]));
  });

  it('collects overnight, overlap and unknown-worker errors; saves nothing for any worker or cost target', async () => {
    const w = await worker(), other = await worker();
    const p = (await a.post('/projects', { name: 'Import project' }).expect(201)).body;
    const d = (await a.post(`/projects/${id(p)}/deliverables`, { name: 'Import desk', kind: 'furniture' }).expect(201)).body;
    const r = await upload([
      row(w.code, '2026-12-16', '09:00', '12:00'),
      row(w.code, '2026-12-16', '11:00', '13:00'),
      row(w.code, '2026-12-17', '23:00', '01:00'),
      row('NO-WORKER'),
      row(other.code, '2026-12-16', '09:00', '10:00'),
    ], false, token, { projectId: id(p), deliverableId: id(d) });
    expect(r.status).toBe(400);
    expect(r.body).toMatchObject({ imported: 0, code: 'LABOUR_VALIDATION' });
    expect(r.body.errors).toEqual(expect.arrayContaining([
      expect.objectContaining({ row: 3, workerCode: w.code, code: 'OVERLAPPING_FILE_ROWS', conflictingRow: 2 }),
      expect.objectContaining({ row: 4, code: 'END_BEFORE_START' }),
      expect.objectContaining({ row: 5, code: 'UNKNOWN_WORKER' }),
    ]));
    expect((await logs(w)).total).toBe(0);
    expect((await logs(other)).total).toBe(0);
    expect((await a.get(`/deliverables/${id(d)}`).expect(200)).body.laborCost ?? 0).toBe(0);
  });

  it('previews without saving, imports adjacent sessions and rejects repeat uploads against existing logs', async () => {
    const w = await worker(), other = await worker();
    const rows = [row(w.code), row(w.code, '2026-12-16', '12:00', '13:00'), row(other.code)];
    const preview = await upload(rows, true);
    expect(preview.status).toBe(201);
    expect(preview.body).toMatchObject({ imported: 0, valid: true, rows: [{ workerCode: w.code, hours: 3, cost: 300 }, { hours: 1, cost: 100 }, { hours: 3, cost: 300 }] });
    expect((await logs(w)).total).toBe(0);
    const saved = await upload(rows);
    expect(saved.status).toBe(201);
    expect(saved.body.imported).toBe(3);
    const again = await upload(rows);
    expect(again.status).toBe(400);
    expect(again.body.errors.every((e: any) => e.code === 'OVERLAPPING_LOG')).toBe(true);
    expect((await logs(w)).total).toBe(2);
    expect((await logs(other)).total).toBe(1);
  });

  it('applies the selected deliverable to every row and rejects mismatched or foreign assignments', async () => {
    const w = await worker(), other = await worker();
    const p = (await a.post('/projects', { name: 'Selected project' }).expect(201)).body;
    const d = (await a.post(`/projects/${id(p)}/deliverables`, { name: 'Selected desk', kind: 'furniture' }).expect(201)).body;
    const assignment = { projectId: id(p), deliverableId: id(d), confirmUnassigned: 'false' };
    const rows = [row(w.code), row(other.code)];
    const preview = await upload(rows, true, token, assignment);
    expect(preview.status).toBe(201);
    expect(preview.body.rows.every((r: any) => r.projectId === id(p) && r.deliverableId === id(d))).toBe(true);
    expect((await upload(rows, false, token, assignment)).status).toBe(201);
    expect((await logs(w)).items[0]).toMatchObject({ projectId: id(p), deliverableId: id(d), hours: 3, cost: 300 });
    expect((await logs(other)).items[0].deliverableId).toBe(id(d));
    expect((await a.get(`/deliverables/${id(d)}`).expect(200)).body.laborCost).toBe(600);
    const q = (await a.post('/projects', { name: 'Wrong project' }).expect(201)).body;
    const bad = await upload([row(w.code, '2026-12-17')], false, token, { projectId: id(q), deliverableId: id(d) });
    expect(bad.status).toBe(400);
    expect(bad.body.errors[0].code).toBe('INVALID_ASSIGNMENT');
    expect((await upload([row(w.code)], false, token, { deliverableId: 'not-an-id' })).status).toBe(400);
    const foreign = await h.createEnterprise('Foreign assignment', ['projects', 'inventory', 'labour'], 'foreign-assignment@test.test');
    const cross = await upload([row(w.code)], false, foreign.adminToken, { deliverableId: id(d) });
    expect(cross.status).toBe(400);
    expect(cross.body.errors[0].code).toBe('INVALID_ASSIGNMENT');
    expect((await logs(w)).total).toBe(1);
  });

  it('allows optional assignment after explicit confirmation, including project-only logs', async () => {
    const w = await worker();
    const rows = [row(w.code)];
    expect((await upload(rows, true, token, { confirmUnassigned: 'false' })).status).toBe(201);
    const denied = await upload(rows, false, token, { confirmUnassigned: 'false' });
    expect(denied.status).toBe(400);
    expect(denied.body).toMatchObject({ imported: 0, errors: [expect.objectContaining({ code: 'UNASSIGNED_CONFIRMATION_REQUIRED' })] });
    expect((await logs(w)).total).toBe(0);
    expect((await upload(rows)).status).toBe(201);
    expect((await logs(w)).items[0]).toMatchObject({ projectId: null, deliverableId: null, cost: 300 });
    const p = (await a.post('/projects', { name: 'Assign later' }).expect(201)).body;
    expect((await upload([row(w.code, '2026-12-17')], false, token, { projectId: id(p) })).status).toBe(201);
    expect((await logs(w)).items[0]).toMatchObject({ projectId: id(p), deliverableId: null });
  });

  it('rejects the previous template and extra columns; accepts native Excel date/time values', async () => {
    const w = await worker();
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet('Work Logs');
    ws.addRow(['Worker Code', 'Worker Name', 'Start Date', 'Start Time', 'End Date', 'End Time']);
    ws.addRow([w.code, '', '2026-12-16', '09:00', '2026-12-16', '12:00']);
    const old = await h.http().post('/api/v1/labour/logs/import?confirmUnassigned=true').set('Authorization', `Bearer ${token}`).attach('file', Buffer.from(await wb.xlsx.writeBuffer()), 'old.xlsx');
    expect(old.status).toBe(400);
    expect(old.body.errors[0].code).toBe('INVALID_HEADERS');
    const extra = await upload([row(w.code, undefined, undefined, undefined, { 4: 'unexpected assignment' })]);
    expect(extra.status).toBe(400);
    expect(extra.body.errors[0].code).toBe('EXTRA_COLUMN');
    expect((await logs(w)).total).toBe(0);
    const stray = await upload([row(w.code), ['', '', '', '', 'stray value']]);
    expect(stray.status).toBe(400);
    expect(stray.body.errors[0]).toMatchObject({ row: 3, code: 'EXTRA_COLUMN' });
    expect((await logs(w)).total).toBe(0);
    const native = await upload([[w.code, new Date('2026-12-16T00:00:00Z'), 9 / 24, 12 / 24]]);
    expect(native.status).toBe(201);
    expect((await logs(w)).items[0]).toMatchObject({ date: '2026-12-16', hours: 3 });
  });

  it('enforces same-day and overlaps on manual creates and edits in the company timezone', async () => {
    const w = await worker();
    const create = (startTime: string, endTime: string) => a.post('/labour/logs', { workerId: id(w), startTime, endTime });
    // Same UTC day, different India calendar dates.
    const crossing = await create('2026-12-20T18:00:00Z', '2026-12-20T19:00:00Z').expect(400);
    expect(crossing.body.errors[0].code).toBe('SAME_DAY_REQUIRED');
    // Different UTC dates, same India calendar date: permitted.
    const first = (await create('2026-12-20T23:00:00Z', '2026-12-21T00:00:00Z').expect(201)).body;
    const duplicate = await create('2026-12-20T23:30:00Z', '2026-12-21T00:30:00Z').expect(400);
    expect(duplicate.body.errors[0]).toMatchObject({ code: 'OVERLAPPING_LOG', conflictingLogId: id(first) });
    const next = (await create('2026-12-21T00:00:00Z', '2026-12-21T01:00:00Z').expect(201)).body;
    await a.put(`/labour/logs/${id(first)}`, { note: 'No self overlap' }).expect(200);
    const edit = await a.put(`/labour/logs/${id(next)}`, { startTime: '2026-12-20T23:59:00Z' }).expect(400);
    expect(edit.body.errors[0].code).toBe('OVERLAPPING_LOG');
    await a.put(`/labour/logs/${id(next)}`, { endTime: '2026-12-21T19:00:00Z' }).expect(400);
    expect((await logs(w)).items.find((l: any) => l.id === id(next)).hours).toBe(1);
    await a.post('/labour/logs', { workerId: id(w), startTime: '2026-12-22T09:00:00Z' }).expect(400);
  });

  it('rejects invalid dates, formulas, missing times, disabled workers and cross-company codes', async () => {
    const w = await worker(), inactive = await worker();
    await a.patch(`/labour/workers/${id(inactive)}`, { status: 'inactive' }).expect(200);
    const r = await upload([
      row(w.code, '2026-02-30'),
      row(w.code, '2026-12-16', '09:00', ''),
      row(w.code, '2026-12-16', '09:00', '12:00', { 3: { formula: '5+5', result: 10 } }),
      row(inactive.code),
    ]);
    expect(r.status).toBe(400);
    expect(r.body.errors.map((e: any) => e.code)).toEqual(expect.arrayContaining(['INVALID_DATE', 'INVALID_TIME', 'INVALID_CELL', 'INACTIVE_WORKER']));
    expect((await logs(w)).total).toBe(0);
    const foreign = await h.createEnterprise('Other Excel', ['labour'], 'other-excel@test.test');
    const cross = await upload([row(w.code)], false, foreign.adminToken);
    expect(cross.status).toBe(400);
    expect(cross.body.errors[0].code).toBe('UNKNOWN_WORKER');
    await h.http().get('/api/v1/labour/logs/template').expect(401);
  });

  it('blocks worker overlaps across different deliverables and unassigned logs, including edits', async () => {
    const w = await worker(), unassignedWorker = await worker();
    const p = (await a.post('/projects', { name: 'Overlap project' }).expect(201)).body;
    const d1 = (await a.post(`/projects/${id(p)}/deliverables`, { name: 'Desk', kind: 'furniture' }).expect(201)).body;
    const d2 = (await a.post(`/projects/${id(p)}/deliverables`, { name: 'Chair', kind: 'furniture' }).expect(201)).body;
    const rows = [row(w.code)];
    expect((await upload(rows, false, token, { deliverableId: id(d1) })).status).toBe(201);
    const across = await upload(rows, false, token, { deliverableId: id(d2) });
    expect(across.status).toBe(400);
    expect(across.body.errors[0].code).toBe('OVERLAPPING_LOG');
    expect((await upload(rows)).status).toBe(400);
    expect((await upload([row(unassignedWorker.code)])).status).toBe(201);
    const fromUnassigned = await upload([row(unassignedWorker.code)], false, token, { deliverableId: id(d1) });
    expect(fromUnassigned.status).toBe(400);
    expect(fromUnassigned.body.errors[0].code).toBe('OVERLAPPING_LOG');
    const next = (await a.post('/labour/logs', { workerId: id(w), deliverableId: id(d2), startTime: '2026-12-16T12:00:00+05:30', endTime: '2026-12-16T13:00:00+05:30' }).expect(201)).body;
    await a.put(`/labour/logs/${id(next)}`, { deliverableId: null, startTime: '2026-12-16T11:30:00+05:30' }).expect(400);
    expect((await logs(w)).total).toBe(2);
    expect((await a.get(`/deliverables/${id(d1)}`).expect(200)).body.laborCost).toBe(300);
    expect((await a.get(`/deliverables/${id(d2)}`).expect(200)).body.laborCost).toBe(100);
  });

  it('serializes concurrent manual writes and imports for the same worker', async () => {
    const w = await worker();
    const results = await Promise.all([
      a.post('/labour/logs', { workerId: id(w), startTime: '2026-12-24T09:00:00+05:30', endTime: '2026-12-24T12:00:00+05:30' }),
      upload([row(w.code, '2026-12-24')]),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual([201, 400]);
    expect((await logs(w)).total).toBe(1);
    const twice = await Promise.all([upload([row(w.code, '2026-12-25')]), upload([row(w.code, '2026-12-25')])]);
    expect(twice.map((r) => r.status).sort()).toEqual([201, 400]);
    expect((await logs(w)).total).toBe(2);
  });

  it('rolls back every log and cost if a later save fails', async () => {
    const w = await worker(), other = await worker();
    const p = (await a.post('/projects', { name: 'Atomic project' }).expect(201)).body;
    const d = (await a.post(`/projects/${id(p)}/deliverables`, { name: 'Atomic desk', kind: 'furniture' }).expect(201)).body;
    const service = h.app.get(ProjectsService);
    const real = service.bookCost.bind(service);
    let calls = 0;
    const spy = jest.spyOn(service, 'bookCost').mockImplementation(async (...args) => {
      if (++calls === 2) throw new Error('Simulated second cost write failure');
      return real(...args);
    });
    try {
      const r = await upload([row(w.code), row(other.code)], false, token, { deliverableId: id(d) });
      expect(r.status).toBe(500);
    } finally { spy.mockRestore(); }
    expect((await logs(w)).total).toBe(0);
    expect((await logs(other)).total).toBe(0);
    expect((await a.get(`/deliverables/${id(d)}`).expect(200)).body.laborCost ?? 0).toBe(0);
  });

  it('exports one row per worker with logs in the month, including inactive and piece-only workers, using saved amounts', async () => {
    const w = await worker(100), daily = await worker(800, 'daily'), piece = await worker(), monthly = await worker(20800, 'monthly'), absent = await worker();
    const r = await upload([
      row(w.code, '2026-11-01', '09:00', '11:00'), row(w.code, '2026-11-30', '12:00', '15:00'),
      row(daily.code, '2026-11-02', '09:00', '13:00'),
      row(monthly.code, '2026-11-04', '09:00', '11:00'),
      row(w.code, '2026-10-31'), row(w.code, '2026-12-01'),
    ]);
    expect(r.status).toBe(201);
    await a.post('/labour/logs', { workerId: id(piece), startTime: '2026-11-03T09:00:00+05:30', unitsCompleted: 5, pieceRate: 90 }).expect(201);
    await a.patch(`/labour/workers/${id(w)}`, { rate: 999, status: 'inactive' }).expect(200);
    const summary = (await a.get('/labour/logs/monthly-export?month=2026-11&format=json').expect(200)).body;
    expect(summary.items).toHaveLength(4);
    expect(summary.items).toEqual(expect.arrayContaining([
      expect.objectContaining({ workerCode: w.code, hours: 5, amount: 500, logs: 2 }),
      expect.objectContaining({ workerCode: daily.code, hours: 4, amount: 400 }),
      expect.objectContaining({ workerCode: piece.code, hours: 0, amount: 450, units: 5 }),
      expect.objectContaining({ workerCode: monthly.code, hours: 2, amount: 200 }),
    ]));
    expect(summary.items.some((r: any) => r.workerCode === absent.code)).toBe(false);
    expect(summary.totals).toEqual({ workers: 4, hours: 11, amount: 1550 });
    const response = await a.get('/labour/logs/monthly-export?month=2026-11').buffer(true).parse(binary).expect(200);
    expect(response.headers['content-disposition']).toContain('worker-pay-2026-11.xlsx');
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(response.body);
    expect(wb.getWorksheet('Monthly worker pay')!.getRow(6).getCell(6).value).toBe(1550);
    await a.get('/labour/logs/monthly-export?month=2026-13').expect(400);
    const empty = (await a.get('/labour/logs/monthly-export?month=2020-01&format=json').expect(200)).body;
    expect(empty).toMatchObject({ items: [], totals: { workers: 0, hours: 0, amount: 0 } });
  });
});
