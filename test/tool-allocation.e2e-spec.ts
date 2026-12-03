import { Harness, startHarness } from './helpers/harness';

describe('direct tool allocation (e2e)', () => {
  let h: Harness;
  beforeAll(async () => {
    h = await startHarness();
  });
  afterAll(async () => h.close());
  const id = (x: any) => x?._id ?? x?.id;

  it('a store keeper allocates a tool to a person for a deliverable; only that person accepts it, with comments on both sides', async () => {
    const { adminToken } = await h.createEnterprise('Alloc Co', ['inventory', 'procurement', 'costing'], 'admin@alloc.test');
    const a = h.api(adminToken);
    const g = (await a.post('/inventory/groups', { name: 'Equipment' }).expect(201)).body;
    const c = (await a.post('/inventory/categories', { groupId: g.id, name: 'Power tools' }).expect(201)).body;
    const drill = (await a.post('/inventory/items', { categoryId: c.id, name: 'Drill', unit: 'pcs', isTool: true, openingQty: 3, openingUnitCost: 5000 }).expect(201)).body;
    const ply = (await a.post('/inventory/items', { categoryId: c.id, name: 'Plywood', unit: 'sheet', openingQty: 5, openingUnitCost: 1000 }).expect(201)).body;
    const project = (await a.post('/projects', { name: 'Lobby', customer: { name: 'Acme' } }).expect(201)).body;
    const dl = (await a.post(`/projects/${id(project)}/deliverables`, { name: 'Reception desk', kind: 'furniture' }).expect(201)).body;

    const mk = async (name: string, email: string) => {
      const role = (await a.post('/roles', { name: `${name} role`, permissions: ['inventory.request'] }).expect(201)).body;
      const u = (await a.post('/users', { name, email, roleId: id(role) }).expect(201)).body;
      await h.http().post('/api/v1/auth/set-password').send({ token: new URL(u.setPasswordUrl).searchParams.get('token'), password: 'password1234' }).expect(200);
      return { id: id(u.user), api: h.api(await h.login(email, 'password1234')) };
    };
    const ravi = await mk('Ravi', 'ravi@alloc.test');
    const sita = await mk('Sita', 'sita@alloc.test');

    const body = { deliverableId: id(dl), itemId: id(drill), qty: 2, receiverId: ravi.id, comment: 'For the desk panels' };
    await ravi.api.post('/inventory/tools/allocate', body).expect(403); // no permission to issue
    await a.post('/inventory/tools/allocate', { ...body, itemId: id(ply) }).expect(400); // material is not a tool
    await a.post('/inventory/tools/allocate', { ...body, qty: 9 }).expect(400); // only 3 in stock
    const mv = (await a.post('/inventory/tools/allocate', body).expect(201)).body;

    // off the shelf, out on the deliverable, never a cost; waiting for Ravi
    expect((await a.get('/inventory/stock?kind=tools').expect(200)).body.items[0]).toMatchObject({ qty: 1, toolsOut: 2 });
    expect((await a.get(`/deliverables/${id(dl)}`).expect(200)).body.materialCost).toBe(0);
    let list = (await ravi.api.get('/inventory/tools/allocations').expect(200)).body;
    expect(list).toEqual([expect.objectContaining({ itemName: 'Drill', qty: 2, status: 'dispatched', receiverName: 'Ravi', comment: 'For the desk panels', canReceive: true, deliverableName: 'Reception desk', projectName: 'Lobby' })]);
    expect((await ravi.api.get('/inventory/movements/pending').expect(200)).body).toEqual([expect.objectContaining({ id: id(mv), allocated: true, comment: 'For the desk panels', forName: 'Reception desk' })]);

    // only the named person may accept
    await sita.api.post(`/inventory/movements/${id(mv)}/receive`, {}).expect(403);
    await a.post(`/inventory/movements/${id(mv)}/receive`, {}).expect(403);
    await ravi.api.post(`/inventory/movements/${id(mv)}/receive`, { comment: 'Both in good shape' }).expect(201);
    await ravi.api.post(`/inventory/movements/${id(mv)}/receive`, {}).expect(400); // already accepted

    list = (await a.get('/inventory/tools/allocations').expect(200)).body;
    expect(list[0]).toMatchObject({ status: 'received', receivedByName: 'Ravi', receiveComment: 'Both in good shape', canReceive: false });
    const held = (await a.get('/inventory/tools').expect(200)).body.items;
    expect(held).toEqual([expect.objectContaining({ name: 'Drill', deliverableName: 'Reception desk', outQty: 2, awaitingQty: 0, acceptedBy: ['Ravi'] })]);
    // and it comes back through the ordinary return
    await a.post('/inventory/returns', { itemId: id(drill), deliverableId: id(dl), qty: 2, condition: 'good' }).expect(201);
  });
});
