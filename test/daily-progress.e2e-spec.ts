import { Harness, startHarness } from './helpers/harness';

describe('daily factory progress report (e2e)', () => {
  let h: Harness;
  beforeAll(async () => {
    h = await startHarness();
  });
  afterAll(async () => h.close());
  const id = (x: any) => x?._id ?? x?.id;

  it('shows, for one day, progress moved, stage changes, material issued and notes per factory deliverable', async () => {
    const { adminToken, adminId } = await h.createEnterprise('Daily Co', ['inventory', 'procurement', 'costing'], 'admin@daily.test');
    const a = h.api(adminToken);
    const g = (await a.post('/inventory/groups', { name: 'Raw' }).expect(201)).body;
    const c = (await a.post('/inventory/categories', { groupId: g.id, name: 'Boards' }).expect(201)).body;
    const ply = (await a.post('/inventory/items', { categoryId: c.id, name: 'Plywood', unit: 'sheet', openingQty: 10, openingUnitCost: 1000 }).expect(201)).body;
    const project = (await a.post('/projects', { name: 'Lobby', customer: { name: 'Acme' } }).expect(201)).body;
    const desk = id((await a.post(`/projects/${id(project)}/deliverables`, { name: 'Reception desk', kind: 'furniture' }).expect(201)).body);
    const idle = id((await a.post(`/projects/${id(project)}/deliverables`, { name: 'Idle cabinet', kind: 'furniture' }).expect(201)).body);
    await a.patch(`/deliverables/${desk}`, { ownerId: adminId }).expect(200);

    await a.put(`/deliverables/${desk}/progress`, { done: 10, total: 40, unit: 'panels' }).expect(200);
    await a.put(`/deliverables/${desk}/progress`, { done: 20, total: 40, unit: 'panels' }).expect(200);
    await a.post(`/deliverables/${desk}/comments`, { body: 'Panels cut, edging tomorrow' }).expect(201);
    const req = (await a.post('/inventory/requests', { deliverableId: desk, lines: [{ itemId: ply.id, qty: 4 }] }).expect(201)).body;
    await a.post(`/inventory/requests/${id(req)}/approve`, { lines: [{ lineId: id(req.lines[0]), approvedQty: 4 }] }).expect(201);
    await a.post(`/inventory/requests/${id(req)}/lines/${id(req.lines[0])}/provide`, { qty: 4 }).expect(201);

    const today = new Date().toISOString().slice(0, 10);
    const r = (await a.get(`/reports/daily-progress?date=${today}`).expect(200)).body;
    expect(r.rows).toHaveLength(1); // the idle deliverable did nothing
    expect(r.rows[0]).toMatchObject({ deliverable: 'Reception desk', project: 'Lobby', progressNow: 50, materialIssued: 4000, progressPoints: 50 });
    expect(r.rows[0].progressMoved).toBe('by status → 20 of 40 panels (50%)');
    expect(r.rows[0].notes).toEqual([expect.stringContaining('Panels cut, edging tomorrow')]);
    expect(r.summary).toMatchObject({ projects: 1, deliverables: 1, progressed: 1, materialIssued: 4000 });
    expect(idle).toBeTruthy();

    // the dashboard carries today's summary for people who may see the report
    const dash = (await a.get('/dashboard').expect(200)).body;
    expect(dash.factoryToday).toMatchObject({ summary: { deliverables: 1, progressed: 1 }, more: 0, rows: [expect.objectContaining({ deliverable: 'Reception desk', progressNow: 50 })] });

    // another day is empty; the sheet downloads; a bad date is refused
    expect((await a.get('/reports/daily-progress?date=2020-01-01').expect(200)).body.rows).toEqual([]);
    await a.get(`/reports/daily-progress?date=${today}&format=xlsx`).expect(200);
    await a.get('/reports/daily-progress?date=yesterday').expect(400);
  });
});
