import { Harness, startHarness } from './helpers/harness';

describe('projects, inventory and procurement (e2e)', () => {
  let h: Harness;
  beforeAll(async () => {
    h = await startHarness();
  });
  afterAll(async () => h.close());

  it('material flows end-to-end with weighted-average costing', async () => {
    const { adminToken } = await h.createEnterprise('Woodworks', ['inventory', 'procurement'], 'admin@wood.test');
    const a = h.api(adminToken);

    // catalog
    const g = (await a.post('/inventory/groups', { name: 'Raw material' }).expect(201)).body;
    const c = (await a.post('/inventory/categories', { groupId: g.id, name: 'Boards' }).expect(201)).body;
    const stockLoc = (await a.get('/inventory/locations').expect(200)).body[0];
    expect(stockLoc.isDefault).toBe(true);
    const item = (await a.post('/inventory/items', { categoryId: c.id, name: 'Plywood 18mm', unit: 'sheet', reorderLevel: 2, openingQty: 10, openingUnitCost: 1000 }).expect(201)).body;
    await a.post('/inventory/items', { categoryId: c.id, name: 'Plywood 18mm', unit: 'sheet' }).expect(409);

    // project + deliverable (default workflow seeded because projects is a dependency of inventory)
    const project = (await a.post('/projects', { name: 'Villa Sofa Set', customer: { name: 'Mr Rao' } }).expect(201)).body;
    const dl = (await a.post(`/projects/${project._id ?? project.id}/deliverables`, { name: '3-seater sofa' }).expect(201)).body;
    const dlId = dl._id ?? dl.id;
    const projectId = project._id ?? project.id;

    // request 15, approve 15, store only has 10
    const req = (await a.post('/inventory/requests', { deliverableId: dlId, lines: [{ itemId: item.id, qty: 15 }] }).expect(201)).body;
    const lineId = req.lines[0]._id ?? req.lines[0].id;
    await a.post(`/inventory/requests/${req.id ?? req._id}/provide`.replace('/provide', `/lines/${lineId}/provide`), { qty: 5 }).expect(400); // not approved yet
    await a.post(`/inventory/requests/${req._id ?? req.id}/approve`, { lines: [{ lineId, approvedQty: 15 }] }).expect(201);
    const rid = req._id ?? req.id;
    await a.post(`/inventory/requests/${rid}/lines/${lineId}/provide`, { qty: 11 }).expect(400); // only 10 on hand
    await a.post(`/inventory/requests/${rid}/lines/${lineId}/provide`, { qty: 10 }).expect(201);

    let d = (await a.get(`/deliverables/${dlId}`).expect(200)).body;
    expect(d.materialCost).toBe(10000);
    const pending = (await a.get('/inventory/movements/pending').expect(200)).body;
    expect(pending).toHaveLength(1);
    await a.post(`/inventory/movements/${pending[0].id}/receive`).expect(201);
    let stock = (await a.get('/inventory/stock').expect(200)).body;
    expect(stock.items.find((i: any) => i.name === 'Plywood 18mm').qty).toBe(0);
    expect(stock.items.find((i: any) => i.name === 'Plywood 18mm').low).toBe(true);

    // shortfall of 5 goes to purchasing
    const vendor = (await a.post('/procurement/vendors', { name: 'Timber Traders', gstNumber: '29ABCDE1234F1Z5' }).expect(201)).body;
    const pr = (await a.post('/procurement/requests/from-material-request', { requestId: rid, lineId, qty: 5 }).expect(201)).body;
    await a.post('/procurement/requests/from-material-request', { requestId: rid, lineId, qty: 1 }).expect(400); // nothing left unfulfilled
    const prLine = pr.lines[0];
    const prLineId = prLine._id ?? prLine.id;
    const prId = pr._id ?? pr.id;
    const q = (await a.post(`/procurement/requests/${prId}/lines/${prLineId}/quotes`, { vendorId: vendor.id ?? vendor._id, unitPrice: 1200, quantityOffered: 5 }).expect(201)).body;
    const quote = q.lines[0].quotes[0];
    await a.post(`/procurement/requests/${prId}/lines/${prLineId}/quotes/${quote._id ?? quote.id}/allocate`, { qty: 6 }).expect(400);
    await a.post(`/procurement/requests/${prId}/lines/${prLineId}/quotes/${quote._id ?? quote.id}/allocate`, { qty: 5 }).expect(201);
    const allocs = (await a.get('/procurement/allocations').expect(200)).body;
    expect(allocs).toHaveLength(1);
    const po = (await a.post('/procurement/orders', { vendorId: vendor.id ?? vendor._id, allocations: [{ prId, lineId: prLineId, quoteId: quote._id ?? quote.id }] }).expect(201)).body;
    expect(po.status).toBe('pending_approval');
    expect(po.totalAmount).toBe(6000);
    const poId = po._id ?? po.id;
    const poLineId = po.lines[0]._id ?? po.lines[0].id;
    await a.post(`/procurement/orders/${poId}/receive`, { lines: [{ lineId: poLineId, qty: 5 }] }).expect(400); // not approved
    await a.post(`/procurement/orders/${poId}/approve`).expect(201);
    await a.post(`/procurement/orders/${poId}/receive`, { lines: [{ lineId: poLineId, qty: 3 }], invoiceNo: 'TT-1' }).expect(201);
    await a.post(`/procurement/orders/${poId}/receive`, { lines: [{ lineId: poLineId, qty: 3 }] }).expect(400); // only 2 due
    await a.post(`/procurement/orders/${poId}/receive`, { lines: [{ lineId: poLineId, qty: 2 }] }).expect(201);
    expect(((await a.get(`/procurement/orders/${poId}`).expect(200)).body as any).status).toBe('fully_received');
    stock = (await a.get('/inventory/stock').expect(200)).body;
    const ply = stock.items.find((i: any) => i.name === 'Plywood 18mm');
    expect(ply).toMatchObject({ qty: 5, avgCost: 1200 });

    // two storekeepers racing for the same stock: exactly one may win
    const race = await Promise.all([
      a.post(`/inventory/requests/${rid}/lines/${lineId}/provide`, { qty: 3 }),
      a.post(`/inventory/requests/${rid}/lines/${lineId}/provide`, { qty: 3 }),
    ]);
    // both fit within the *request* (remaining 5), only 5 on hand -> 3 + 3 is impossible
    expect(race.map((r) => r.status).sort()).toEqual([201, 400]);
    await a.post(`/inventory/requests/${rid}/lines/${lineId}/provide`, { qty: 2 }).expect(201);
    d = (await a.get(`/deliverables/${dlId}`).expect(200)).body;
    expect(d.materialCost).toBe(10000 + 5 * 1200);
    for (const m of (await a.get('/inventory/movements/pending').expect(200)).body) await a.post(`/inventory/movements/${m.id}/receive`).expect(201);
    const full = (await a.get(`/inventory/requests/${rid}`).expect(200)).body;
    expect(full.lines[0]).toMatchObject({ status: 'fully_received', providedQty: 15, receivedQty: 15 });

    // return 3 sheets: reversed at the deliverable's own average issue cost (16000/15), credited back to store
    await a.post('/inventory/returns', { itemId: item.id, deliverableId: dlId, qty: 16, reason: 'too many' }).expect(400);
    const ret = (await a.post('/inventory/returns', { itemId: item.id, deliverableId: dlId, qty: 3, reason: 'unused offcuts' }).expect(201)).body;
    const retId = ret._id ?? ret.id;
    await a.post(`/inventory/returns/${retId}/receive`).expect(400); // not dispatched
    await a.post(`/inventory/returns/${retId}/approve`).expect(201);
    await a.post(`/inventory/returns/${retId}/dispatch`).expect(201);
    await a.post(`/inventory/returns/${retId}/receive`).expect(201);
    d = (await a.get(`/deliverables/${dlId}`).expect(200)).body;
    expect(d.materialCost).toBeCloseTo(16000 - 3 * (16000 / 15), 2);
    stock = (await a.get('/inventory/stock').expect(200)).body;
    expect(stock.items.find((i: any) => i.name === 'Plywood 18mm').qty).toBe(3);

    // wastage on the deliverable: recorded, not a stock movement
    const w = (await a.post('/inventory/adjustments', { itemId: item.id, kind: 'wastage', qty: 1, reason: 'cut error', deliverableId: dlId }).expect(201)).body;
    const wDone = (await a.post(`/inventory/adjustments/${w._id ?? w.id}/approve`).expect(201)).body;
    expect(wDone.valueImpact).toBeCloseTo(-(16000 / 15), 1);
    stock = (await a.get('/inventory/stock').expect(200)).body;
    expect(stock.items.find((i: any) => i.name === 'Plywood 18mm').qty).toBe(3);

    // the ledger tells the same story as the balance
    const led = (await a.get(`/inventory/ledger?itemId=${item.id}&limit=200`).expect(200)).body;
    const net = led.items.reduce((s: number, r: any) => s + r.qtyDelta, 0);
    expect(Math.round(net * 10000) / 10000).toBe(3);
    void projectId;
  });

  it('site-style flow: location destination, store->site transfer, local purchase and consumption', async () => {
    const { adminToken } = await h.createEnterprise('BuildCo', ['inventory'], 'admin@build.test');
    const a = h.api(adminToken);
    const g = (await a.post('/inventory/groups', { name: 'Civil' }).expect(201)).body;
    const c = (await a.post('/inventory/categories', { groupId: g.id, name: 'Cement' }).expect(201)).body;
    const cement = (await a.post('/inventory/items', { categoryId: c.id, name: 'Cement 50kg', unit: 'bag', openingQty: 100, openingUnitCost: 400 }).expect(201)).body;
    const project = (await a.post('/projects', { name: 'Tower B' }).expect(201)).body;
    const pid = project._id ?? project.id;
    const site = (await a.post('/inventory/locations', { name: 'Tower B site', kind: 'site', projectId: pid }).expect(201)).body;

    const req = (await a.post('/inventory/requests', { projectId: pid, destination: { kind: 'location', locationId: site._id ?? site.id }, lines: [{ itemId: cement.id, qty: 80 }] }).expect(201)).body;
    const rid = req._id ?? req.id;
    const lineId = req.lines[0]._id ?? req.lines[0].id;
    await a.post(`/inventory/requests/${rid}/approve`, { lines: [{ lineId, approvedQty: 80 }] }).expect(201);
    await a.post(`/inventory/requests/${rid}/lines/${lineId}/provide`, { qty: 50 }).expect(201);
    await a.post(`/inventory/requests/${rid}/lines/${lineId}/local-purchase`, { qty: 30, unitCost: 450, vendorName: 'Local dealer', billNo: 'B-77' }).expect(201);

    // in transit: store already lost 50, site has only the 30 locally bought
    let stock = (await a.get(`/inventory/stock?locationId=${site._id ?? site.id}`).expect(200)).body;
    expect(stock.items.find((i: any) => i.name === 'Cement 50kg').qty).toBe(30);
    const pending = (await a.get('/inventory/movements/pending').expect(200)).body;
    expect(pending).toHaveLength(1);
    expect(pending[0].toName).toBe('Tower B site');
    await a.post(`/inventory/movements/${pending[0].id}/receive`).expect(201);

    stock = (await a.get(`/inventory/stock?locationId=${site._id ?? site.id}`).expect(200)).body;
    const onSite = stock.items.find((i: any) => i.name === 'Cement 50kg');
    expect(onSite.qty).toBe(80);
    expect(onSite.avgCost).toBeCloseTo((50 * 400 + 30 * 450) / 80, 3);

    // consumption books cost to the project
    await a.post('/inventory/consume', { locationId: site._id ?? site.id, itemId: cement.id, qty: 20, projectId: pid }).expect(201);
    await a.post('/inventory/consume', { locationId: site._id ?? site.id, itemId: cement.id, qty: 100, projectId: pid }).expect(400);
    const p = (await a.get(`/projects/${pid}`).expect(200)).body;
    expect(p.directMaterialCost).toBeCloseTo(20 * ((50 * 400 + 30 * 450) / 80), 2);

    // site -> site style transfer + return from site back to store
    const other = (await a.post('/inventory/locations', { name: 'Tower C site', kind: 'site' }).expect(201)).body;
    const t = (await a.post('/inventory/transfers', { fromLocationId: site._id ?? site.id, toLocationId: other._id ?? other.id, itemId: cement.id, qty: 10 }).expect(201)).body;
    await a.post(`/inventory/movements/${t._id ?? t.id}/receive`).expect(201);
    const ret = (await a.post('/inventory/returns', { itemId: cement.id, fromLocationId: other._id ?? other.id, qty: 4, returnTo: 'store' }).expect(201)).body;
    const rtid = ret._id ?? ret.id;
    await a.post(`/inventory/returns/${rtid}/approve`).expect(201);
    await a.post(`/inventory/returns/${rtid}/dispatch`).expect(201);
    await a.post(`/inventory/returns/${rtid}/receive`).expect(201);
    const all = (await a.get('/inventory/stock').expect(200)).body.items.find((i: any) => i.name === 'Cement 50kg');
    expect(all.qty).toBe(110); // 100 opening + 30 bought locally - 20 consumed (transfers and returns only move stock)
  });
});
