import { Harness, startHarness } from './helpers/harness';

const id = (x: any) => x.id ?? x._id;

describe('site execution: several supervisors on one site (e2e)', () => {
  let h: Harness;
  beforeAll(async () => {
    h = await startHarness();
  });
  afterAll(async () => h.close());

  async function person(adminToken: string, name: string, email: string, permissions: string[]) {
    const a = h.api(adminToken);
    const role = (await a.post('/roles', { name: `${name} role`, permissions }).expect(201)).body;
    const u = (await a.post('/users', { name, email, roleId: id(role) }).expect(201)).body;
    const token = new URL(u.setPasswordUrl).searchParams.get('token');
    await h.http().post('/api/v1/auth/set-password').send({ token, password: 'password1234' }).expect(200);
    return { id: id(u.user), api: h.api(await h.login(email, 'password1234')) };
  }

  it('assigns a list of supervisors; each of them acts for the site', async () => {
    const { adminToken } = await h.createEnterprise('MultiSupCo', ['execution'], 'admin@multisup.test');
    const admin = h.api(adminToken);
    const s1 = await person(adminToken, 'Sam One', 's1@multisup.test', ['execution.site_supervisor']);
    const s2 = await person(adminToken, 'Sue Two', 's2@multisup.test', ['execution.site_supervisor']);
    const s3 = await person(adminToken, 'Sid Three', 's3@multisup.test', ['execution.site_supervisor']);
    const pm = await person(adminToken, 'Asha PM', 'pm@multisup.test', ['execution.project_manager']);
    const nobody = await person(adminToken, 'Nina Nothing', 'nobody@multisup.test', ['projects.view_assigned']);
    const approver = await person(adminToken, 'Vikram Approver', 'boq@multisup.test', ['execution.boq_approve']);

    const A = id((await admin.post('/projects', { name: 'Tower A' }).expect(201)).body);
    // everyone in the list must be eligible
    await admin.put(`/execution/sites/${A}/assignment`, { supervisorIds: [s1.id, nobody.id] }).expect(400);
    await admin.put(`/execution/sites/${A}/assignment`, { supervisorIds: [s1.id, s2.id, s1.id], managerId: pm.id }).expect(200);
    const site = (await admin.get('/execution/sites').expect(200)).body.find((s: any) => s.projectId === A);
    expect(site.supervisorIds).toEqual([s1.id, s2.id]); // duplicates dropped
    expect(site.supervisors.map((p: any) => p.name)).toEqual(['Sam One', 'Sue Two']);
    expect(site).toMatchObject({ supervisorId: s1.id, managerId: pm.id });

    // both see the site, the third does not
    expect((await s1.api.get('/execution/sites').expect(200)).body.map((s: any) => s.name)).toEqual(['Tower A']);
    expect((await s2.api.get('/execution/sites').expect(200)).body.map((s: any) => s.name)).toEqual(['Tower A']);
    expect((await s3.api.get('/execution/sites').expect(200)).body).toHaveLength(0);

    const cement = (await admin.post('/execution/items', { name: 'Cement', unit: 'bag' }).expect(201)).body;
    await admin.put(`/execution/sites/${A}/boq`, { lines: [{ kind: 'material', itemId: id(cement), qty: 100, rate: 410 }] }).expect(200);
    await admin.post(`/execution/sites/${A}/boq/submit`).expect(201);
    await approver.api.post(`/execution/sites/${A}/boq/decision`, { approve: true }).expect(201);

    // either supervisor raises requests; the other can see and receive them
    const r1 = (await s1.api.post('/execution/requests', { projectId: A, lines: [{ itemId: id(cement), qty: 5 }] }).expect(201)).body;
    await s2.api.post('/execution/requests', { projectId: A, lines: [{ itemId: id(cement), qty: 5 }] }).expect(201);
    await s3.api.post('/execution/requests', { projectId: A, lines: [{ itemId: id(cement), qty: 5 }] }).expect(403);
    const seen = (await s2.api.get(`/execution/requests/${id(r1)}`).expect(200)).body;
    expect(seen.can).toMatchObject({ receive: true, cancel: false });
    expect(seen.supervisorName).toBe('Sam One, Sue Two');

    // a list of one changes nothing else; the older single field still works and replaces the list
    await admin.put(`/execution/sites/${A}/assignment`, { supervisorIds: [s3.id] }).expect(200);
    expect((await admin.get('/execution/sites').expect(200)).body.find((s: any) => s.projectId === A)).toMatchObject({ supervisorIds: [s3.id], managerId: pm.id });
    await s1.api.post('/execution/requests', { projectId: A, lines: [{ itemId: id(cement), qty: 5 }] }).expect(403);
    await admin.put(`/execution/sites/${A}/assignment`, { supervisorId: s2.id }).expect(200);
    expect((await admin.get('/execution/sites').expect(200)).body.find((s: any) => s.projectId === A).supervisorIds).toEqual([s2.id]);
    await admin.put(`/execution/sites/${A}/assignment`, { supervisorIds: [] }).expect(200);
    expect((await admin.get('/execution/sites').expect(200)).body.find((s: any) => s.projectId === A)).toMatchObject({ supervisorIds: [], supervisorId: null, supervisor: null });
  });
});
