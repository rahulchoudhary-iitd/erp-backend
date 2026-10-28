import { Harness, startHarness } from './helpers/harness';

const id = (x: any) => x.id ?? x._id;

describe('BOQ changes across sites (e2e)', () => {
  let h: Harness;
  beforeAll(async () => {
    h = await startHarness();
  });
  afterAll(async () => h.close());

  async function person(adminToken: string, name: string, email: string, permissions: string[]) {
    const a = h.api(adminToken);
    const role = (await a.post('/roles', { name: `${name} role`, permissions }).expect(201)).body;
    const u = (await a.post('/users', { name, email, roleId: id(role) }).expect(201)).body;
    await h.http().post('/api/v1/auth/set-password').send({ token: new URL(u.setPasswordUrl).searchParams.get('token'), password: 'password1234' }).expect(200);
    return { id: id(u.user), api: h.api(await h.login(email, 'password1234')) };
  }

  it('lists change requests of every site with filters; site people see only their own sites', async () => {
    const { adminToken } = await h.createEnterprise('ChgCo', ['execution'], 'admin@chg.test');
    const admin = h.api(adminToken);
    const approver = await person(adminToken, 'Vikram Approver', 'boq@chg.test', ['execution.boq_approve']);
    const sup = await person(adminToken, 'Sam Supervisor', 'sup@chg.test', ['execution.site_supervisor']);
    const cement = (await admin.post('/execution/items', { name: 'Cement', unit: 'bag', storeQty: 10, openingRate: 400 }).expect(201)).body;
    const A = id((await admin.post('/projects', { name: 'Tower A' }).expect(201)).body);
    const B = id((await admin.post('/projects', { name: 'Tower B' }).expect(201)).body);
    await admin.put(`/execution/sites/${A}/assignment`, { supervisorId: sup.id }).expect(200);

    const lines: Record<string, string> = {};
    for (const site of [A, B]) {
      await admin.put(`/execution/sites/${site}/boq`, { lines: [{ kind: 'material', itemId: id(cement), qty: 100, rate: 410 }] }).expect(200);
      await admin.post(`/execution/sites/${site}/boq/submit`).expect(201);
      await approver.api.post(`/execution/sites/${site}/boq/decision`, { approve: true }).expect(201);
      lines[site] = (await admin.get(`/execution/sites/${site}/boq`).expect(200)).body.lines[0].id;
    }
    const c1 = (await admin.post(`/execution/sites/${A}/boq/changes`, { ops: [{ op: 'update', lineId: lines[A], qty: 150 }], reason: 'extra floor slab' }).expect(201)).body;
    await admin.post(`/execution/sites/${B}/boq/changes`, { ops: [{ op: 'update', lineId: lines[B], qty: 120 }], reason: 'client request' }).expect(201);
    await approver.api.post(`/execution/boq-changes/${id(c1)}/decision`, { approve: true }).expect(201);

    const all = (await admin.get('/execution/boq-changes').expect(200)).body;
    expect(all.total).toBe(2);
    expect(all.pending).toBe(1);
    expect(all.items.map((c: any) => c.projectName).sort()).toEqual(['Tower A', 'Tower B']);

    const pending = (await admin.get('/execution/boq-changes?status=pending').expect(200)).body;
    expect(pending.items.map((c: any) => c.projectName)).toEqual(['Tower B']);
    expect((await admin.get(`/execution/boq-changes?projectId=${A}`).expect(200)).body.total).toBe(1);
    expect((await admin.get('/execution/boq-changes?q=slab').expect(200)).body.items[0].reason).toBe('extra floor slab');
    expect((await admin.get('/execution/boq-changes?q=Cement').expect(200)).body.total).toBe(2); // matches the item in the lines
    expect((await admin.get('/execution/boq-changes?status=rejected').expect(200)).body.total).toBe(0);
    expect((await admin.get('/execution/boq-changes?from=2000-01-01&to=2000-01-02').expect(200)).body.total).toBe(0);
    await admin.get('/execution/boq-changes?status=bogus').expect(400);

    // the supervisor of Tower A sees Tower A's changes only (and no prices)
    const mine = (await sup.api.get('/execution/boq-changes').expect(200)).body;
    expect(mine.items.map((c: any) => c.projectName)).toEqual(['Tower A']);
    expect(mine.pending).toBe(0);
    expect(mine.items[0].amountDelta).toBeUndefined();
    expect((await sup.api.get(`/execution/boq-changes?projectId=${B}`).expect(200)).body.total).toBe(0);
  });
});
