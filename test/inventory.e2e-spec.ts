import { Harness, startHarness } from './helpers/harness';

describe('projects, inventory and procurement (e2e)', () => {
  let h: Harness;
  beforeAll(async () => {
    h = await startHarness();
  });
  afterAll(async () => h.close());

  it('material flows end-to-end with weighted-average costing', async () => {
    const { adminToken, adminId } = await h.createEnterprise('Woodworks', ['inventory', 'procurement', 'costing'], 'admin@wood.test');
    const a = h.api(adminToken);

    // catalog
    const g = (await a.post('/inventory/groups', { name: 'Raw material' }).expect(201)).body;
    const c = (await a.post('/inventory/categories', { groupId: g.id, name: 'Boards' }).expect(201)).body;
    await a.get('/inventory/locations').expect(404); // furniture has one central store - no location management
    const item = (await a.post('/inventory/items', { categoryId: c.id, name: 'Plywood 18mm', unit: 'sheet', reorderLevel: 2, openingQty: 10, openingUnitCost: 1000 }).expect(201)).body;
    await a.post('/inventory/items', { categoryId: c.id, name: 'Plywood 18mm', unit: 'sheet' }).expect(409);

    // project + deliverable (default workflow seeded because projects is a dependency of inventory)
    const project = (await a.post('/projects', { name: 'Villa Sofa Set', customer: { name: 'Mr Rao' } }).expect(201)).body;
    const dl = (await a.post(`/projects/${project._id ?? project.id}/deliverables`, { name: '3-seater sofa', kind: 'furniture' }).expect(201)).body;
    const dlId = dl._id ?? dl.id;
    const projectId = project._id ?? project.id;

    // furniture rule: only the deliverable's owner may request material for it
    await a.post('/inventory/requests', { deliverableId: dlId, lines: [{ itemId: item.id, qty: 15 }] }).expect(403);
    await a.patch(`/deliverables/${dlId}`, { ownerId: adminId }).expect(200);
    await a.post('/inventory/requests', { lines: [{ itemId: item.id, qty: 1 }] }).expect(400); // a deliverable is mandatory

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
    const value = (await a.get('/inventory/value').expect(200)).body;
    expect(value).toMatchObject({ storeValue: 0, dispatchedNotReceivedValue: 10000, dispatchedNotReceivedCount: 1 });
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
    // the company's standard terms come back from settings and land on an order created without terms
    await a.patch('/enterprise', { settings: { poTerms: 'Standard terms' } }).expect(200);
    expect((await a.get('/enterprise').expect(200)).body.settings.poTerms).toBe('Standard terms');
    const po = (await a.post('/procurement/orders', { vendorId: vendor.id ?? vendor._id, allocations: [{ prId, lineId: prLineId, quoteId: quote._id ?? quote.id }], charges: [{ type: 'delivery', amount: 200 }] }).expect(201)).body;
    expect(po.status).toBe('pending_approval'); // always, whatever the amount
    expect(po).toMatchObject({ totalAmount: 6200, goodsTotal: 6000, chargesTotal: 200 });
    const poId = po._id ?? po.id;
    const poLineId = po.lines[0]._id ?? po.lines[0].id;
    await a.post(`/procurement/orders/${poId}/receive`, { lines: [{ lineId: poLineId, qty: 5 }] }).expect(400); // not approved
    // insurance added before approval; delivery + insurance = 300 -> 60 per unit on 5 units
    await a.put(`/procurement/orders/${poId}/charges`, { charges: [{ type: 'delivery', amount: 200 }, { type: 'insurance', amount: 100, note: 'transit' }], roundOff: -0.4 }).expect(200);
    await a.post(`/procurement/orders/${poId}/approve`).expect(201);
    await a.put(`/procurement/orders/${poId}/charges`, { charges: [{ type: 'delivery', amount: 300 }] }).expect(400); // approved: needs a reason
    await a.post(`/procurement/orders/${poId}/receive`, { lines: [{ lineId: poLineId, qty: 3 }], invoiceNo: 'TT-1' }).expect(201);
    await a.put(`/procurement/orders/${poId}/charges`, { charges: [{ type: 'delivery', amount: 100 }], reason: 'x' }).expect(400); // 180 already in stock cost
    await a.post(`/procurement/orders/${poId}/receive`, { lines: [{ lineId: poLineId, qty: 3 }] }).expect(400); // only 2 due
    await a.post(`/procurement/orders/${poId}/receive`, { lines: [{ lineId: poLineId, qty: 2 }] }).expect(201);
    const find = async (qs: string) => (await a.get(`/procurement/orders?${qs}`).expect(200)).body.items.map((x: any) => x.id);
    expect(await find('q=timber')).toEqual([poId]); // vendor
    expect(await find(`q=${po.poNumber}`)).toEqual([poId]); // number
    expect(await find('q=plywood')).toEqual([poId]); // item
    expect(await find('q=nothing-like-this')).toEqual([]);
    expect(await find('from=2999-01-01')).toEqual([]);
    expect(await find('from=2000-01-01&to=2999-01-01')).toEqual([poId]);
    const poFull = (await a.get(`/procurement/orders/${poId}`).expect(200)).body as any;
    expect(poFull.status).toBe('fully_received');
    expect(poFull.terms).toBe('Standard terms');
    expect(poFull.history.map((h: any) => h.action)).toEqual(['created', 'charges_changed', 'approved', 'received', 'received']);
    expect(poFull).toMatchObject({ createdByName: expect.any(String), approvedByName: expect.any(String), totalAmount: 6299.6, chargesTotal: 300, chargesBooked: 300, roundOff: -0.4 });
    expect(poFull.history[3].data).toMatchObject({ invoiceNo: 'TT-1' });
    // terms belong to the order and can be written, changed and cleared on it
    const withTerms = (await a.put(`/procurement/orders/${poId}/terms`, { terms: '  Pay in 30 days  ' }).expect(200)).body as any;
    expect(withTerms.terms).toBe('Pay in 30 days');
    expect((await a.put(`/procurement/orders/${poId}/terms`, { terms: 'Pay in 45 days' }).expect(200)).body.history.map((h: any) => h.action).filter((x: string) => x === 'terms_changed')).toHaveLength(2);
    expect((await a.put(`/procurement/orders/${poId}/terms`, { terms: '' }).expect(200)).body.terms).toBeUndefined();
    const prFull = (await a.get(`/procurement/requests/${prId}`).expect(200)).body as any;
    expect(prFull.history.map((h: any) => h.action)).toEqual(expect.arrayContaining(['created', 'quoted', 'approved', 'ordered']));
    expect(prFull.lines[0].quotes[0].allocation).toMatchObject({ approvedByName: expect.any(String), poNumber: poFull.poNumber });
    stock = (await a.get('/inventory/stock').expect(200)).body;
    const ply = stock.items.find((i: any) => i.name === 'Plywood 18mm');
    expect(ply).toMatchObject({ qty: 5, avgCost: 1260 }); // 1200 + 300 / 5 of charges

    // two storekeepers racing for the same stock: exactly one may win
    const race = await Promise.all([
      a.post(`/inventory/requests/${rid}/lines/${lineId}/provide`, { qty: 3 }),
      a.post(`/inventory/requests/${rid}/lines/${lineId}/provide`, { qty: 3 }),
    ]);
    // both fit within the *request* (remaining 5), only 5 on hand -> 3 + 3 is impossible
    expect(race.map((r) => r.status).sort()).toEqual([201, 400]);
    await a.post(`/inventory/requests/${rid}/lines/${lineId}/provide`, { qty: 2 }).expect(201);
    d = (await a.get(`/deliverables/${dlId}`).expect(200)).body;
    expect(d.materialCost).toBe(10000 + 5 * 1260);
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
    expect(d.materialCost).toBeCloseTo(16300 - 3 * (16300 / 15), 2);
    stock = (await a.get('/inventory/stock').expect(200)).body;
    expect(stock.items.find((i: any) => i.name === 'Plywood 18mm').qty).toBe(3);

    // project cost report lists every inventory item per deliverable, and rolls the same item up across the project
    const pc = (await a.get(`/reports/projects/${projectId}/cost`).expect(200)).body;
    const row = pc.deliverables.find((x: any) => x.id === dlId);
    expect(row.materials).toHaveLength(1);
    expect(row.materials[0]).toMatchObject({ name: 'Plywood 18mm', unit: 'sheet', category: 'Boards', issuedQty: 15, returnedQty: 3 });
    expect(row.materials[0].netValue).toBeCloseTo(16300 - 3 * (16300 / 15), 2);
    expect(pc.items[0]).toMatchObject({ name: 'Plywood 18mm', netQty: 12, usedIn: [row.name] });

    // wastage on the deliverable: recorded, not a stock movement
    const w = (await a.post('/inventory/adjustments', { itemId: item.id, kind: 'wastage', qty: 1, reason: 'cut error', deliverableId: dlId }).expect(201)).body;
    const wDone = (await a.post(`/inventory/adjustments/${w._id ?? w.id}/approve`).expect(201)).body;
    expect(wDone.valueImpact).toBeCloseTo(-(16300 / 15), 1);
    stock = (await a.get('/inventory/stock').expect(200)).body;
    expect(stock.items.find((i: any) => i.name === 'Plywood 18mm').qty).toBe(3);

    // the ledger tells the same story as the balance
    const led = (await a.get(`/inventory/ledger?itemId=${item.id}&limit=200`).expect(200)).body;
    const net = led.items.reduce((s: number, r: any) => s + r.qtyDelta, 0);
    expect(Math.round(net * 10000) / 10000).toBe(3);
    // transactions carry who / when / what for, and can be viewed per deliverable
    const forDl = (await a.get(`/inventory/ledger?deliverableId=${dlId}`).expect(200)).body;
    expect(forDl.items.length).toBeGreaterThan(0);
    expect(forDl.items.every((r: any) => r.deliverableId === dlId)).toBe(true);
    expect(forDl.items.find((r: any) => r.type === 'issue')).toMatchObject({ byName: expect.any(String), doc: { kind: 'request' }, itemName: 'Plywood 18mm' });
    expect(forDl.totals.outQty).toBeGreaterThan(0);
    expect(led.items.find((r: any) => r.type === 'return_in').doc.kind).toBe('return');

    // every document keeps its own timeline
    expect(full.history.map((h: any) => h.action)).toEqual(expect.arrayContaining(['created', 'approved', 'dispatched', 'received']));
    expect(full.history[0]).toMatchObject({ byName: expect.any(String), at: expect.anything() });
    const rets = (await a.get('/inventory/returns').expect(200)).body.items;
    expect(rets[0].history.map((h: any) => h.action)).toEqual(['created', 'approved', 'dispatched', 'received']);
    expect(rets[0]).toMatchObject({ requestedByName: expect.any(String), decidedByName: expect.any(String), receivedByName: expect.any(String) });
    const adjs = (await a.get('/inventory/adjustments').expect(200)).body.items;
    expect(adjs[0].history.map((h: any) => h.action)).toEqual(['created', 'approved']);
    void projectId;
  });

  it('closing the approved balance that is no longer needed: never touches what is out for purchase, frees it once the purchase is cancelled', async () => {
    const { adminToken, adminId } = await h.createEnterprise('Shortclose Co', ['inventory', 'procurement'], 'admin@short.test');
    const a = h.api(adminToken);
    const g = (await a.post('/inventory/groups', { name: 'Wood' }).expect(201)).body;
    const c = (await a.post('/inventory/categories', { groupId: g.id, name: 'Boards' }).expect(201)).body;
    const item = (await a.post('/inventory/items', { categoryId: c.id, name: 'Plywood 12mm', unit: 'sheet', openingQty: 100, openingUnitCost: 500 }).expect(201)).body;
    const project = (await a.post('/projects', { name: 'Office fit-out', customer: { name: 'Acme' } }).expect(201)).body;
    const dl = (await a.post(`/projects/${project._id ?? project.id}/deliverables`, { name: 'Reception desk', kind: 'furniture' }).expect(201)).body;
    const dlId = dl._id ?? dl.id;
    await a.patch(`/deliverables/${dlId}`, { ownerId: adminId }).expect(200);

    // approved 100, 60 issued, 30 sent to purchasing -> only 10 can be closed
    const req = (await a.post('/inventory/requests', { deliverableId: dlId, lines: [{ itemId: item.id, qty: 100 }] }).expect(201)).body;
    const rid = req._id ?? req.id;
    const lineId = req.lines[0]._id ?? req.lines[0].id;
    await a.post(`/inventory/requests/${rid}/close-balance`, {}).expect(400); // not approved yet
    await a.post(`/inventory/requests/${rid}/approve`, { lines: [{ lineId, approvedQty: 100 }] }).expect(201);
    await a.post(`/inventory/requests/${rid}/lines/${lineId}/provide`, { qty: 60 }).expect(201);
    const pr = (await a.post('/procurement/requests/from-material-request', { requestId: rid, lineId, qty: 30 }).expect(201)).body;

    // someone who can request material but did not raise this request may not close it
    const roleId = (await a.post('/roles', { name: 'Floor', permissions: ['inventory.request'] }).expect(201)).body.id;
    const other = await a.post('/users', { name: 'Fay', email: 'fay@short.test', roleId }).expect(201);
    await h.http().post('/api/v1/auth/set-password').send({ token: new URL(other.body.setPasswordUrl).searchParams.get('token'), password: 'password1234' }).expect(200);
    const fay = h.api(await h.login('fay@short.test', 'password1234'));
    await fay.post(`/inventory/requests/${rid}/lines/${lineId}/close-balance`, {}).expect(403);

    let line = (await a.post(`/inventory/requests/${rid}/lines/${lineId}/close-balance`, { reason: 'Design changed' }).expect(201)).body.lines[0];
    expect(line).toMatchObject({ approvedQty: 100, closedQty: 10, providedQty: 60, purchaseRequestedQty: 30, closedReason: 'Design changed', status: 'partially_provided' });
    const again = await a.post(`/inventory/requests/${rid}/lines/${lineId}/close-balance`, {}).expect(400);
    expect(again.body.message).toMatch(/purchase request \(30\)/);
    await a.post(`/inventory/requests/${rid}/lines/${lineId}/provide`, { qty: 31 }).expect(400); // the store now owes 30, not 40

    // procurement cancels the purchase line: its 30 comes back to the line and can be closed too
    await a.del(`/procurement/requests/${pr._id ?? pr.id}/lines/${pr.lines[0]._id ?? pr.lines[0].id}`).expect(200);
    const closed = (await a.post(`/inventory/requests/${rid}/close-balance`, { reason: 'Not needed' }).expect(201)).body;
    line = closed.lines[0];
    expect(line).toMatchObject({ closedQty: 40, purchaseRequestedQty: 0, status: 'fully_provided' });
    await a.post(`/inventory/requests/${rid}/lines/${lineId}/provide`, { qty: 1 }).expect(400);
    expect(closed.history.filter((x: any) => x.action === 'balance_closed')).toHaveLength(2);
    const queue = (await a.get('/inventory/requests?actionable=true').expect(200)).body.items;
    expect(queue.map((x: any) => x.id)).not.toContain(rid);

    // nothing issued at all and the whole balance closed -> "closed"; the 60 issued earlier stays booked (stock 100 - 60)
    const r2 = (await a.post('/inventory/requests', { deliverableId: dlId, lines: [{ itemId: item.id, qty: 5 }] }).expect(201)).body;
    const r2Id = r2._id ?? r2.id;
    await a.post(`/inventory/requests/${r2Id}/approve`, { lines: [{ lineId: r2.lines[0]._id ?? r2.lines[0].id, approvedQty: 5 }] }).expect(201);
    expect((await a.post(`/inventory/requests/${r2Id}/close-balance`, {}).expect(201)).body.lines[0]).toMatchObject({ closedQty: 5, status: 'closed' });
    const stock = (await a.get('/inventory/stock').expect(200)).body.items.find((x: any) => x.itemId === item.id || x.id === item.id);
    expect(stock?.qty ?? stock?.onHand).toBe(40);
  });

  it('closes one line of a partly received purchase order while the other line is still expected: "not needed" and "order again"', async () => {
    const { adminToken, adminId } = await h.createEnterprise('PO Close Co', ['inventory', 'procurement', 'costing'], 'admin@poclose.test');
    const a = h.api(adminToken);
    const g = (await a.post('/inventory/groups', { name: 'Raw' }).expect(201)).body;
    const c = (await a.post('/inventory/categories', { groupId: g.id, name: 'Misc' }).expect(201)).body;
    const ply = (await a.post('/inventory/items', { categoryId: c.id, name: 'Plywood 18mm', unit: 'sheet' }).expect(201)).body;
    const hinge = (await a.post('/inventory/items', { categoryId: c.id, name: 'Hinge', unit: 'pcs' }).expect(201)).body;
    const project = (await a.post('/projects', { name: 'Kitchen', customer: { name: 'Mehta' } }).expect(201)).body;
    const dl = (await a.post(`/projects/${project._id ?? project.id}/deliverables`, { name: 'Modular kitchen', kind: 'furniture' }).expect(201)).body;
    const dlId = dl._id ?? dl.id;
    await a.patch(`/deliverables/${dlId}`, { ownerId: adminId }).expect(200);
    const id = (x: any) => x._id ?? x.id;

    // the floor asks for 50 plywood + 200 hinges; the store has none, so both go to purchasing on one order
    const mr = (await a.post('/inventory/requests', { deliverableId: dlId, lines: [{ itemId: ply.id, qty: 50 }, { itemId: hinge.id, qty: 200 }] }).expect(201)).body;
    const [mrPly, mrHinge] = mr.lines.map(id);
    await a.post(`/inventory/requests/${id(mr)}/approve`, { lines: [{ lineId: mrPly, approvedQty: 50 }, { lineId: mrHinge, approvedQty: 200 }] }).expect(201);
    const v1 = (await a.post('/procurement/vendors', { name: 'Vendor One' }).expect(201)).body;
    const v2 = (await a.post('/procurement/vendors', { name: 'Vendor Two' }).expect(201)).body;
    const prPly = (await a.post('/procurement/requests/from-material-request', { requestId: id(mr), lineId: mrPly, qty: 50 }).expect(201)).body;
    const prHinge = (await a.post('/procurement/requests/from-material-request', { requestId: id(mr), lineId: mrHinge, qty: 200 }).expect(201)).body;
    const allocs: any[] = [];
    for (const [pr, qty, price] of [[prPly, 50, 1500], [prHinge, 200, 40]] as const) {
      const ln = id(pr.lines[0]);
      const qd = (await a.post(`/procurement/requests/${id(pr)}/lines/${ln}/quotes`, { vendorId: id(v1), unitPrice: price, quantityOffered: qty }).expect(201)).body;
      const quoteId = id(qd.lines[0].quotes[0]);
      await a.post(`/procurement/requests/${id(pr)}/lines/${ln}/quotes/${quoteId}/allocate`, { qty }).expect(201);
      allocs.push({ prId: id(pr), lineId: ln, quoteId });
    }
    // every line raised from a material request says which project and deliverable it is for
    const origin = { requestId: id(mr), requestNumber: mr.number, projectId: id(project), projectName: 'Kitchen', deliverableId: dlId, deliverableName: 'Modular kitchen' };
    expect((await a.get('/procurement/allocations').expect(200)).body.map((x: any) => x.origin)).toEqual([origin, origin]);
    const po = (await a.post('/procurement/orders', { vendorId: id(v1), allocations: allocs }).expect(201)).body;
    const poId = id(po);
    expect((await a.get(`/procurement/orders/${poId}`).expect(200)).body.lines.map((l: any) => l.origin)).toEqual([origin, origin]);
    expect((await a.get('/procurement/orders').expect(200)).body.items.find((x: any) => x.id === poId).lines[0].origin).toEqual(origin);
    expect((await a.get(`/procurement/requests/${id(prPly)}`).expect(200)).body.lines[0].origin).toEqual(origin);
    const standalone = (await a.post('/procurement/requests', { lines: [{ itemId: ply.id, qty: 1 }] }).expect(201)).body;
    const prList = (await a.get('/procurement/requests').expect(200)).body.items;
    expect(prList.find((x: any) => x.id === id(prHinge)).lines[0].origin).toEqual(origin);
    expect(prList.find((x: any) => x.id === id(standalone)).lines[0].origin).toBeNull();
    const [poPly, poHinge] = po.lines.map(id);
    await a.post(`/procurement/orders/${poId}/lines/${poPly}/close`, { mode: 'not_needed' }).expect(400); // not approved yet
    await a.post(`/procurement/orders/${poId}/approve`).expect(201);
    await a.post(`/procurement/orders/${poId}/receive`, { lines: [{ lineId: poPly, qty: 30 }, { lineId: poHinge, qty: 50 }] }).expect(201);
    await a.post(`/procurement/orders/${poId}/lines/${poPly}/close`, { mode: 'later' }).expect(400);

    // plywood: 20 never coming and not needed - the hinges are still expected, so the order stays open
    let o = (await a.post(`/procurement/orders/${poId}/lines/${poPly}/close`, { mode: 'not_needed', reason: 'Design changed' }).expect(201)).body;
    expect(o.status).toBe('partially_received');
    expect(o.lines[0]).toMatchObject({ qty: 50, receivedQty: 30, closedQty: 20, closedMode: 'not_needed', closedReason: 'Design changed', status: 'closed' });
    await a.post(`/procurement/orders/${poId}/receive`, { lines: [{ lineId: poPly, qty: 1 }] }).expect(400);
    await a.post(`/procurement/orders/${poId}/lines/${poPly}/close`, { mode: 'not_needed' }).expect(400); // nothing more due
    await a.post(`/procurement/orders/${poId}/receive`, { lines: [{ lineId: poHinge, qty: 10 }] }).expect(201); // the other line carries on
    let prl = (await a.get(`/procurement/requests/${id(prPly)}`).expect(200)).body;
    expect(prl.lines[0]).toMatchObject({ quantity: 50, closedQty: 20, receivedQty: 30, status: 'fully_received' });
    expect(prl.status).toBe('closed');
    // ...and the floor's line stops waiting for those 20: they can now be closed there (or issued from stock)
    let req = (await a.get(`/inventory/requests/${id(mr)}`).expect(200)).body;
    expect(req.lines[0].purchaseRequestedQty).toBe(30);
    req = (await a.post(`/inventory/requests/${id(mr)}/lines/${mrPly}/close-balance`, { reason: 'Design changed' }).expect(201)).body;
    expect(req.lines[0].closedQty).toBe(20);

    // hinges: 140 still due, vendor cannot supply - order them again elsewhere
    o = (await a.post(`/procurement/orders/${poId}/lines/${poHinge}/close`, { mode: 'reorder', reason: 'Out of stock at vendor' }).expect(201)).body;
    expect(o.status).toBe('closed'); // nothing due, but not everything arrived
    expect(o.lines[1]).toMatchObject({ receivedQty: 60, closedQty: 140, closedMode: 'reorder' });
    prl = (await a.get(`/procurement/requests/${id(prHinge)}`).expect(200)).body;
    expect(prl.lines[0]).toMatchObject({ quantity: 200, closedQty: 0, allocatedQty: 60, receivedQty: 60, status: 'partially_received' });
    const hingeLine = id(prl.lines[0]);
    const q2 = (await a.post(`/procurement/requests/${id(prHinge)}/lines/${hingeLine}/quotes`, { vendorId: id(v2), unitPrice: 45, quantityOffered: 500 }).expect(201)).body.lines[0].quotes[1];
    await a.post(`/procurement/requests/${id(prHinge)}/lines/${hingeLine}/quotes/${id(q2)}/allocate`, { qty: 141 }).expect(400);
    await a.post(`/procurement/requests/${id(prHinge)}/lines/${hingeLine}/quotes/${id(q2)}/allocate`, { qty: 140 }).expect(201);
    req = (await a.get(`/inventory/requests/${id(mr)}`).expect(200)).body;
    expect(req.lines[1].purchaseRequestedQty).toBe(200); // still out for purchase - nothing was dropped

    // nothing from this order shows as due from the vendor any more
    const due = (await a.get('/reports/pending-receipts').expect(200)).body.vendorDue;
    expect(due.filter((x: any) => x.poNumber === o.poNumber)).toHaveLength(0);
    expect(o.history.map((x: any) => x.action)).toEqual(['created', 'approved', 'received', 'line_closed', 'received', 'line_closed']);
  });

  it('returns received goods to the vendor: part of a line, fractions, to be replaced or credited', async () => {
    const { adminToken } = await h.createEnterprise('PO Return Co', ['inventory', 'procurement'], 'admin@poreturn.test');
    const a = h.api(adminToken);
    const id = (x: any) => x._id ?? x.id;
    const g = (await a.post('/inventory/groups', { name: 'Raw' }).expect(201)).body;
    const c = (await a.post('/inventory/categories', { groupId: g.id, name: 'Misc' }).expect(201)).body;
    const ply = (await a.post('/inventory/items', { categoryId: c.id, name: 'Plywood 18mm', unit: 'sheet', openingQty: 10, openingUnitCost: 1000 }).expect(201)).body;
    const hinge = (await a.post('/inventory/items', { categoryId: c.id, name: 'Hinge', unit: 'pcs' }).expect(201)).body;
    const v = (await a.post('/procurement/vendors', { name: 'Vendor One' }).expect(201)).body;
    const pr = (await a.post('/procurement/requests', { lines: [{ itemId: ply.id, qty: 20 }, { itemId: hinge.id, qty: 100 }] }).expect(201)).body;
    const allocs: any[] = [];
    for (const [ln, qty, price] of [[id(pr.lines[0]), 20, 1200], [id(pr.lines[1]), 100, 40]] as const) {
      const qd = (await a.post(`/procurement/requests/${id(pr)}/lines/${ln}/quotes`, { vendorId: id(v), unitPrice: price, quantityOffered: qty }).expect(201)).body;
      const quoteId = id(qd.lines.find((l: any) => id(l) === ln).quotes[0]);
      await a.post(`/procurement/requests/${id(pr)}/lines/${ln}/quotes/${quoteId}/allocate`, { qty }).expect(201);
      allocs.push({ prId: id(pr), lineId: ln, quoteId });
    }
    // goods 28000 + 280 delivery: 12 per sheet, 0.40 per hinge
    const po = (await a.post('/procurement/orders', { vendorId: id(v), allocations: allocs, charges: [{ type: 'delivery', amount: 280 }] }).expect(201)).body;
    const poId = id(po);
    const [poPly, poHinge] = po.lines.map(id);
    // ask for a return and, when that works, approve it (the approval step has its own test)
    const ret = (body: any) => ({
      expect: async (code: number) => {
        const res = await a.post(`/procurement/orders/${poId}/return`, body).expect(code);
        if (code !== 201) return res;
        const pending = res.body.returns[res.body.returns.length - 1];
        expect(pending.status).toBe('pending');
        return a.post(`/procurement/orders/${poId}/returns/${pending.id}/approve`).expect(201);
      },
    });
    const r = (n: number) => Math.round(n * 100) / 100;
    await ret({ lines: [{ lineId: poPly, qty: 1 }], mode: 'replace', reason: 'damaged' }).expect(400); // nothing received yet
    await a.post(`/procurement/orders/${poId}/approve`).expect(201);
    await a.post(`/procurement/orders/${poId}/receive`, { lines: [{ lineId: poPly, qty: 20 }, { lineId: poHinge, qty: 100 }] }).expect(201);
    const plyStock = async () => (await a.get('/inventory/stock').expect(200)).body.items.find((i: any) => i.name === 'Plywood 18mm');
    expect((await plyStock()).avgCost).toBeCloseTo((10000 + 20 * 1212) / 30, 2);

    await ret({ lines: [{ lineId: poPly, qty: 20.5 }], mode: 'replace', reason: 'damaged' }).expect(400); // only 20 held
    await ret({ lines: [{ lineId: poPly, qty: 1 }], mode: 'replace', reason: ' ' }).expect(400); // a reason is required
    await ret({ lines: [{ lineId: poPly, qty: 1 }], mode: 'swap', reason: 'x' }).expect(400);

    // 2.5 sheets damaged, vendor will replace: they leave at what they cost (1212) and are due on the order again
    await ret({ lines: [{ lineId: poPly, qty: 2.5 }], mode: 'replace', reason: 'x', roundOff: 1 }).expect(400); // round off under 1
    // the returner bears the return freight: with nothing credited on a replacement, it adds to what we pay the vendor
    let o = (await ret({ lines: [{ lineId: poPly, qty: 2.5 }], mode: 'replace', reason: 'damaged in transit', charges: [{ type: 'delivery', amount: 20 }] }).expect(201)).body;
    expect(o.status).toBe('partially_received');
    expect(o.lines[0]).toMatchObject({ receivedQty: 20, returnedQty: 2.5, closedQty: 0, status: 'partially_received' });
    expect(o).toMatchObject({ chargesBooked: 250, creditTotal: -20 });
    expect(o.returns[0]).toMatchObject({ chargesTotal: 20, credit: -20 });
    let s = await plyStock();
    expect(s.qty).toBe(27.5);
    expect(s.avgCost).toBeCloseTo((10000 + 20 * 1212 - 2.5 * 1212) / 27.5, 2);
    await a.post(`/procurement/orders/${poId}/receive`, { lines: [{ lineId: poPly, qty: 2.5 }] }).expect(201); // the replacement, again at 1212
    s = await plyStock();
    expect(s.avgCost).toBeCloseTo((10000 + 20 * 1212) / 30, 2);

    // 10 hinges wrong size, credited and not needed: the vendor refunds 400 less our 49.50 loading, + 0.50 round off
    o = (await ret({ lines: [{ lineId: poHinge, qty: 10 }], mode: 'not_needed', reason: 'wrong size', charges: [{ type: 'loading', amount: 49.5 }], roundOff: 0.5 }).expect(201)).body;
    expect(o.status).toBe('closed');
    expect(o.lines[1]).toMatchObject({ receivedQty: 100, returnedQty: 10, closedQty: 10, status: 'closed' });
    expect(o.creditTotal).toBe(-20 + 351);
    expect(o.returns[1]).toMatchObject({ value: 400, chargesTotal: 49.5, roundOff: 0.5, credit: 351 });

    // 1 sheet credited, to be bought again: open on the purchase request
    await ret({ lines: [{ lineId: poPly, qty: 1 }], mode: 'reorder', reason: 'warped' }).expect(201);
    const r3 = (await a.get(`/procurement/orders/${poId}`).expect(200)).body.returns[2];
    await a.put(`/procurement/orders/${poId}/returns/${r3.id}/charges`, { charges: [{ type: 'other', amount: 10 }] }).expect(400); // a reason is required
    for (const roundOff of [1, -1, 100]) await a.put(`/procurement/orders/${poId}/returns/${r3.id}/charges`, { charges: [], roundOff, reason: 'x' }).expect(400); // less than 1 either way
    await ret({ lines: [{ lineId: poPly, qty: 0.1 }], mode: 'not_needed', reason: 'x', roundOff: -100 }).expect(400);
    await a.put(`/procurement/orders/${poId}/returns/${r3.id}/charges`, { charges: [{ type: 'other', amount: 10, note: 'packing' }], roundOff: -0.25, reason: 'transporter bill' }).expect(200);
    const full = (await a.get(`/procurement/orders/${poId}`).expect(200)).body;
    expect(full).toMatchObject({ creditTotal: -20 + 351 + 1189.75, payable: r(28280 - 1520.75), returnChargesTotal: 79.5, status: 'closed' });
    expect(full.lines[0]).toMatchObject({ receivedQty: 22.5, returnedQty: 3.5, closedQty: 1, held: 19, pending: 0 });
    expect(full.returns.map((r: any) => [r.number, r.mode, r.value])).toEqual([[1, 'replace', 3000], [2, 'not_needed', 400], [3, 'reorder', 1200]]);
    expect(full.returns.map((x: any) => x.credit)).toEqual([-20, 351, 1189.75]);
    expect(full.returns[0]).toMatchObject({ reason: 'damaged in transit', returnedByName: expect.any(String), lines: [{ qty: 2.5, charge: 30 }] });
    expect(full.history.map((x: any) => x.action)).toEqual(['created', 'approved', 'received', 'return_requested', 'returned', 'received', 'return_requested', 'returned', 'return_requested', 'returned', 'return_charges_changed']);
    const prl = (await a.get(`/procurement/requests/${id(pr)}`).expect(200)).body.lines;
    expect(prl[0]).toMatchObject({ quantity: 20, receivedQty: 19, allocatedQty: 19, closedQty: 0, status: 'partially_received' });
    expect(prl[1]).toMatchObject({ quantity: 100, receivedQty: 90, closedQty: 10, status: 'fully_received' });
    expect((await plyStock()).qty).toBe(29);
    const led = (await a.get(`/inventory/ledger?itemId=${ply.id}&type=purchase_return`).expect(200)).body.items;
    expect(led.map((r: any) => r.qtyDelta).sort()).toEqual([-1, -2.5]);
  });

  it('returns to vendor wait for approval; can be withdrawn or rejected before, and undone after', async () => {
    const { adminToken } = await h.createEnterprise('PO Approve Co', ['inventory', 'procurement'], 'admin@poapprove.test');
    const a = h.api(adminToken);
    const id = (x: any) => x._id ?? x.id;
    const g = (await a.post('/inventory/groups', { name: 'Raw' }).expect(201)).body;
    const c = (await a.post('/inventory/categories', { groupId: g.id, name: 'Misc' }).expect(201)).body;
    const ply = (await a.post('/inventory/items', { categoryId: c.id, name: 'Plywood', unit: 'sheet' }).expect(201)).body;
    const v = (await a.post('/procurement/vendors', { name: 'Vendor One' }).expect(201)).body;
    const pr = (await a.post('/procurement/requests', { lines: [{ itemId: ply.id, qty: 10 }] }).expect(201)).body;
    const ln = id(pr.lines[0]);
    const quoteId = id((await a.post(`/procurement/requests/${id(pr)}/lines/${ln}/quotes`, { vendorId: id(v), unitPrice: 100, quantityOffered: 10 }).expect(201)).body.lines[0].quotes[0]);
    await a.post(`/procurement/requests/${id(pr)}/lines/${ln}/quotes/${quoteId}/allocate`, { qty: 10 }).expect(201);
    const po = (await a.post('/procurement/orders', { vendorId: id(v), allocations: [{ prId: id(pr), lineId: ln, quoteId }], charges: [{ type: 'delivery', amount: 50 }] }).expect(201)).body;
    const poId = id(po), lineId = id(po.lines[0]);
    await a.post(`/procurement/orders/${poId}/approve`).expect(201);
    await a.post(`/procurement/orders/${poId}/receive`, { lines: [{ lineId, qty: 10 }] }).expect(201);
    const stock = async () => (await a.get('/inventory/stock').expect(200)).body.items.find((i: any) => i.name === 'Plywood');
    const base = await stock();

    // the store asks; someone who only receives cannot approve
    const roleId = (await a.post('/roles', { name: 'Storekeeper', permissions: ['procurement.view', 'procurement.receive'] }).expect(201)).body.id;
    const other = await a.post('/users', { name: 'Sam', email: 'sam@poapprove.test', roleId }).expect(201);
    await h.http().post('/api/v1/auth/set-password').send({ token: new URL(other.body.setPasswordUrl).searchParams.get('token'), password: 'password1234' }).expect(200);
    const sam = h.api(await h.login('sam@poapprove.test', 'password1234'));
    let o = (await sam.post(`/procurement/orders/${poId}/return`, { lines: [{ lineId, qty: 4 }], mode: 'not_needed', reason: 'wet' }).expect(201)).body;
    const r1 = o.returns[0];
    expect(r1).toMatchObject({ number: 1, status: 'pending', credit: 400, returnedByName: 'Sam' });
    expect(o).toMatchObject({ creditTotal: 0, status: 'fully_received' }); // nothing happened yet
    expect(o.lines[0]).toMatchObject({ held: 10, returnable: 6 });
    expect((await stock()).qty).toBe(base.qty);
    await sam.post(`/procurement/orders/${poId}/returns/${r1.id}/approve`).expect(403);
    await sam.post(`/procurement/orders/${poId}/return`, { lines: [{ lineId, qty: 7 }], mode: 'replace', reason: 'x' }).expect(400); // 4 already asked for

    // withdrawn by the person who asked, before approval: nothing happens, the quantity is free again
    o = (await sam.post(`/procurement/orders/${poId}/returns/${r1.id}/cancel`).expect(201)).body;
    expect(o.returns[0].status).toBe('cancelled');
    expect(o.lines[0].returnable).toBe(10);
    await a.post(`/procurement/orders/${poId}/returns/${r1.id}/approve`).expect(400);

    // rejected by an approver
    o = (await sam.post(`/procurement/orders/${poId}/return`, { lines: [{ lineId, qty: 2 }], mode: 'replace', reason: 'scratched' }).expect(201)).body;
    o = (await a.post(`/procurement/orders/${poId}/returns/${o.returns[1].id}/reject`, { reason: 'usable' }).expect(201)).body;
    expect(o.returns[1]).toMatchObject({ status: 'rejected', rejectionReason: 'usable', decidedByName: expect.any(String) });
    expect((await stock()).qty).toBe(base.qty);

    // approved: takes effect
    o = (await sam.post(`/procurement/orders/${poId}/return`, { lines: [{ lineId, qty: 4 }], mode: 'not_needed', reason: 'wet', charges: [{ type: 'delivery', amount: 30 }] }).expect(201)).body;
    const r3 = o.returns[2];
    o = (await a.post(`/procurement/orders/${poId}/returns/${r3.id}/approve`).expect(201)).body;
    expect(o).toMatchObject({ creditTotal: 370, payable: 1050 - 370, status: 'closed' });
    expect(o.returns[2]).toMatchObject({ status: 'approved', lines: [{ qty: 4, charge: 20 }] });
    expect((await stock()).qty).toBe(6);
    await sam.post(`/procurement/orders/${poId}/returns/${r3.id}/reverse`, { reason: 'mistake' }).expect(403);
    await a.post(`/procurement/orders/${poId}/returns/${r3.id}/reverse`, {}).expect(400); // needs a reason

    // undone: stock, order, request and payable as before the return
    o = (await a.post(`/procurement/orders/${poId}/returns/${r3.id}/reverse`, { reason: 'raised by mistake' }).expect(201)).body;
    expect(o.returns[2]).toMatchObject({ status: 'reversed', reversalReason: 'raised by mistake', reversedByName: expect.any(String) });
    expect(o).toMatchObject({ creditTotal: 0, payable: 1050, chargesBooked: 50, status: 'fully_received' });
    expect(o.lines[0]).toMatchObject({ receivedQty: 10, returnedQty: 0, closedQty: 0, held: 10, returnable: 10, chargeBooked: 50 });
    const s2 = await stock();
    expect(s2).toMatchObject({ qty: 10, avgCost: base.avgCost });
    const prl = (await a.get(`/procurement/requests/${id(pr)}`).expect(200)).body.lines[0];
    expect(prl).toMatchObject({ receivedQty: 10, closedQty: 0, allocatedQty: 10, status: 'fully_received' });
    await a.post(`/procurement/orders/${poId}/returns/${r3.id}/reverse`, { reason: 'again' }).expect(400);

    // a replacement already received cannot be undone into
    o = (await sam.post(`/procurement/orders/${poId}/return`, { lines: [{ lineId, qty: 1 }], mode: 'replace', reason: 'cracked' }).expect(201)).body;
    const r4 = o.returns[3];
    await a.post(`/procurement/orders/${poId}/returns/${r4.id}/approve`).expect(201);
    await a.post(`/procurement/orders/${poId}/receive`, { lines: [{ lineId, qty: 1 }] }).expect(201);
    expect((await a.post(`/procurement/orders/${poId}/returns/${r4.id}/reverse`, { reason: 'x' }).expect(400)).body.message).toMatch(/replacement has already been received/);
  });

  it('returnable tools: requested by the in-charge, issued, accepted and returned like material, never part of cost', async () => {
    const { adminToken, adminId } = await h.createEnterprise('Tool Co', ['inventory', 'procurement', 'costing'], 'admin@tools.test');
    const a = h.api(adminToken);
    const id = (x: any) => x._id ?? x.id;
    const g = (await a.post('/inventory/groups', { name: 'Equipment' }).expect(201)).body;
    const c = (await a.post('/inventory/categories', { groupId: g.id, name: 'Power tools' }).expect(201)).body;
    const drill = (await a.post('/inventory/items', { categoryId: c.id, name: 'Drill', unit: 'pcs', isTool: true, openingQty: 3, openingUnitCost: 5000 }).expect(201)).body;
    const ply = (await a.post('/inventory/items', { categoryId: c.id, name: 'Plywood', unit: 'sheet', openingQty: 5, openingUnitCost: 1000 }).expect(201)).body;
    const project = (await a.post('/projects', { name: 'Lobby', customer: { name: 'Acme' } }).expect(201)).body;
    const dl = (await a.post(`/projects/${id(project)}/deliverables`, { name: 'Reception desk', kind: 'furniture' }).expect(201)).body;
    const dlId = id(dl);
    await a.patch(`/deliverables/${dlId}`, { ownerId: adminId }).expect(200);

    // the in-charge asks for tools on a material request, next to material; the plant head approves
    const mr = (await a.post('/inventory/requests', { deliverableId: dlId, lines: [{ itemId: drill.id, qty: 2 }, { itemId: ply.id, qty: 1 }] }).expect(201)).body;
    const [lDrill, lPly] = mr.lines.map(id);
    expect(mr.lines.map((l: any) => l.isTool)).toEqual([true, false]);
    await a.post(`/inventory/requests/${id(mr)}/approve`, { lines: [{ lineId: lDrill, approvedQty: 2 }, { lineId: lPly, approvedQty: 1 }] }).expect(201);
    await a.post(`/inventory/requests/${id(mr)}/lines/${lDrill}/provide`, { qty: 2 }).expect(201);
    await a.post(`/inventory/requests/${id(mr)}/lines/${lPly}/provide`, { qty: 1 }).expect(201);
    // only the material is the deliverable's cost
    expect((await a.get(`/deliverables/${dlId}`).expect(200)).body.materialCost).toBe(1000);

    // issued but not yet accepted by the in-charge
    let held = (await a.get('/inventory/tools').expect(200)).body;
    expect(held.items).toEqual([expect.objectContaining({ name: 'Drill', projectName: 'Lobby', deliverableName: 'Reception desk', inChargeId: adminId, issuedQty: 2, awaitingQty: 2, withPeopleQty: 0, outQty: 2, outValue: 10000, acceptedBy: [] })]);
    for (const m of (await a.get('/inventory/movements/pending').expect(200)).body) await a.post(`/inventory/movements/${m.id}/receive`).expect(201);
    held = (await a.get('/inventory/tools').expect(200)).body;
    expect(held.items[0]).toMatchObject({ awaitingQty: 0, withPeopleQty: 2, acceptedBy: [expect.any(String)] });
    expect((await a.get(`/inventory/requests/${id(mr)}`).expect(200)).body.lines[0]).toMatchObject({ providedQty: 2, receivedQty: 2, status: 'fully_received' });

    // still ours: off the shelf, counted as out; it cannot stop being a tool while out, and material held cannot become a tool
    let row = (await a.get('/inventory/stock?kind=tools').expect(200)).body.items;
    expect(row).toEqual([expect.objectContaining({ name: 'Drill', isTool: true, qty: 1, toolsOut: 2, toolsOutValue: 10000, toolsLost: 0 })]);
    await a.patch(`/inventory/items/${drill.id}`, { isTool: false }).expect(400);
    await a.patch(`/inventory/items/${ply.id}`, { isTool: true }).expect(400);

    // the cost report keeps them apart: materials are the cost, tools are listed on their own
    const pc = (await a.get(`/reports/projects/${id(project)}/cost`).expect(200)).body;
    expect(pc.totals.materialCost).toBe(1000);
    expect(pc.items.map((i: any) => i.name)).toEqual(['Plywood']);
    expect(pc.tools).toEqual([expect.objectContaining({ name: 'Drill', deliverableName: 'Reception desk', outQty: 2 })]);
    expect((await a.get(`/reports/deliverables/${dlId}/cost`).expect(200)).body.tools).toHaveLength(1);
    // and so do the transactions: the deliverable's are its material, its tools come by type
    expect((await a.get(`/inventory/ledger?deliverableId=${dlId}`).expect(200)).body.items.map((x: any) => x.type)).toEqual(['issue']);
    expect((await a.get(`/inventory/ledger?deliverableId=${dlId}&type=tool_issue,tool_return`).expect(200)).body.items.map((x: any) => x.typeLabel)).toEqual(['Tool issued']);

    // returned the same way: asked, approved, sent back, received by the store - back on the shelf at no cost to the deliverable
    await a.post('/inventory/returns', { itemId: ply.id, deliverableId: dlId, qty: 1, condition: 'good' }).expect(400); // conditions are for tools
    await a.post('/inventory/returns', { itemId: drill.id, deliverableId: dlId, qty: 3 }).expect(400); // holds 2
    const ret = (await a.post('/inventory/returns', { itemId: drill.id, deliverableId: dlId, qty: 1, condition: 'damaged', reason: 'chuck loose' }).expect(201)).body;
    expect(ret.lines[0]).toMatchObject({ isTool: true, condition: 'damaged' });
    expect((await a.get('/inventory/tools').expect(200)).body.items[0]).toMatchObject({ returningQty: 1, outQty: 2 });
    await a.post(`/inventory/returns/${id(ret)}/approve`).expect(201);
    await a.post(`/inventory/returns/${id(ret)}/dispatch`).expect(201);
    await a.post(`/inventory/returns/${id(ret)}/receive`).expect(201);
    expect((await a.get(`/deliverables/${dlId}`).expect(200)).body.materialCost).toBe(1000);
    row = (await a.get('/inventory/stock?kind=tools').expect(200)).body.items;
    expect(row[0]).toMatchObject({ qty: 2, avgCost: 5000, toolsOut: 1 });

    // a lost tool: reported with a reason, approved as a write-off - nothing comes back
    await a.post('/inventory/returns', { itemId: drill.id, deliverableId: dlId, qty: 1, condition: 'lost' }).expect(400);
    const lost = (await a.post('/inventory/returns', { itemId: drill.id, deliverableId: dlId, qty: 1, condition: 'lost', reason: 'stolen from site' }).expect(201)).body;
    const done = (await a.post(`/inventory/returns/${id(lost)}/approve`).expect(201)).body;
    expect(done).toMatchObject({ status: 'lost' });
    expect(done.lines[0]).toMatchObject({ writtenOff: true, unitCost: 5000 });
    await a.post(`/inventory/returns/${id(lost)}/dispatch`).expect(400);
    expect((await a.get('/inventory/tools').expect(200)).body.items).toEqual([]); // nothing out any more
    const all = (await a.get('/inventory/tools?status=all').expect(200)).body;
    expect(all.items[0]).toMatchObject({ issuedQty: 2, returnedQty: 1, lostQty: 1, outQty: 0, lostValue: 5000 });
    expect((await a.get('/inventory/stock?kind=tools').expect(200)).body.items[0]).toMatchObject({ qty: 2, toolsOut: 0, toolsLost: 1 });
    await a.post('/inventory/returns', { itemId: drill.id, deliverableId: dlId, qty: 1 }).expect(400); // holds none

    // an in-charge sees only the deliverables they own
    const roleId = (await a.post('/roles', { name: 'Carpenter', permissions: ['inventory.request'] }).expect(201)).body.id;
    const other = await a.post('/users', { name: 'Fay', email: 'fay@tools.test', roleId }).expect(201);
    await h.http().post('/api/v1/auth/set-password').send({ token: new URL(other.body.setPasswordUrl).searchParams.get('token'), password: 'password1234' }).expect(200);
    const fay = h.api(await h.login('fay@tools.test', 'password1234'));
    expect((await fay.get('/inventory/tools?status=all').expect(200)).body.items).toEqual([]);
  });

  it('items and categories can be re-filed under another category/group without touching stock', async () => {
    const { adminToken } = await h.createEnterprise('Refile Co', ['inventory'], 'admin@refile.test');
    const a = h.api(adminToken);
    const g1 = (await a.post('/inventory/groups', { name: 'Hardware' }).expect(201)).body;
    const g2 = (await a.post('/inventory/groups', { name: 'Fittings' }).expect(201)).body;
    const c1 = (await a.post('/inventory/categories', { groupId: g1.id, name: 'Hinges' }).expect(201)).body;
    const c2 = (await a.post('/inventory/categories', { groupId: g2.id, name: 'Channels' }).expect(201)).body;
    const i1 = (await a.post('/inventory/items', { categoryId: c1.id, name: 'Hinge A', unit: 'pcs', openingQty: 10, openingUnitCost: 50 }).expect(201)).body;
    const i2 = (await a.post('/inventory/items', { categoryId: c1.id, name: 'Hinge B', unit: 'pcs', openingQty: 4, openingUnitCost: 70 }).expect(201)).body;
    const row = async (id: string) => (await a.get('/inventory/stock').expect(200)).body.items.find((x: any) => x.itemId === id || x.id === id);
    const before = await row(i1.id);

    await a.post('/inventory/items/move', { itemIds: [i1.id, i2.id], categoryId: c2.id }).expect(201).expect((r) => expect(r.body.moved).toBe(2));
    const after = await row(i1.id);
    expect(after).toMatchObject({ category: 'Channels', group: 'Fittings', qty: before.qty });
    expect(after.value ?? after.totalValue).toEqual(before.value ?? before.totalValue);
    await a.post('/inventory/items/move', { itemIds: [i1.id], categoryId: '6adee5219878bf6c3fbe0aff' }).expect(400);

    // a whole category moves with its items
    await a.put(`/inventory/categories/${c2.id}`, { name: 'Channels', groupId: g1.id }).expect(200);
    expect(await row(i2.id)).toMatchObject({ category: 'Channels', group: 'Hardware', qty: 4 });
    await a.put(`/inventory/categories/${c1.id}`, { name: 'Channels', groupId: g1.id }).expect(409); // same name in the same group
  });

  it('catalog import: preview first, all rows or none, the store must match, an item is registered once', async () => {
    const { adminToken } = await h.createEnterprise('Once Co', ['inventory'], 'admin@once.test');
    const a = h.api(adminToken);
    const qtyOf = async (name: string) => (await a.get('/inventory/stock').expect(200)).body.items.find((i: any) => i.name === name)?.qty;
    const count = async () => (await a.get('/inventory/stock').expect(200)).body.items.length;
    const row = (name: string, extra: any = {}) => ({ group: 'Hardware', category: 'Hinges', name, unit: 'pcs', openingQty: 10, unitCost: 5, location: 'Main store', ...extra });

    // preview writes nothing and shows each row as it would be imported
    let p = (await a.post('/inventory/import', { preview: true, rows: [row('Soft-close hinge'), row('Drawer channel 18"', { category: 'Channels', sku: 'DC-18', location: ' main  STORE ' })] }).expect(201)).body;
    expect(p.ok).toBe(true);
    expect(p.summary).toMatchObject({ rows: 2, valid: 2, invalid: 0, newGroups: 1, newCategories: 2, withStock: 2, stockValue: 100 });
    expect(p.rows[0]).toMatchObject({ row: 2, name: 'Soft-close hinge', store: 'Main store', value: 50, newGroup: true, errors: [] });
    expect(await count()).toBe(0);

    // a store name that does not match rejects the row - and then nothing in the sheet is imported
    const bad = [row('Gas lift 100N'), row('Tower bolt', { location: 'MAIN STOR ' })];
    p = (await a.post('/inventory/import', { preview: true, rows: bad }).expect(201)).body;
    expect(p).toMatchObject({ ok: false, summary: { valid: 1, invalid: 1 } });
    expect(p.rows[1].errors[0]).toMatch(/Store "MAIN STOR" does not exist \(stores: "Main store"\)/);
    const refused = (await a.post('/inventory/import', { rows: bad }).expect(400)).body;
    expect(refused.message).toMatch(/Nothing was imported: 1 row has problems/);
    expect(await count()).toBe(0);

    // a clean sheet is imported in full (the store also matches by its code), stock and price included
    const ok = (await a.post('/inventory/import', { rows: [row('Soft-close hinge'), row('Drawer channel 18"', { category: 'Channels', sku: 'DC-18', location: 'MAIN' }), row('Screw 1"', { openingQty: undefined, unitCost: undefined, location: '' })] }).expect(201)).body;
    expect(ok).toMatchObject({ ok: true, created: 3, openings: 2, groups: 1, categories: 2, stockValue: 100 });
    expect(await qtyOf('Soft-close hinge')).toBe(10);
    expect(await qtyOf('Screw 1"')).toBe(0);

    // a Tool column marks returnable tools (yes / no, blank = no); anything else is reported
    p = (await a.post('/inventory/import', { preview: true, rows: [row('Drill', { isTool: 'Yes' }), row('Clamp', { isTool: 'maybe' }), row('Ladder', { isTool: 'n' })] }).expect(201)).body;
    expect(p.rows.map((r: any) => r.isTool)).toEqual([true, false, false]);
    expect(p.rows[1].errors).toEqual(['Tool "maybe" should be Yes or No']);
    await a.post('/inventory/import', { rows: [row('Drill', { isTool: ' YES ' }), row('Ladder', { isTool: 'No' })] }).expect(201);
    const tools = (await a.get('/inventory/stock?kind=tools').expect(200)).body.items.map((i: any) => i.name);
    expect(tools).toEqual(['Drill']);

    // the same sheet again: every row is already in the catalog, nothing changes
    p = (await a.post('/inventory/import', { preview: true, rows: [row('Soft-close hinge')] }).expect(201)).body;
    expect(p.rows[0].errors[0]).toMatch(/already in the catalog/);
    await a.post('/inventory/import', { rows: [row('Soft-close hinge'), row('New thing')] }).expect(400);
    expect(await qtyOf('Soft-close hinge')).toBe(10);
    expect(await count()).toBe(5);

    // other spellings, repeats in the sheet, reused SKUs, bad numbers and a missing price are all reported per row
    p = (await a.post('/inventory/import', { preview: true, rows: [
      row('  soft-CLOSE   hinge '),
      row('Gas lift 100N'),
      row('gas lift 100n'),
      row('Gas lift 150N', { sku: 'DC-18' }),
      row('Tower bolt', { openingQty: 'ten' }),
      row('Handle', { unitCost: undefined }),
      row('', { unit: '' }),
    ] }).expect(201)).body;
    expect(p.summary).toMatchObject({ rows: 7, valid: 1, invalid: 6 });
    const err = (n: number) => p.rows.find((r: any) => r.row === n).errors.join(' | ');
    expect(err(2)).toMatch(/already in the catalog/);
    expect(err(4)).toMatch(/Same item as row 3 of the sheet/);
    expect(err(5)).toMatch(/SKU DC-18 is already used/);
    expect(err(6)).toMatch(/Qty "ten" is not a number/);
    expect(err(7)).toMatch(/Unit cost is missing/);
    expect(err(8)).toMatch(/Name is missing.*Unit is missing/);

    // adding or renaming one item by hand follows the same rule
    const rows2 = (await a.get('/inventory/stock').expect(200)).body.items;
    const hinge = rows2.find((i: any) => i.name === 'Soft-close hinge');
    const hingeItem = (await a.get(`/inventory/items/${hinge.id ?? hinge.itemId}`).expect(200)).body;
    await a.post('/inventory/items', { categoryId: String(hingeItem.categoryId ?? hingeItem.item?.categoryId), name: 'SOFT-CLOSE  HINGE', unit: 'pcs' }).expect(409);
    const screw = rows2.find((i: any) => i.name === 'Screw 1"');
    await a.patch(`/inventory/items/${screw.id ?? screw.itemId}`, { name: 'drawer channel 18"' }).expect(409);
    await a.patch(`/inventory/items/${screw.id ?? screw.itemId}`, { name: 'Screw 1.5"' }).expect(200);

    // data that would be silently dropped is refused: a price or store without a quantity, and unrecognised columns
    const q = (await a.post('/inventory/import', { preview: true, rows: [
      row('Cost no qty', { openingQty: undefined }),
      row('Zero qty', { openingQty: 0 }),
      row('Store no qty', { openingQty: undefined, unitCost: undefined }),
      row('Plain item', { openingQty: undefined, unitCost: undefined, location: '' }),
    ] }).expect(201)).body;
    expect(q.rows[0].errors.join(' ')).toMatch(/Unit cost is given but Qty is missing or zero/);
    expect(q.rows[1].errors.join(' ')).toMatch(/Unit cost is given but Qty is missing or zero/);
    expect(q.rows[2].errors.join(' ')).toMatch(/Store is given but Qty is missing or zero/);
    expect(q.rows[3].errors).toEqual([]);
    const ignored = ['Column G (no header)'];
    const q2 = (await a.post('/inventory/import', { preview: true, ignoredColumns: ignored, rows: [row('Clean one')] }).expect(201)).body;
    expect(q2.ok).toBe(false);
    expect(q2.summary.invalid).toBe(0);
    expect(q2.sheetErrors[0]).toMatch(/Column G \(no header\) has data but is not a column the import understands/);
    const refusedCols = (await a.post('/inventory/import', { ignoredColumns: ignored, rows: [row('Clean one')] }).expect(400)).body;
    expect(refusedCols.message).toMatch(/Nothing was imported: Column G \(no header\)/);
  });
});
