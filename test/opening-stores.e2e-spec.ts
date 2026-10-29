import { Harness, startHarness } from './helpers/harness';

const id = (x: any) => x.id ?? x._id;

describe('opening balances in several stores (e2e)', () => {
  let h: Harness;
  beforeAll(async () => {
    h = await startHarness();
  });
  afterAll(async () => h.close());

  it('furniture: an item and a sheet can open stock in every store at once; anything wrong rejects it all', async () => {
    const { adminToken } = await h.createEnterprise('Multi Furn', ['inventory'], 'admin@multifurn.test');
    const a = h.api(adminToken);
    const main = (await a.get('/inventory/plants').expect(200)).body;
    const plant = (await a.post('/inventory/plants', { name: 'Plant 1', code: 'P1' }).expect(201)).body;
    const s1 = (await a.post('/inventory/stores', { name: 'Yard', plantId: id(plant) }).expect(201)).body;
    const s2 = (await a.post('/inventory/stores', { name: 'Showroom', plantId: id(plant) }).expect(201)).body;
    expect(main).toBeDefined();
    const g = (await a.post('/inventory/groups', { name: 'Wood' }).expect(201)).body;
    const cat = (await a.post('/inventory/categories', { groupId: id(g), name: 'Ply' }).expect(201)).body;
    const stockOf = async (name: string) => (await a.get('/inventory/stock').expect(200)).body.items.find((i: any) => i.name === name);

    // by hand: two stores, each with its own quantity and cost
    await a.post('/inventory/items', { categoryId: id(cat), name: 'Ply 18mm', unit: 'sheet', openings: [{ locationId: id(s1), qty: 10, unitCost: 100 }, { locationId: id(s2), qty: 5, unitCost: 120 }] }).expect(201);
    const ply = await stockOf('Ply 18mm');
    expect(ply.qty).toBe(15);
    expect(ply.locations.map((l: any) => [l.name ?? l.locationName, l.qty]).sort()).toEqual([['Showroom', 5], ['Yard', 10]]);
    // wrong: a store twice, zero quantity, a missing cost - and the item is not created
    await a.post('/inventory/items', { categoryId: id(cat), name: 'Bad 1', unit: 'x', openings: [{ locationId: id(s1), qty: 1, unitCost: 1 }, { locationId: id(s1), qty: 2, unitCost: 1 }] }).expect(400);
    await a.post('/inventory/items', { categoryId: id(cat), name: 'Bad 2', unit: 'x', openings: [{ locationId: id(s1), qty: 0, unitCost: 1 }] }).expect(400);
    expect(await stockOf('Bad 1')).toBeUndefined();
    expect(await stockOf('Bad 2')).toBeUndefined();

    // a sheet with "Qty (Store)" / "Unit cost (Store)" columns
    const row = (name: string, extra: any = {}) => ({ group: 'Wood', category: 'Ply', name, unit: 'sheet', stores: [{ store: 'Yard', qty: 4, unitCost: 50 }, { store: 'Showroom', qty: 6, unitCost: 55 }], ...extra });
    let p = (await a.post('/inventory/import', { preview: true, rows: [row('Ply 12mm')] }).expect(201)).body;
    expect(p.ok).toBe(true);
    expect(p.rows[0]).toMatchObject({ openingQty: 10, value: 4 * 50 + 6 * 55 });
    expect(p.rows[0].openings.map((o: any) => o.store)).toEqual(['Yard', 'Showroom']);
    // one bad cell rejects every row
    const bad = [row('Ply 6mm'), row('Ply 4mm', { stores: [{ store: 'Yard', qty: 4 }, { store: 'Nowhere', qty: 1, unitCost: 1 }, { store: 'Showroom', unitCost: 9 }] })];
    p = (await a.post('/inventory/import', { preview: true, rows: bad }).expect(201)).body;
    expect(p.ok).toBe(false);
    const errs = p.rows[1].errors.join(' | ');
    expect(errs).toMatch(/Unit cost \(Yard\) is missing/);
    expect(errs).toMatch(/Store "Nowhere" does not exist/);
    expect(errs).toMatch(/Unit cost \(Showroom\) is given but Qty \(Showroom\) is missing/);
    await a.post('/inventory/import', { rows: bad }).expect(400);
    expect(await stockOf('Ply 6mm')).toBeUndefined();
    const ok = (await a.post('/inventory/import', { rows: [row('Ply 12mm'), row('Ply 9mm', { stores: [{ store: 'Yard', qty: 2, unitCost: 10 }] })] }).expect(201)).body;
    expect(ok).toMatchObject({ created: 2, openings: 2 });
    expect((await stockOf('Ply 12mm')).qty).toBe(10);
    expect((await stockOf('Ply 9mm')).qty).toBe(2);
  });

  it('execution: an item and a sheet can open stock in several stores; the sheet is all or nothing', async () => {
    const { adminToken } = await h.createEnterprise('Multi Exec', ['execution'], 'admin@multiexec.test');
    const a = h.api(adminToken);
    const main = (await a.get('/execution/stores').expect(200)).body[0];
    const yard = (await a.post('/execution/stores', { name: 'Yard store' }).expect(201)).body;
    const itemOf = async (name: string) => (await a.get('/execution/items').expect(200)).body.find((i: any) => i.name === name);

    await a.post('/execution/items', { name: 'Cement', unit: 'bag', openings: [{ storeId: id(main), qty: 100, rate: 400 }, { storeId: id(yard), qty: 40, rate: 420 }] }).expect(201);
    const c = await itemOf('Cement');
    expect(c.storeQty).toBe(140);
    expect(c.stores.map((s: any) => [s.name, s.qty]).sort()).toEqual([['Central store', 100], ['Yard store', 40]]);
    await a.post('/execution/items', { name: 'Twice', unit: 'bag', openings: [{ storeId: id(yard), qty: 1, rate: 1 }, { storeId: id(yard), qty: 1, rate: 1 }] }).expect(400);
    expect(await itemOf('Twice')).toBeUndefined();

    const row = (name: string, extra: any = {}) => ({ name, unit: 'bag', stores: [{ store: 'Central store', qty: 10, rate: 5 }, { store: 'Yard store', qty: 20, rate: 6 }], ...extra });
    const bad = [row('Sand'), row('Steel', { stores: [{ store: 'Yard store', qty: 3 }, { store: 'Gone', qty: 1, rate: 1 }] }), row('Cement')];
    const p = (await a.post('/execution/items/import', { rows: bad, preview: true }).expect(201)).body;
    expect(p.ok).toBe(false);
    expect(p.rows[1].errors.join(' | ')).toMatch(/Rate \(Yard store\) is missing/);
    expect(p.rows[1].errors.join(' | ')).toMatch(/Store "Gone" does not exist/);
    expect(p.rows[2].errors.join(' | ')).toMatch(/already in the catalog/);
    await a.post('/execution/items/import', { rows: bad }).expect(400);
    expect(await itemOf('Sand')).toBeUndefined();
    await a.post('/execution/items/import', { rows: [row('Sand')], ignoredColumns: ['Column H (no header)'] }).expect(400);
    const ok = (await a.post('/execution/items/import', { rows: [row('Sand'), row('Steel', { stores: [{ store: 'Yard store', qty: 3, rate: 7 }] })] }).expect(201)).body;
    expect(ok).toMatchObject({ created: 2 });
    expect((await itemOf('Sand')).storeQty).toBe(30);
    expect((await itemOf('Steel')).stores.map((s: any) => s.name)).toEqual(['Yard store']);
  });
});
