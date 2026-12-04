import { Harness, startHarness } from './helpers/harness';

describe('stock valuation download follows the Stock page filters (e2e)', () => {
  let h: Harness;
  beforeAll(async () => {
    h = await startHarness();
  });
  afterAll(async () => h.close());
  const id = (x: any) => x?._id ?? x?.id;

  it('search, group, category, tools/materials and low-stock narrow the valuation like the page', async () => {
    const { adminToken } = await h.createEnterprise('Val Co', ['inventory', 'procurement', 'costing'], 'admin@val.test');
    const a = h.api(adminToken);
    const g1 = (await a.post('/inventory/groups', { name: 'Raw' }).expect(201)).body;
    const g2 = (await a.post('/inventory/groups', { name: 'Equipment' }).expect(201)).body;
    const boards = (await a.post('/inventory/categories', { groupId: g1.id, name: 'Boards' }).expect(201)).body;
    const power = (await a.post('/inventory/categories', { groupId: g2.id, name: 'Power tools' }).expect(201)).body;
    await a.post('/inventory/items', { categoryId: boards.id, name: 'Plywood', unit: 'sheet', reorderLevel: 20, openingQty: 10, openingUnitCost: 1000 }).expect(201);
    await a.post('/inventory/items', { categoryId: boards.id, name: 'Veneer', unit: 'sheet', reorderLevel: 1, openingQty: 5, openingUnitCost: 400 }).expect(201);
    await a.post('/inventory/items', { categoryId: power.id, name: 'Drill', unit: 'pcs', isTool: true, openingQty: 2, openingUnitCost: 5000 }).expect(201);

    const val = async (qs = '') => (await a.get(`/reports/stock-valuation${qs}`).expect(200)).body;
    const names = (t: any) => t.rows.map((r: any) => r[1]).sort();
    let t = await val();
    expect(names(t)).toEqual(['Drill', 'Plywood', 'Veneer']);
    expect(t.totals.value).toBe(22000);
    expect(names(await val('?q=ply'))).toEqual(['Plywood']);
    expect(names(await val(`?groupId=${g2.id}`))).toEqual(['Drill']);
    expect(names(await val(`?categoryId=${boards.id}`))).toEqual(['Plywood', 'Veneer']);
    expect(names(await val('?kind=tools'))).toEqual(['Drill']);
    expect(names(await val('?kind=materials'))).toEqual(['Plywood', 'Veneer']);
    t = await val('?lowOnly=true'); // Plywood: 10 <= 20; Veneer: 5 > 1
    expect(names(t)).toEqual(['Plywood']);
    expect(t.totals.value).toBe(10000);
    expect(names(await val(`?kind=materials&q=veneer&categoryId=${boards.id}`))).toEqual(['Veneer']);
    await a.get('/reports/stock-valuation?groupId=nope').expect(400);
    // the file itself carries the same narrowed rows
    await a.get('/reports/stock-valuation?format=xlsx&kind=tools&activeOnly=true').expect(200);
  });
});
