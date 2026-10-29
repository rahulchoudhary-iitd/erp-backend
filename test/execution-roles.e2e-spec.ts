import { Harness, startHarness } from './helpers/harness';

const id = (x: any) => x.id ?? x._id;

describe('site execution: site roles, several stores, scoped visibility (e2e)', () => {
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

  it('assigns site roles by "Can be a ..." permission; the procurement manager of the site decides the store; people see only their own', async () => {
    const { adminToken } = await h.createEnterprise('RoleCo', ['execution'], 'admin@roles.test');
    const admin = h.api(adminToken);
    // the "Can be" permissions only - no blanket ones
    const sup = await person(adminToken, 'Sam Supervisor', 'sup@roles.test', ['execution.site_supervisor']);
    const sup2 = await person(adminToken, 'Sue Supervisor', 'sup2@roles.test', ['execution.site_supervisor']);
    const pm = await person(adminToken, 'Asha PM', 'pm@roles.test', ['execution.project_manager']);
    const pm2 = await person(adminToken, 'Bala PM', 'pm2@roles.test', ['execution.project_manager']);
    const proc = await person(adminToken, 'Priya Procurement', 'proc@roles.test', ['execution.procurement_manager', 'execution.procure']);
    const proc2 = await person(adminToken, 'Pavan Procurement', 'proc2@roles.test', ['execution.procurement_manager', 'execution.procure']);
    const st1 = await person(adminToken, 'Sita Store', 'st1@roles.test', ['execution.store_manager']);
    const st2 = await person(adminToken, 'Sunil Store', 'st2@roles.test', ['execution.store_manager']);
    const nobody = await person(adminToken, 'Nina Nothing', 'nobody@roles.test', ['projects.view_assigned']);
    const approver = await person(adminToken, 'Vikram Approver', 'boq@roles.test', ['execution.boq_approve']);

    // ---- stores: two of them, each with its own store manager
    const main = (await admin.get('/execution/stores').expect(200)).body[0];
    expect(main).toMatchObject({ name: 'Central store', isDefault: true });
    const yard = (await admin.post('/execution/stores', { name: 'Yard store' }).expect(201)).body;
    await admin.post('/execution/stores', { name: 'central STORE' }).expect(409); // names are unique
    await admin.patch(`/execution/stores/${id(main)}`, { managerId: nobody.id }).expect(400); // lacks "Can be a store manager"
    await admin.patch(`/execution/stores/${id(main)}`, { managerId: st1.id }).expect(200);
    await admin.patch(`/execution/stores/${id(yard)}`, { managerId: st2.id }).expect(200);
    await st1.api.post('/execution/stores', { name: 'Sneaky' }).expect(403); // needs "Manage stores"
    await st1.api.patch(`/execution/stores/${id(main)}`, { managerId: st1.id }).expect(403); // and "Assign" to change the manager
    const eligible = (await admin.get('/execution/eligible?role=store_manager').expect(200)).body.map((p: any) => p.name);
    expect(eligible).toEqual(expect.arrayContaining(['Sita Store', 'Sunil Store']));
    expect(eligible).not.toContain('Nina Nothing');

    // ---- sites: supervisor, project manager (level 1) and procurement manager (level 2) are assigned per site
    const cement = (await admin.post('/execution/items', { name: 'Cement', unit: 'bag' }).expect(201)).body;
    // quantities are changed by the manager of each store (the Admin holds every permission)
    await st1.api.post(`/execution/items/${id(cement)}/adjust`, { delta: 100, reason: 'opening', storeId: id(main), rate: 400 }).expect(201);
    await st1.api.post(`/execution/items/${id(cement)}/adjust`, { delta: 40, reason: 'not mine', storeId: id(yard), rate: 400 }).expect(403);
    await st2.api.post(`/execution/items/${id(cement)}/adjust`, { delta: 40, reason: 'moved to the yard', storeId: id(yard), rate: 400 }).expect(201);
    const A = id((await admin.post('/projects', { name: 'Tower A' }).expect(201)).body);
    const B = id((await admin.post('/projects', { name: 'Tower B' }).expect(201)).body);
    await admin.put(`/execution/sites/${A}/assignment`, { supervisorId: nobody.id }).expect(400); // not eligible
    await admin.put(`/execution/sites/${A}/assignment`, { managerId: sup.id }).expect(400); // a supervisor cannot be a project manager
    await admin.put(`/execution/sites/${A}/assignment`, { procurementManagerId: pm.id }).expect(400);
    await sup.api.put(`/execution/sites/${A}/assignment`, { supervisorId: sup.id }).expect(403); // assigning is a permission of its own
    await admin.put(`/execution/sites/${A}/assignment`, { supervisorId: sup.id, managerId: pm.id, procurementManagerId: proc.id }).expect(200);
    await admin.put(`/execution/sites/${B}/assignment`, { supervisorId: sup2.id, managerId: pm2.id, procurementManagerId: proc2.id }).expect(200);
    await admin.put(`/execution/sites/${A}/assignment`, { procurementManagerId: proc2.id }).expect(200); // changing one leaves the others
    expect((await admin.get('/execution/sites').expect(200)).body.find((s: any) => s.projectId === A)).toMatchObject({ supervisorId: sup.id, managerId: pm.id, procurementManagerId: proc2.id });
    await admin.put(`/execution/sites/${A}/assignment`, { procurementManagerId: proc.id }).expect(200);

    // each person's site list holds their own sites only
    expect((await sup.api.get('/execution/sites').expect(200)).body.map((s: any) => s.name)).toEqual(['Tower A']);
    expect((await proc2.api.get('/execution/sites').expect(200)).body.map((s: any) => s.name)).toEqual(['Tower B']);
    expect((await st1.api.get('/execution/sites').expect(200)).body).toHaveLength(0);

    // ---- BOQ so requests can be raised
    for (const [site, qty] of [[A, 60], [B, 40]] as const) {
      await admin.put(`/execution/sites/${site}/boq`, { lines: [{ kind: 'material', itemId: id(cement), qty, rate: 410 }] }).expect(200);
      await admin.post(`/execution/sites/${site}/boq/submit`).expect(201);
      await approver.api.post(`/execution/sites/${site}/boq/decision`, { approve: true }).expect(201);
    }
    // a site read is limited to the people with a part in it
    await sup2.api.get(`/execution/sites/${A}/stock`).expect(403);
    await sup.api.get(`/execution/sites/${A}/stock`).expect(200);
    await sup2.api.get(`/execution/sites/${A}/boq`).expect(403);
    await sup.api.get(`/execution/sites/${A}/boq`).expect(200);

    // ---- a request needs its level-1 approver
    const C = id((await admin.post('/projects', { name: 'Tower C' }).expect(201)).body);
    await admin.put(`/execution/sites/${C}/assignment`, { supervisorId: sup.id }).expect(200);
    await sup.api.post('/execution/requests', { projectId: C, lines: [{ itemId: id(cement), qty: 5 }] }).expect(400);
    await sup2.api.post('/execution/requests', { projectId: A, lines: [{ itemId: id(cement), qty: 5 }] }).expect(403); // not A's supervisor

    const req = (await sup.api.post('/execution/requests', { projectId: A, lines: [{ itemId: id(cement), qty: 50 }] }).expect(201)).body;
    const rid = id(req), lid = id(req.lines[0]);
    // level 1: only A's project manager; level 2 cannot start before it
    await pm2.api.post(`/execution/requests/${rid}/pm-decision`, { decisions: [{ lineId: lid, approve: true }] }).expect(403);
    await proc.api.post(`/execution/requests/${rid}/lines/${lid}/allocate`, { stores: [{ storeId: id(main), qty: 10 }] }).expect(400);
    // the right people see it, nobody else does
    expect((await pm.api.get('/execution/requests').expect(200)).body.items.map((r: any) => id(r))).toEqual([rid]);
    expect((await pm2.api.get('/execution/requests').expect(200)).body.items).toHaveLength(0);
    await pm2.api.get(`/execution/requests/${rid}`).expect(403);
    await sup2.api.get(`/execution/requests/${rid}`).expect(403);
    await pm.api.post(`/execution/requests/${rid}/pm-decision`, { decisions: [{ lineId: lid, approve: true }] }).expect(201);

    // level 2: the procurement manager of THIS site, and the store is theirs to choose
    await proc2.api.post(`/execution/requests/${rid}/lines/${lid}/allocate`, { stores: [{ storeId: id(main), qty: 10 }] }).expect(403); // procures for B
    await pm.api.post(`/execution/requests/${rid}/lines/${lid}/allocate`, { stores: [{ storeId: id(main), qty: 10 }] }).expect(403); // the level-1 approver cannot
    await proc.api.post(`/execution/requests/${rid}/lines/${lid}/allocate`, { fromStore: 10 }).expect(400); // two stores: say which
    await proc.api.post(`/execution/requests/${rid}/lines/${lid}/allocate`, { stores: [{ storeId: id(yard), qty: 41 }] }).expect(400); // the yard holds 40
    const av = (await proc.api.get(`/execution/availability?itemIds=${id(cement)}`).expect(200)).body;
    expect(av.items[id(cement)][id(main)]).toMatchObject({ qty: 100, free: 100 });
    expect(av.items[id(cement)][id(yard)]).toMatchObject({ qty: 40, free: 40 });
    await proc.api.post(`/execution/requests/${rid}/lines/${lid}/allocate`, { stores: [{ storeId: id(yard), qty: 30 }, { storeId: id(main), qty: 20 }] }).expect(201);
    expect((await proc.api.get(`/execution/availability?itemIds=${id(cement)}`).expect(200)).body.items[id(cement)][id(yard)]).toMatchObject({ qty: 40, free: 10 }); // 30 promised

    // the store managers each get their own dispatch, and see the request they serve (read-only)
    const q1 = (await st1.api.get('/execution/dispatches').expect(200)).body;
    const q2 = (await st2.api.get('/execution/dispatches').expect(200)).body;
    expect(q1).toHaveLength(1); expect(q1[0]).toMatchObject({ qty: 20, storeName: 'Central store' });
    expect(q2).toHaveLength(1); expect(q2[0]).toMatchObject({ qty: 30, storeName: 'Yard store' });
    expect((await sup.api.get('/execution/dispatches').expect(200)).body).toHaveLength(0);
    const detail = (await st2.api.get(`/execution/requests/${rid}`).expect(200)).body;
    expect(detail.lines[0].fulfilments.map((f: any) => [f.storeName, f.canDispatch])).toEqual(expect.arrayContaining([['Yard store', true], ['Central store', false]]));
    expect(detail.can).toMatchObject({ pmDecide: false, procurementDecide: false });
    expect((await pm.api.get(`/execution/requests/${rid}`).expect(200)).body.can).toMatchObject({ pmDecide: true });
    expect((await proc.api.get(`/execution/requests/${rid}`).expect(200)).body).toMatchObject({ procurementManagerName: 'Priya Procurement', managerName: 'Asha PM' });
    await st2.api.post(`/execution/dispatches/${id(q1[0])}/dispatch`).expect(403); // that is the central store's
    await st1.api.post(`/execution/dispatches/${id(q2[0])}/dispatch`).expect(403); // that is the yard's
    await st1.api.post(`/execution/dispatches/${id(q1[0])}/dispatch`).expect(201);
    await st2.api.post(`/execution/dispatches/${id(q2[0])}/dispatch`).expect(201);

    // receiving takes stock out of the store that provided it, at that store's cost
    await sup.api.post(`/execution/requests/${rid}/lines/${lid}/receive`, { fromStore: 50 }).expect(201);
    const stores = (await admin.get('/execution/stores').expect(200)).body;
    expect(stores.find((s: any) => s.name === 'Central store')).toMatchObject({ items: 1 });
    const stockMain = (await admin.get(`/execution/stores/${id(main)}/stock`).expect(200)).body;
    const stockYard = (await admin.get(`/execution/stores/${id(yard)}/stock`).expect(200)).body;
    expect(stockMain[0]).toMatchObject({ name: 'Cement', qty: 80 });
    expect(stockYard[0]).toMatchObject({ name: 'Cement', qty: 10 });
    const items = (await admin.get('/execution/items').expect(200)).body;
    expect(items[0]).toMatchObject({ storeQty: 90 });
    expect(items[0].stores.map((s: any) => [s.name, s.qty]).sort()).toEqual([['Central store', 80], ['Yard store', 10]]);
    // everyone in execution sees what each store holds (it informs their work), but not its value without the cost permission
    expect((await proc.api.get('/execution/items').expect(200)).body[0].stores[0].value).toBeUndefined();

    // each store's trail goes to its manager
    expect((await st2.api.get('/execution/transactions?scope=store').expect(200)).body.items.every((t: any) => t.storeName === 'Yard store')).toBe(true);
    expect((await st1.api.get('/execution/transactions?scope=store').expect(200)).body.items.every((t: any) => t.storeName === 'Central store')).toBe(true);
    expect((await st1.api.get(`/execution/transactions?scope=store&storeId=${id(yard)}`).expect(200)).body.items).toHaveLength(0);
    expect((await sup.api.get('/execution/transactions?scope=store').expect(200)).body.items).toHaveLength(0);
    expect((await sup.api.get('/execution/transactions?scope=site').expect(200)).body.items.length).toBeGreaterThan(0);
    expect((await sup2.api.get('/execution/transactions?scope=site').expect(200)).body.items).toHaveLength(0);

    // only a store's manager counts it
    await st1.api.post(`/execution/items/${id(cement)}/adjust`, { delta: -1, reason: 'damaged', storeId: id(yard) }).expect(403);
    await st1.api.post(`/execution/items/${id(cement)}/adjust`, { delta: -1, reason: 'damaged', storeId: id(main) }).expect(201);
    // a store holding stock cannot be closed
    await admin.patch(`/execution/stores/${id(yard)}`, { active: false }).expect(400);

    // ---- returns: the site's procurement manager decides which store takes it back
    const ret = (await sup.api.post('/execution/returns', { projectId: A, itemId: id(cement), qty: 5, reason: 'surplus' }).expect(201)).body;
    expect((await proc.api.get('/execution/returns').expect(200)).body).toHaveLength(1);
    expect((await proc2.api.get('/execution/returns').expect(200)).body).toHaveLength(0);
    await proc2.api.post(`/execution/returns/${id(ret)}/approve`, { toVendor: false, storeId: id(main) }).expect(403);
    await proc.api.post(`/execution/returns/${id(ret)}/approve`, { toVendor: false }).expect(400); // two stores: choose
    await proc.api.post(`/execution/returns/${id(ret)}/approve`, { toVendor: false, storeId: id(yard) }).expect(201);
    await st1.api.post(`/execution/returns/${id(ret)}/receive`, {}).expect(403);
    await st2.api.post(`/execution/returns/${id(ret)}/receive`, {}).expect(201);
    expect((await admin.get(`/execution/stores/${id(yard)}/stock`).expect(200)).body[0].qty).toBe(15);

    // ---- a PO into a chosen store: approved by another procurement manager, received by that store's manager
    const vendor = (await admin.post('/execution/vendors', { name: 'Shree Traders' }).expect(201)).body;
    const po = (await proc.api.post('/execution/pos', { vendorId: id(vendor), storeId: id(yard), lines: [{ itemId: id(cement), qty: 10, rate: 405 }] }).expect(201)).body;
    expect(po).toMatchObject({ storeName: 'Yard store' });
    await proc.api.post(`/execution/pos/${id(po)}/decision`, { approve: true }).expect(403); // raised it himself
    await proc2.api.post(`/execution/pos/${id(po)}/decision`, { approve: true }).expect(201);
    const lineId = id((await proc.api.get(`/execution/pos/${id(po)}`).expect(200)).body.lines[0]);
    await st1.api.post(`/execution/pos/${id(po)}/receive`, { lines: [{ lineId, qty: 10 }] }).expect(403);
    await st2.api.post(`/execution/pos/${id(po)}/receive`, { lines: [{ lineId, qty: 10 }] }).expect(201);
    expect((await admin.get(`/execution/stores/${id(yard)}/stock`).expect(200)).body[0].qty).toBe(25);
    // the PO is visible to who buys and who receives, not to unrelated site people
    expect((await st2.api.get('/execution/pos').expect(200)).body.items).toHaveLength(1);
    expect((await st1.api.get('/execution/pos').expect(200)).body.items).toHaveLength(0);
    expect((await sup2.api.get('/execution/pos').expect(200)).body.items).toHaveLength(0);

    // ---- people without a job in execution see nothing of it
    await nobody.api.get('/execution/requests').expect(403);
  });

  it('keeps working for roles that hold the older blanket permissions', async () => {
    const { adminToken } = await h.createEnterprise('LegacyCo', ['execution'], 'admin@legacy.test');
    const admin = h.api(adminToken);
    const store = await person(adminToken, 'Old Storekeeper', 'old@legacy.test', ['execution.store']);
    const proc = await person(adminToken, 'Old Procurement', 'oproc@legacy.test', ['execution.approve_procurement']);
    // blanket holders are eligible for the matching jobs and may act everywhere
    const eligible = (await admin.get('/execution/eligible?role=procurement_manager').expect(200)).body.map((p: any) => p.name);
    expect(eligible).toContain('Old Procurement');
    const main = (await admin.get('/execution/stores').expect(200)).body[0];
    await admin.patch(`/execution/stores/${id(main)}`, { managerId: store.id }).expect(200);
    expect((await proc.api.get('/execution/stores').expect(200)).body).toHaveLength(1);
  });
});
