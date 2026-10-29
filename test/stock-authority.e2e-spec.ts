import { Harness, startHarness } from './helpers/harness';

const id = (x: any) => x.id ?? x._id;

describe('quantity changes belong to the store manager (e2e)', () => {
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

  it('furniture: opening balances and adjustments only for the stores you manage; uploads are all or nothing', async () => {
    const { adminToken } = await h.createEnterprise('Stock Auth', ['inventory'], 'admin@stockauth.test');
    const a = h.api(adminToken);
    const mainStore = (await a.get('/inventory/plants').expect(200)).body.plants[0].stores[0].id;
    const s2 = id((await a.post('/inventory/stores', { name: 'Yard', plantId: (await a.get('/inventory/plants').expect(200)).body.plants[0].id }).expect(201)).body);
    const s3 = id((await a.post('/inventory/stores', { name: 'Unmanaged', plantId: (await a.get('/inventory/plants').expect(200)).body.plants[0].id }).expect(201)).body);
    const perms = ['inventory.view', 'inventory.catalog', 'inventory.store_manager'];
    const kim = await person(adminToken, 'Kim Keeper', 'kim@stockauth.test', perms);
    const lee = await person(adminToken, 'Lee Keeper', 'lee@stockauth.test', perms);
    await a.patch(`/inventory/stores/${mainStore}`, { managerId: kim.id }).expect(200);
    await a.patch(`/inventory/stores/${s2}`, { managerId: lee.id }).expect(200);
    const g = id((await a.post('/inventory/groups', { name: 'Boards' }).expect(201)).body);
    const c = id((await a.post('/inventory/categories', { groupId: g, name: 'Ply' }).expect(201)).body);

    // creating an item: opening balance only in your own store
    await kim.api.post('/inventory/items', { categoryId: c, name: 'Ply A', unit: 'sheet', openings: [{ locationId: s2, qty: 5, unitCost: 10 }] }).expect(403); // Lee's store
    const clerk = await person(adminToken, 'Cal Clerk', 'cal@stockauth.test', ['inventory.view', 'inventory.catalog', 'inventory.adjust']); // catalog and adjust rights, but manages no store
    await clerk.api.post('/inventory/items', { categoryId: c, name: 'Ply B', unit: 'sheet', openings: [{ locationId: mainStore, qty: 5, unitCost: 10 }] }).expect(403); // only the store's manager (or the Admin)
    await kim.api.post('/inventory/items', { categoryId: c, name: 'Ply C', unit: 'sheet', openings: [{ locationId: mainStore, qty: 5, unitCost: 10 }, { locationId: s2, qty: 1, unitCost: 10 }] }).expect(403); // one store of two is not hers
    const stock = async (n: string) => (await a.get('/inventory/stock').expect(200)).body.items.find((i: any) => i.name === n);
    expect(await stock('Ply A')).toBeUndefined();
    expect(await stock('Ply C')).toBeUndefined();
    await kim.api.post('/inventory/items', { categoryId: c, name: 'Ply D', unit: 'sheet', openings: [{ locationId: mainStore, qty: 5, unitCost: 10 }] }).expect(201);
    // a store with no manager cannot be loaded by anyone but the Admin, until a manager is set
    const noMgr = (await clerk.api.post('/inventory/items', { categoryId: c, name: 'Ply F', unit: 'sheet', openings: [{ locationId: s3, qty: 2, unitCost: 10 }] }).expect(403)).body;
    expect(JSON.stringify(noMgr)).toMatch(/has no store manager yet/);
    await kim.api.post('/inventory/items', { categoryId: c, name: 'Ply F', unit: 'sheet', openings: [{ locationId: s3, qty: 2, unitCost: 10 }] }).expect(403);
    await a.post('/inventory/items', { categoryId: c, name: 'Ply E', unit: 'sheet', openings: [{ locationId: s3, qty: 2, unitCost: 10 }] }).expect(201); // the Admin holds every permission

    // the catalog sheet: a row for another store rejects the whole sheet
    const row = (name: string, store: string) => ({ group: 'Boards', category: 'Ply', name, unit: 'sheet', stores: [{ store, qty: 3, unitCost: 10 }] });
    const p = (await kim.api.post('/inventory/import', { preview: true, rows: [row('Imp 1', 'Main store'), row('Imp 2', 'Yard')] }).expect(201)).body;
    expect(p.ok).toBe(false);
    expect(p.rows[0].errors).toEqual([]);
    expect(p.rows[1].errors.join(' ')).toMatch(/Only the store manager of Yard/);
    await kim.api.post('/inventory/import', { rows: [row('Imp 1', 'Main store'), row('Imp 2', 'Yard')] }).expect(400);
    expect(await stock('Imp 1')).toBeUndefined();
    await kim.api.post('/inventory/import', { rows: [row('Imp 1', 'Main store')] }).expect(201);

    // adjustments by hand: only for your own store
    const ply = (await stock('Ply D')).id ?? (await stock('Ply D'))._id;
    await kim.api.post('/inventory/adjustments', { itemId: ply, kind: 'increase', qty: 1, reason: 'found', storeId: s2 }).expect(403);
    await clerk.api.post('/inventory/adjustments', { itemId: ply, kind: 'increase', qty: 1, reason: 'found', storeId: mainStore }).expect(403);
    await clerk.api.post('/inventory/adjustments', { itemId: ply, kind: 'increase', qty: 1, reason: 'found', storeId: s3 }).expect(403); // no manager yet
    await kim.api.post('/inventory/adjustments', { itemId: ply, kind: 'increase', qty: 1, reason: 'found', storeId: mainStore }).expect(201);

    // the upload: item, store, increase / decrease, qty, price
    const up = (item: string, store: string, kind: string, qty: any, price?: any, extra: any = {}) => ({ item, store, kind, qty, price, ...extra });
    const sheet = [up('Ply D', 'Main store', 'Increase', 4, 12), up('Ply D', 'Yard', 'Increase', 2, 12), up('Ply D', 'Main store', 'Decrease', 2), up('Nothing', 'Main store', 'Increase', 1, 1), up('Ply E', 'Main store', 'Up', 1, 1), up('Ply D', 'Main store', 'Decrease', 999)];
    const bad = (await kim.api.post('/inventory/adjustments/import', { preview: true, rows: sheet }).expect(201)).body;
    expect(bad.ok).toBe(false);
    const err = (n: number) => bad.rows[n].errors.join(' | ');
    expect(err(0)).toBe('');
    expect(err(1)).toMatch(/Only the store manager of Yard/);
    expect(err(2)).toMatch(/Same item and store as row 2/); // Ply D at Main store twice
    expect(err(3)).toMatch(/"Nothing" is not in the catalog/);
    expect(err(4)).toMatch(/"Up" is not increase or decrease/);
    expect(err(5)).toMatch(/Only \d+ sheet of Ply D in Main store|Same item and store/);
    await kim.api.post('/inventory/adjustments/import', { rows: sheet }).expect(400);
    // price rules
    const rules = (await kim.api.post('/inventory/adjustments/import', { preview: true, rows: [up('Ply D', 'Main store', 'Increase', 1), up('Ply E', 'Unmanaged', 'Decrease', 1, 5)] }).expect(201)).body;
    expect(rules.rows[0].errors.join(' ')).toMatch(/Price is missing/);
    expect(rules.rows[1].errors.join(' ')).toMatch(/Price is given for a decrease/);
    // a clean sheet raises one pending request per row, carrying its price
    const before = (await a.get('/inventory/adjustments').expect(200)).body.items.length;
    const ok = (await kim.api.post('/inventory/adjustments/import', { rows: [up('Ply D', 'Main store', 'Increase', 4, 12, { reason: 'Recount' }), up('Ply E', 'Main store', 'Increase', 1, 3)] }).expect(201)).body;
    expect(ok).toMatchObject({ ok: true, created: 2 });
    const list = (await a.get('/inventory/adjustments').expect(200)).body.items;
    expect(list.length).toBe(before + 2);
    const mine = list.find((x: any) => x.reason === 'Recount');
    expect(mine).toMatchObject({ status: 'pending', kind: 'increase', qty: 4, unitCost: 12 });
    // approving an uploaded increase brings the stock in at the uploaded price
    await a.post(`/inventory/adjustments/${id(mine)}/approve`).expect(201);
    const after = await stock('Ply D');
    expect(after.qty).toBe(9); // 5 opening + 4 (the other requests are still pending)
    expect(after.value).toBeCloseTo(5 * 10 + 4 * 12, 2);
  });

  it('execution: opening stock and adjustments only for the stores you manage; the upload is all or nothing', async () => {
    const { adminToken } = await h.createEnterprise('Exec Auth', ['execution'], 'admin@execauth.test');
    const a = h.api(adminToken);
    const main = (await a.get('/execution/stores').expect(200)).body[0];
    const yard = (await a.post('/execution/stores', { name: 'Yard store' }).expect(201)).body;
    const open = (await a.post('/execution/stores', { name: 'Open store' }).expect(201)).body;
    const perms = ['execution.store_manager', 'execution.catalog'];
    const kim = await person(adminToken, 'Kim Store', 'kim@execauth.test', perms);
    const lee = await person(adminToken, 'Lee Store', 'lee@execauth.test', perms);
    await a.patch(`/execution/stores/${id(main)}`, { managerId: kim.id }).expect(200);
    await a.patch(`/execution/stores/${id(yard)}`, { managerId: lee.id }).expect(200);
    const items = async () => (await a.get('/execution/items').expect(200)).body;

    // new item: opening stock only in your own store
    await kim.api.post('/execution/items', { name: 'Sand', unit: 'cft', openings: [{ storeId: id(yard), qty: 5, rate: 10 }] }).expect(403);
    const clerk = await person(adminToken, 'Cal Clerk', 'cal@execauth.test', ['execution.catalog']); // catalog rights, manages no store
    await clerk.api.post('/execution/items', { name: 'Sand', unit: 'cft', openings: [{ storeId: id(main), qty: 5, rate: 10 }] }).expect(403);
    expect(JSON.stringify((await kim.api.post('/execution/items', { name: 'Sand', unit: 'cft', openings: [{ storeId: id(open), qty: 5, rate: 10 }] }).expect(403)).body)).toMatch(/has no store manager yet/);
    expect((await items()).find((i: any) => i.name === 'Sand')).toBeUndefined();
    await kim.api.post('/execution/items', { name: 'Sand', unit: 'cft', openings: [{ storeId: id(main), qty: 5, rate: 10 }] }).expect(201);
    await a.post('/execution/items', { name: 'Brick', unit: 'nos', openings: [{ storeId: id(open), qty: 9, rate: 6 }] }).expect(201); // nobody manages it, but the Admin holds every permission

    // the item import
    const row = (name: string, store: string) => ({ name, unit: 'nos', stores: [{ store, qty: 2, rate: 3 }] });
    const p = (await kim.api.post('/execution/items/import', { preview: true, rows: [row('Imp 1', 'Central store'), row('Imp 2', 'Yard store')] }).expect(201)).body;
    expect(p.ok).toBe(false);
    expect(p.rows[1].errors.join(' ')).toMatch(/Only the store manager of Yard store/);
    await kim.api.post('/execution/items/import', { rows: [row('Imp 1', 'Central store'), row('Imp 2', 'Yard store')] }).expect(400);
    expect((await items()).find((i: any) => i.name === 'Imp 1')).toBeUndefined();

    // the adjustment upload
    const sand = (await items()).find((i: any) => i.name === 'Sand');
    const up = (item: string, store: string, kind: string, qty: any, price?: any) => ({ item, store, kind, qty, price });
    const bad = (await kim.api.post('/execution/items/adjust-import', { preview: true, rows: [up('Sand', 'Central store', 'increase', 3, 11), up('Sand', 'Yard store', 'increase', 1, 11), up('Sand', 'Open store', 'decrease', 1), up('Gone', 'Central store', 'increase', 1, 1)] }).expect(201)).body;
    expect(bad.ok).toBe(false);
    expect(bad.rows[0].errors).toEqual([]);
    expect(bad.rows[1].errors.join(' ')).toMatch(/Only the store manager of Yard store/);
    expect(bad.rows[3].errors.join(' ')).toMatch(/not in the catalog/);
    await kim.api.post('/execution/items/adjust-import', { rows: [up('Sand', 'Central store', 'increase', 3, 11), up('Sand', 'Yard store', 'increase', 1, 11)] }).expect(400);
    expect((await items()).find((i: any) => i.name === 'Sand').storeQty).toBe(5);
    const ok = (await kim.api.post('/execution/items/adjust-import', { rows: [up('Sand', 'Central store', 'increase', 3, 11), up('Brick', 'Open store', 'increase', 1, 1)] }).expect(400)).body;
    expect(JSON.stringify(ok)).toMatch(/Nothing was adjusted/); // Open store has no manager, and Kim does not hold the blanket store permission
    // a blank store means the one store you manage
    expect((await kim.api.post('/execution/items/adjust-import', { preview: true, rows: [up('Sand', '', 'increase', 1, 1)] }).expect(201)).body.rows[0]).toMatchObject({ store: 'Central store', errors: [] });
    await kim.api.post('/execution/items/adjust-import', { rows: [up('Sand', 'Central store', 'increase', 3, 11), up('Sand', 'Central store', 'decrease', 1)] }).expect(400); // one row per item and store
    const done = (await kim.api.post('/execution/items/adjust-import', { rows: [up('Sand', 'Central store', 'increase', 3, 11)] }).expect(201)).body;
    expect(done).toMatchObject({ ok: true, adjusted: 1 });
    expect((await items()).find((i: any) => i.name === 'Sand').storeQty).toBe(8);
    expect(sand).toBeDefined();
    // the Admin may adjust any store, managed or not
    expect((await a.post('/execution/items/adjust-import', { rows: [up('Sand', 'Yard store', 'increase', 1, 11), up('Brick', 'Open store', 'decrease', 1)] }).expect(201)).body).toMatchObject({ ok: true, adjusted: 2 });
  });
});
