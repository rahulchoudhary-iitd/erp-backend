import { getConnectionToken } from '@nestjs/mongoose';
import { Connection } from 'mongoose';
import { InventoryModule } from '../src/inventory/inventory.module';
import { Harness, startHarness } from './helpers/harness';

describe('furniture plants & stores (e2e)', () => {
  let h: Harness;
  beforeAll(async () => {
    h = await startHarness();
  });
  afterAll(async () => h.close());
  const id = (x: any) => x?._id ?? x?.id;

  async function person(adminToken: string, name: string, email: string, permissions: string[]) {
    const a = h.api(adminToken);
    const role = (await a.post('/roles', { name: `${name} role`, permissions }).expect(201)).body;
    const u = (await a.post('/users', { name, email, roleId: id(role) }).expect(201)).body;
    await h.http().post('/api/v1/auth/set-password').send({ token: new URL(u.setPasswordUrl).searchParams.get('token'), password: 'password1234' }).expect(200);
    return { id: id(u.user), api: h.api(await h.login(email, 'password1234')) };
  }

  it('plants with heads, stores with managers, requests from any store, roles scoped to their plant / store, store-to-plant report', async () => {
    const { adminToken } = await h.createEnterprise('Two Plants', ['inventory', 'procurement'], 'admin@plants.test');
    const a = h.api(adminToken);

    // a new enterprise starts with a Main plant and its Main store
    let pl = (await a.get('/inventory/plants').expect(200)).body;
    expect(pl.plants).toHaveLength(1);
    const main = pl.plants[0];
    expect(main).toMatchObject({ name: 'Main plant', stores: [expect.objectContaining({ name: 'Main store' })] });
    const mainStore = main.stores[0].id;
    expect(main.primaryStoreId).toBe(mainStore);

    // people
    const headB = await person(adminToken, 'Hari Head', 'head@plants.test', ['inventory.view', 'inventory.plant_head']);
    const keeper = await person(adminToken, 'Kiran Keeper', 'keeper@plants.test', ['inventory.view', 'inventory.store_manager']);
    const keeperB = await person(adminToken, 'Bina Keeper', 'keeperb@plants.test', ['inventory.view', 'inventory.store_manager']);
    const buyerB = await person(adminToken, 'Puja Buyer', 'buyer@plants.test', ['procurement.purchase_manager']);
    const maker = await person(adminToken, 'Mohan Maker', 'maker@plants.test', ['inventory.request', 'inventory.production_incharge', 'projects.view_assigned', 'deliverables.update']);
    const nobody = await person(adminToken, 'Nora Nobody', 'nobody@plants.test', ['inventory.view']);

    // plant B with its own store; roles only for eligible people who work there
    const plantB = id((await a.post('/inventory/plants', { name: 'Plant B', code: 'PB' }).expect(201)).body);
    const storeB = id((await a.post('/inventory/stores', { name: 'Store B1', plantId: plantB }).expect(201)).body);
    // opening stock goes in before the stores get managers (afterwards only a store's manager may change its quantities)
    const g = id((await a.post('/inventory/groups', { name: 'Boards' }).expect(201)).body);
    const c = id((await a.post('/inventory/categories', { groupId: g, name: 'Ply' }).expect(201)).body);
    const ply = id((await a.post('/inventory/items', { categoryId: c, name: 'Ply 18mm', unit: 'sheet', openingQty: 50, openingUnitCost: 2000, openingLocationId: mainStore }).expect(201)).body);
    const lam = id((await a.post('/inventory/items', { categoryId: c, name: 'Laminate', unit: 'sheet', openingQty: 20, openingUnitCost: 900, openingLocationId: storeB }).expect(201)).body);
    expect((await a.get('/inventory/plants').expect(200)).body.plants.find((p: any) => p.id === plantB).primaryStoreId).toBe(storeB); // first store becomes primary
    await a.post('/inventory/plants', { name: 'Plant B' }).expect(409);
    expect((await a.patch(`/inventory/plants/${plantB}`, { headId: nobody.id }).expect(400)).body.message).toMatch(/Can be a plant head/);
    await a.patch(`/inventory/plants/${plantB}`, { headId: headB.id, purchaseManagerId: buyerB.id }).expect(200);
    await a.patch(`/inventory/stores/${mainStore}`, { managerId: keeper.id }).expect(200);
    await a.patch(`/users/${keeperB.id}`, { plantIds: [plantB], allPlants: false }).expect(200);
    expect((await a.patch(`/inventory/stores/${mainStore}`, { managerId: keeperB.id }).expect(400)).body.message).toMatch(/does not work at Main plant/);
    await a.patch(`/inventory/stores/${storeB}`, { managerId: keeperB.id }).expect(200);
    expect((await a.get('/inventory/eligible').query({ role: 'store_manager', plantId: id(main) }).expect(200)).body.map((p: any) => p.name)).not.toContain('Bina Keeper');
    // taking the plant away from its store manager is refused
    expect((await a.patch(`/users/${keeperB.id}`, { plantIds: [], allPlants: false }).expect(400)).body.message).toMatch(/store manager of Store B1/);

    expect((await a.get('/inventory/stock').query({ plantId: plantB }).expect(200)).body.items.filter((i: any) => i.qty > 0).map((i: any) => i.name)).toEqual(['Laminate']);
    const avail = (await maker.api.get('/inventory/availability').query({ itemIds: `${ply},${lam}` }).expect(200)).body;
    expect(avail.items[ply][mainStore]).toBe(50);
    expect(avail.items[lam][storeB]).toBe(20);

    // a furniture deliverable is made at a plant by an eligible production in-charge
    const project = id((await a.post('/projects', { name: 'Hotel lobby' }).expect(201)).body);
    await a.post(`/projects/${project}/deliverables`, { name: 'Reception desk', kind: 'furniture', plantId: plantB, ownerId: nobody.id }).expect(400);
    const desk = id((await a.post(`/projects/${project}/deliverables`, { name: 'Reception desk', kind: 'furniture', plantId: plantB, ownerId: maker.id }).expect(201)).body);

    // Plant B requests ply from Plant A's Main store, laminate from its own store
    const req = (await maker.api.post('/inventory/requests', { deliverableId: desk, lines: [{ itemId: ply, qty: 10, storeId: mainStore }, { itemId: lam, qty: 5 }] }).expect(201)).body;
    expect(String(req.plantId)).toBe(plantB);
    expect(req.lines.map((l: any) => String(l.storeId))).toEqual([mainStore, storeB]); // default: the plant's primary store
    const rid = id(req);
    const lines = req.lines.map((l: any) => id(l));

    // only the head of Plant B (or a blanket approver) approves - and may send a line to another store
    await keeper.api.post(`/inventory/requests/${rid}/approve`, { lines: [{ lineId: lines[0], approvedQty: 10 }, { lineId: lines[1], approvedQty: 5 }] }).expect(403);
    let detail = (await headB.api.get(`/inventory/requests/${rid}`).expect(200)).body;
    expect(detail.can).toMatchObject({ approve: true, issueLines: [] });
    await headB.api.post(`/inventory/requests/${rid}/approve`, { lines: [{ lineId: lines[0], approvedQty: 10 }, { lineId: lines[1], approvedQty: 4, storeId: storeB }] }).expect(201);

    // each store's manager issues its own line only
    detail = (await keeper.api.get(`/inventory/requests/${rid}`).expect(200)).body;
    expect(detail.can.issueLines).toEqual([lines[0]]);
    expect(detail.lines[0].storeName).toBe('Main store');
    await keeper.api.post(`/inventory/requests/${rid}/lines/${lines[1]}/provide`, { qty: 4 }).expect(403);
    await headB.api.post(`/inventory/requests/${rid}/lines/${lines[0]}/provide`, { qty: 10 }).expect(403);
    await keeper.api.post(`/inventory/requests/${rid}/lines/${lines[0]}/provide`, { qty: 10 }).expect(201);
    await keeperB.api.post(`/inventory/requests/${rid}/lines/${lines[1]}/provide`, { qty: 4 }).expect(201);
    expect((await a.get('/inventory/stock').expect(200)).body.items.find((i: any) => i.name === 'Ply 18mm').qty).toBe(40);

    // lists follow the roles: the keeper of Main store sees this request, a stranger does not
    expect((await keeper.api.get('/inventory/requests').expect(200)).body.items.map((r: any) => r.id)).toContain(rid);
    await nobody.api.get('/inventory/requests').expect(403);

    // a return goes back to the store it came from; the plant head approves, that store's manager receives
    const ret = id((await maker.api.post('/inventory/returns', { itemId: ply, qty: 2, deliverableId: desk }).expect(201)).body);
    const rl = (await headB.api.get('/inventory/returns').expect(200)).body.items.find((x: any) => x.id === ret);
    expect(rl).toMatchObject({ toName: 'Main store', plantName: 'Plant B', can: { approve: true } });
    await keeper.api.post(`/inventory/returns/${ret}/approve`, {}).expect(403);
    await headB.api.post(`/inventory/returns/${ret}/approve`, {}).expect(201);
    await maker.api.post(`/inventory/returns/${ret}/dispatch`).expect(201);
    await keeperB.api.post(`/inventory/returns/${ret}/receive`).expect(403);
    await keeper.api.post(`/inventory/returns/${ret}/receive`).expect(201);

    // store -> plant report: Main store sent 10 sheets of ply to Plant B and got 2 back
    const rep = (await a.get('/inventory/reports/store-to-plant').expect(200)).body;
    const pair = rep.pairs.find((p: any) => p.store === 'Main store' && p.plant === 'Plant B');
    expect(pair).toMatchObject({ issuedValue: 20000, returnedValue: 4000, netValue: 16000 });
    expect(rep.items.find((r: any) => r.item === 'Ply 18mm' && r.plant === 'Plant B')).toMatchObject({ issuedQty: 10, returnedQty: 2, netQty: 8 });
    expect(rep.deliverables[0]).toMatchObject({ deliverable: 'Reception desk', project: 'Hotel lobby' });
    expect((await a.get('/inventory/reports/store-to-plant').query({ storeId: storeB }).expect(200)).body.pairs).toEqual([expect.objectContaining({ store: 'Store B1', plant: 'Plant B', netValue: 3600 })]);
    const xlsx = await a.get('/inventory/reports/store-to-plant').query({ format: 'xlsx' }).expect(200);
    expect(xlsx.headers['content-type']).toMatch(/spreadsheet/);

    // adjustments: raised by a store's manager for that store, decided by the head of its plant
    await keeperB.api.post('/inventory/adjustments', { itemId: ply, kind: 'decrease', qty: 1, reason: 'damaged', storeId: mainStore }).expect(403);
    const adj = id((await keeperB.api.post('/inventory/adjustments', { itemId: lam, kind: 'decrease', qty: 1, reason: 'damaged' }).expect(201)).body); // her one store
    await keeper.api.post(`/inventory/adjustments/${adj}/approve`).expect(403);
    await headB.api.post(`/inventory/adjustments/${adj}/approve`).expect(201);

    // purchase managers see their plant's purchasing
    const req2 = (await maker.api.post('/inventory/requests', { deliverableId: desk, lines: [{ itemId: lam, qty: 30 }] }).expect(201)).body;
    await headB.api.post(`/inventory/requests/${id(req2)}/approve`, { lines: [{ lineId: id(req2.lines[0]), approvedQty: 30 }] }).expect(201);
    const pr = (await keeperB.api.post('/procurement/requests/from-material-request', { requestId: id(req2), lineId: id(req2.lines[0]), qty: 16 }).expect(201)).body;
    expect(String(pr.plantId)).toBe(plantB);
    expect(String(pr.lines[0].deliverToLocationId)).toBe(storeB);
    expect((await buyerB.api.get('/procurement/requests').expect(200)).body.items.map((x: any) => x.id)).toContain(id(pr));
    const buyerA = await person(adminToken, 'Anil Buyer', 'buyera@plants.test', ['procurement.purchase_manager']);
    expect((await buyerA.api.get('/procurement/requests').expect(200)).body.items).toHaveLength(0);

    // people can be limited to some plants: they then only see those
    await a.patch(`/users/${maker.id}`, { plantIds: [plantB], allPlants: false }).expect(200);
    expect((await maker.api.get('/inventory/plants').expect(200)).body.plants.map((p: any) => p.name)).toEqual(['Plant B']);
    expect((await maker.api.get('/me/bootstrap').expect(200)).body.user.plants).toEqual([plantB]);
    // ...and cannot lose a plant they head
    expect((await a.patch(`/users/${headB.id}`, { plantIds: [id(main)], allPlants: false }).expect(400)).body.message).toMatch(/plant head of Plant B/);

    // a store holding stock cannot be closed; the primary store cannot move plant
    expect((await a.patch(`/inventory/stores/${mainStore}`, { active: false }).expect(400)).body.message).toMatch(/still holds stock/);
    await a.patch(`/inventory/stores/${storeB}`, { plantId: id(main) }).expect(400);
  });

  it('the one-time migration puts existing furniture data into a Main plant', async () => {
    const { adminToken, enterpriseId } = await h.createEnterprise('Legacy Co', ['inventory'], 'admin@legacy.test');
    const a = h.api(adminToken);
    const maker = await person(adminToken, 'Lata Maker', 'lata@legacy.test', ['inventory.request', 'inventory.production_incharge', 'projects.view_assigned']);
    const g = id((await a.post('/inventory/groups', { name: 'G' }).expect(201)).body);
    const c = id((await a.post('/inventory/categories', { groupId: g, name: 'C' }).expect(201)).body);
    const item = id((await a.post('/inventory/items', { categoryId: c, name: 'Glue', unit: 'can', openingQty: 5, openingUnitCost: 100 }).expect(201)).body);
    const project = id((await a.post('/projects', { name: 'P' }).expect(201)).body);
    const d = id((await a.post(`/projects/${project}/deliverables`, { name: 'Table', kind: 'furniture', ownerId: maker.id }).expect(201)).body);
    const req = id((await maker.api.post('/inventory/requests', { deliverableId: d, lines: [{ itemId: item, qty: 1 }] }).expect(201)).body);
    const legacyRole = id((await a.post('/roles', { name: 'Old storekeeper', permissions: ['inventory.issue', 'inventory.view'] }).expect(201)).body);

    // make it look like the data from before plants existed
    const db = h.app.get<Connection>(getConnectionToken()).db!;
    const eid = (await db.collection('users').findOne({ email: 'admin@legacy.test' }))!.enterpriseId;
    expect(String(eid)).toBe(String(enterpriseId));
    await db.collection('plants').deleteMany({ enterpriseId: eid });
    for (const col of ['stock_locations', 'deliverables', 'material_requests', 'stock_ledger']) await db.collection(col).updateMany({ enterpriseId: eid }, { $unset: { plantId: '' } });
    await db.collection('material_requests').updateMany({ enterpriseId: eid }, { $unset: { 'lines.$[].storeId': '' } });
    await db.collection('_migrations').deleteOne({ key: 'plants-v1' });

    await (h.app.get(InventoryModule) as any).plantsV1();
    const plant = await db.collection('plants').findOne({ enterpriseId: eid });
    expect(plant).toMatchObject({ name: 'Main plant' });
    const store = await db.collection('stock_locations').findOne({ enterpriseId: eid });
    expect(String(store!.plantId)).toBe(String(plant!._id));
    expect(String(plant!.primaryStoreId)).toBe(String(store!._id));
    expect(String((await db.collection('deliverables').findOne({ _id: (await db.collection('deliverables').findOne({ name: 'Table', enterpriseId: eid }))!._id }))!.plantId)).toBe(String(plant!._id));
    const r = await db.collection('material_requests').findOne({ enterpriseId: eid });
    expect(String(r!.plantId)).toBe(String(plant!._id));
    expect(String(r!.lines[0].storeId)).toBe(String(store!._id));
    expect(await db.collection('stock_ledger').countDocuments({ enterpriseId: eid, plantId: { $exists: false } })).toBe(0);
    expect((await db.collection('roles').findOne({ _id: (await db.collection('roles').findOne({ name: 'Old storekeeper', enterpriseId: eid }))!._id }))!.permissions).toContain('inventory.store_manager');
    void legacyRole;
    // and the old request still works end to end
    expect((await a.get(`/inventory/requests/${req}`).expect(200)).body.lines[0].storeName).toBe(store!.name);
  });
});
