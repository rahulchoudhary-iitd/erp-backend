import { Harness, startHarness } from './helpers/harness';

const id = (x: any) => x.id ?? x._id;

describe('labour: work logged first, project and deliverable given later (e2e)', () => {
  let h: Harness;
  beforeAll(async () => {
    h = await startHarness();
  });
  afterAll(async () => h.close());

  it('books the cost only once the log has a deliverable, and moves it when the deliverable changes', async () => {
    const { adminToken } = await h.createEnterprise('Later Ltd', ['projects', 'studio', 'inventory', 'labour'], 'admin@later.test');
    const a = h.api(adminToken);
    const P = id((await a.post('/projects', { name: 'Show flat' }).expect(201)).body);
    const Q = id((await a.post('/projects', { name: 'Villa' }).expect(201)).body);
    const d1 = id((await a.post(`/projects/${P}/deliverables`, { name: 'Wardrobe', kind: 'furniture' }).expect(201)).body);
    const d2 = id((await a.post(`/projects/${P}/deliverables`, { name: 'Bed', kind: 'furniture' }).expect(201)).body);
    const studio = id((await a.post(`/projects/${P}/deliverables`, { name: 'Concept', kind: 'studio' }).expect(201)).body);
    const labour = async (d: string) => (await a.get(`/deliverables/${d}`).expect(200)).body.laborCost ?? 0;

    const wid = id((await a.post('/labour/workers', { name: 'Ramesh', salaryType: 'hourly', rate: 200 }).expect(201)).body);
    const start = '2026-12-10T09:00:00+05:30';
    const end = '2026-12-10T11:00:00+05:30';

    // nothing chosen: the cost is worked out but booked nowhere
    const log = (await a.post('/labour/logs', { workerId: wid, startTime: start, endTime: end }).expect(201)).body;
    expect(log).toMatchObject({ cost: 400, deliverableId: null, projectId: null });
    // a project alone is kept; a deliverable must be a factory one, of that project
    const projOnly = (await a.post('/labour/logs', { workerId: wid, projectId: P, startTime: '2026-12-10T12:00:00+05:30', endTime: '2026-12-10T14:00:00+05:30' }).expect(201)).body;
    await a.post('/labour/logs', { workerId: wid, deliverableId: studio, startTime: start, endTime: end }).expect(400);
    await a.post('/labour/logs', { workerId: wid, projectId: Q, deliverableId: d1, startTime: start, endTime: end }).expect(400);

    let rows = (await a.get('/labour/logs?unassigned=true').expect(200)).body.items;
    expect(rows.map((r: any) => r.id).sort()).toEqual([id(log), id(projOnly)].sort());
    expect(rows.find((r: any) => r.id === id(projOnly))).toMatchObject({ projectId: P, projectName: 'Show flat', deliverableId: null });

    // given its deliverable later: booked then
    await a.put(`/labour/logs/${id(log)}`, { projectId: P, deliverableId: d1 }).expect(200);
    expect(await labour(d1)).toBe(400);
    // a time change on the same deliverable books only the difference
    await a.put(`/labour/logs/${id(log)}`, { endTime: '2026-12-10T10:00:00+05:30' }).expect(200);
    expect(await labour(d1)).toBe(200);
    // moved to another deliverable: the cost moves with it
    await a.put(`/labour/logs/${id(log)}`, { deliverableId: d2 }).expect(200);
    expect([await labour(d1), await labour(d2)]).toEqual([0, 200]);
    // cleared again: nothing booked anywhere
    await a.put(`/labour/logs/${id(log)}`, { projectId: null, deliverableId: null }).expect(200);
    expect(await labour(d2)).toBe(0);
    rows = (await a.get('/labour/logs?unassigned=true').expect(200)).body.items;
    expect(rows).toHaveLength(2);

    // a disabled worker cannot have work logged until enabled again; their existing logs can still be edited
    await a.patch(`/labour/workers/${wid}`, { status: 'inactive' }).expect(200);
    await a.post('/labour/logs', { workerId: wid, startTime: start, endTime: end }).expect(400);
    await a.put(`/labour/logs/${id(projOnly)}`, { note: 'checked' }).expect(200);
    expect((await a.get('/labour/workers?status=inactive').expect(200)).body.map((w: any) => w.name)).toEqual(['Ramesh']);
    await a.patch(`/labour/workers/${wid}`, { status: 'active' }).expect(200);
    await a.post('/labour/logs', { workerId: wid, startTime: '2026-12-11T09:00:00+05:30', endTime: '2026-12-11T11:00:00+05:30' }).expect(201);

    // deleting an unassigned log books nothing
    await a.del(`/labour/logs/${id(projOnly)}`).expect(200);
    await a.put(`/labour/logs/${id(log)}`, { deliverableId: d1 }).expect(200);
    const listed = (await a.get('/labour/logs').expect(200)).body.items.find((r: any) => r.id === id(log));
    expect(listed).toMatchObject({ deliverableName: 'Wardrobe', projectId: P, projectName: 'Show flat' });
    expect(await labour(d1)).toBe(200);
  });
});
