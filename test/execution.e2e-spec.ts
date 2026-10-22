import { Harness, startHarness } from './helpers/harness';

describe('site execution inventory (e2e)', () => {
  let h: Harness;
  beforeAll(async () => {
    h = await startHarness();
  });
  afterAll(async () => h.close());

  it('fulfils a request through store, other site, local buy and vendor, with partial receipts and returns', async () => {
    const { adminToken, adminId } = await h.createEnterprise('BuildCo', ['execution'], 'admin@build.test');
    const a = h.api(adminToken);
    const id = (x: any) => x.id ?? x._id;

    const cement = (await a.post('/execution/items', { name: 'Cement', unit: 'bag', storeQty: 100, reorderLevel: 20 }).expect(201)).body;
    const vendor = (await a.post('/execution/vendors', { name: 'Shree Traders' }).expect(201)).body;
    for (const n of ['Tower A', 'Tower B', 'Tower C']) await a.post('/projects', { name: n }).expect(201);
    const projects = (await a.get('/projects').expect(200)).body;
    const list = projects.items ?? projects;
    const byName = (n: string) => id(list.find((p: any) => p.name === n));
    const [A, B, C] = [byName('Tower A'), byName('Tower B'), byName('Tower C')];
    await a.put(`/execution/sites/${A}/assignment`, { supervisorId: adminId, managerId: adminId }).expect(200);
    await a.put(`/execution/sites/${B}/assignment`, { supervisorId: adminId }).expect(200);

    // only the assigned supervisor may raise requests
    await a.post('/execution/requests', { projectId: C, lines: [{ itemId: id(cement), qty: 5 }] }).expect(403);

    // seed site B with 30 bags from the store
    const rb = (await a.post('/execution/requests', { projectId: B, lines: [{ itemId: id(cement), qty: 30 }] }).expect(201)).body;
    await a.post(`/execution/requests/${id(rb)}/lines/${id(rb.lines[0])}/allocate`, { fromStore: 101 }).expect(400); // more than asked
    await a.post(`/execution/requests/${id(rb)}/lines/${id(rb.lines[0])}/allocate`, { fromStore: 30 }).expect(201);
    let q = (await a.get('/execution/dispatches').expect(200)).body;
    expect(q).toHaveLength(1);
    await a.post(`/execution/requests/${id(rb)}/lines/${id(rb.lines[0])}/receive`, { fromStore: 30 }).expect(400); // not dispatched yet
    await a.post(`/execution/dispatches/${id(q[0])}/dispatch`).expect(201);
    await a.post(`/execution/requests/${id(rb)}/lines/${id(rb.lines[0])}/receive`, { fromStore: 30 }).expect(201);
    expect((await a.get(`/execution/sites/${B}/stock`).expect(200)).body[0]).toMatchObject({ name: 'Cement', qty: 30 });
    expect((await a.get('/execution/items').expect(200)).body[0].storeQty).toBe(70);

    // site A needs 50: 20 store + 10 from B + 5 local + 15 vendor
    const ra = (await a.post('/execution/requests', { projectId: A, lines: [{ itemId: id(cement), qty: 50, notes: 'for slab' }] }).expect(201)).body;
    const rid = id(ra);
    const lid = id(ra.lines[0]);
    await a.post(`/execution/requests/${rid}/lines/${lid}/allocate`, { fromStore: 71 }).expect(400);
    await a.post(`/execution/requests/${rid}/lines/${lid}/allocate`, { fromStore: 20, purchase: 15 }).expect(400); // vendor missing
    await a.post(`/execution/requests/${rid}/lines/${lid}/allocate`, { fromStore: 20, siteToSite: [{ siteId: A, qty: 10 }] }).expect(400); // cannot lend to itself
    await a.post(`/execution/requests/${rid}/lines/${lid}/allocate`, { fromStore: 20, siteToSite: [{ siteId: B, qty: 31 }] }).expect(400); // B holds 30
    await a.post(`/execution/requests/${rid}/lines/${lid}/allocate`, { fromStore: 20, siteToSite: [{ siteId: B, qty: 10 }], localPurchase: 5, purchase: 15, vendorId: id(vendor) }).expect(201);

    let d = (await a.get(`/execution/requests/${rid}`).expect(200)).body;
    expect(d.status).toBe('approved');
    expect(d.lines[0].fulfilments.map((f: any) => f.kind).sort()).toEqual(['local', 'purchase', 'site', 'store']);
    const purchases = (await a.get('/execution/purchases?type=site').expect(200)).body;
    expect(purchases.items[0]).toMatchObject({ qty: 15, status: 'approved', vendorName: 'Shree Traders', type: 'site' });

    // dispatch the store and site legs; receive them in instalments
    for (const f of (await a.get('/execution/dispatches').expect(200)).body) await a.post(`/execution/dispatches/${id(f)}/dispatch`).expect(201);
    const rcv = (b: any) => a.post(`/execution/requests/${rid}/lines/${lid}/receive`, b);
    await rcv({ fromStore: 25 }).expect(400); // only 20 due
    await rcv({}).expect(400); // nothing entered
    await rcv({ fromStore: 12, siteToSite: [{ siteId: B, qty: 10 }] }).expect(201);
    await rcv({ fromStore: 8, localPurchase: 5 }).expect(201);
    expect((await a.get(`/execution/sites/${A}/stock`).expect(200)).body[0].qty).toBe(35);
    d = (await a.get(`/execution/requests/${rid}`).expect(200)).body;
    expect(d.lines[0].status).toBe('approved'); // vendor part still outstanding
    const pending = (await a.get('/execution/reports/pending').expect(200)).body;
    expect(pending.rows).toHaveLength(1);
    await rcv({ purchase: 15 }).expect(201);
    d = (await a.get(`/execution/requests/${rid}`).expect(200)).body;
    expect(d.lines[0].status).toBe('received');
    expect(d.status).toBe('received');
    expect((await a.get(`/execution/sites/${A}/stock`).expect(200)).body[0].qty).toBe(50);
    expect((await a.get(`/execution/sites/${B}/stock`).expect(200)).body[0].qty).toBe(20); // lent 10
    expect((await a.get('/execution/items').expect(200)).body[0].storeQty).toBe(50); // 70 - the 20 that came from the store

    // the request tells its whole story: who and when, per step
    expect(d.requestedByName).toBeTruthy();
    expect(d.history.map((h: any) => h.action)).toEqual(['created', 'approved', 'dispatched', 'dispatched', 'received', 'received', 'received', 'received', 'received', 'received']);
    expect(d.history.every((h: any) => h.byName && h.at)).toBe(true);
    expect(d.history[1].label).toContain('20 from the store');
    expect(d.lines[0].fulfilments.find((f: any) => f.kind === 'store')).toMatchObject({ dispatchedByName: expect.any(String), receivedByName: expect.any(String) });
    const pur = (await a.get(`/execution/purchases/${id(purchases.items[0])}`).expect(200)).body;
    expect(pur.status).toBe('received'); // delivered to the site with the request
    expect(pur.history.map((h: any) => h.action)).toEqual(['created', 'approved', 'received']);

    // stock trail: site A saw every channel arrive, B lent, the store issued
    const siteA = (await a.get(`/execution/transactions?scope=site&projectId=${A}`).expect(200)).body;
    expect(siteA.items.map((t: any) => t.type).sort()).toEqual(['borrowed_from_site', 'local_purchase', 'receipt_from_store', 'receipt_from_store', 'vendor_purchase']);
    expect(siteA.items.reduce((n: number, t: any) => n + t.qtyDelta, 0)).toBe(50);
    expect(siteA.items[0]).toMatchObject({ siteName: 'Tower A', itemName: 'Cement', refNumber: d.number });
    const siteB = (await a.get(`/execution/transactions?scope=site&projectId=${B}`).expect(200)).body;
    expect(siteB.items.map((t: any) => [t.type, t.qtyDelta]).sort()).toEqual([['lent_to_site', -10], ['receipt_from_store', 30]]);
    const store = (await a.get('/execution/transactions?scope=store').expect(200)).body;
    expect(store.items.filter((t: any) => t.type === 'opening')).toHaveLength(1);
    expect(store.items[0].runningQty).toBe(50);
    expect((await a.get('/execution/transactions?scope=store&type=issued_to_site&q=cement').expect(200)).body.total).toBe(3);
    expect((await a.get('/execution/transactions?scope=store&q=zzz').expect(200)).body.total).toBe(0);
  });

  it('returns to store or vendor and restocks the store through purchasing', async () => {
    const { adminToken, adminId } = await h.createEnterprise('BuildCo2', ['execution'], 'admin@build2.test');
    const a = h.api(adminToken);
    const id = (x: any) => x.id ?? x._id;
    const sand = (await a.post('/execution/items', { name: 'Sand', unit: 'ton', storeQty: 10 }).expect(201)).body;
    const p = (await a.post('/projects', { name: 'Villa' }).expect(201)).body;
    await a.put(`/execution/sites/${id(p)}/assignment`, { supervisorId: adminId }).expect(200);
    const r = (await a.post('/execution/requests', { projectId: id(p), lines: [{ itemId: id(sand), qty: 8 }] }).expect(201)).body;
    const rid = id(r), lid = id(r.lines[0]);
    await a.post(`/execution/requests/${rid}/lines/${lid}/cancel`).expect(201);
    const r2 = (await a.post('/execution/requests', { projectId: id(p), lines: [{ itemId: id(sand), qty: 8 }] }).expect(201)).body;
    await a.post(`/execution/requests/${id(r2)}/lines/${id(r2.lines[0])}/allocate`, { fromStore: 8 }).expect(201);
    const f = (await a.get('/execution/dispatches').expect(200)).body[0];
    await a.post(`/execution/dispatches/${id(f)}/dispatch`).expect(201);
    await a.post(`/execution/requests/${id(r2)}/lines/${id(r2.lines[0])}/receive`, { fromStore: 8 }).expect(201);

    await a.post('/execution/returns', { projectId: id(p), itemId: id(sand), qty: 9 }).expect(400); // holds 8
    const ret = (await a.post('/execution/returns', { projectId: id(p), itemId: id(sand), qty: 5, reason: 'surplus' }).expect(201)).body;
    await a.post('/execution/returns', { projectId: id(p), itemId: id(sand), qty: 4 }).expect(400); // 5 already on its way back, only 3 left
    await a.post(`/execution/returns/${id(ret)}/receive`).expect(400); // not approved
    await a.post(`/execution/returns/${id(ret)}/approve`, { toVendor: false }).expect(201);
    await a.post(`/execution/returns/${id(ret)}/receive`).expect(201);
    expect((await a.get(`/execution/sites/${id(p)}/stock`).expect(200)).body[0].qty).toBe(3);
    expect((await a.get('/execution/items').expect(200)).body[0].storeQty).toBe(7); // 10 - 8 + 5

    const ret2 = (await a.post('/execution/returns', { projectId: id(p), itemId: id(sand), qty: 3 }).expect(201)).body;
    await a.post(`/execution/returns/${id(ret2)}/approve`, { toVendor: true }).expect(201);
    await a.post(`/execution/returns/${id(ret2)}/receive`, { qty: 2 }).expect(201); // vendor accepted only 2
    expect((await a.get(`/execution/sites/${id(p)}/stock`).expect(200)).body[0].qty).toBe(1);
    expect((await a.get('/execution/items').expect(200)).body[0].storeQty).toBe(7); // vendor returns never touch the store

    // restock the store
    const v = (await a.post('/execution/vendors', { name: 'Sand Co' }).expect(201)).body;
    const pr = (await a.post('/execution/purchases', { itemId: id(sand), qty: 20 }).expect(201)).body;
    await a.post(`/execution/purchases/${id(pr)}/quotes`, { vendorName: 'Sand Co', price: 900 }).expect(201);
    await a.post(`/execution/purchases/${id(pr)}/decision`, { approve: true }).expect(400); // no vendor chosen
    await a.put(`/execution/purchases/${id(pr)}/vendor`, { vendorId: id(v) }).expect(200);
    await a.post(`/execution/purchases/${id(pr)}/receive`).expect(400); // not approved
    await a.post(`/execution/purchases/${id(pr)}/decision`, { approve: true }).expect(201);
    await a.post(`/execution/purchases/${id(pr)}/invoices`, { key: 'k/1.pdf', name: 'inv.pdf' }).expect(201);
    await a.post(`/execution/purchases/${id(pr)}/receive`).expect(201);
    expect((await a.get('/execution/items').expect(200)).body[0].storeQty).toBe(27);
    await a.post(`/execution/purchases/${id(pr)}/receive`).expect(400); // only once

    const pd = (await a.get(`/execution/purchases/${id(pr)}`).expect(200)).body;
    expect(pd.history.map((h: any) => h.action)).toEqual(['created', 'quoted', 'vendor_set', 'approved', 'invoice_attached', 'received']);
    expect(pd).toMatchObject({ decidedByName: expect.any(String), receivedByName: expect.any(String) });
    expect(pd.invoices[0].uploadedByName).toBeTruthy();
    const rd = (await a.get(`/execution/returns/${id(ret2)}`).expect(200)).body;
    expect(rd.history.map((h: any) => h.action)).toEqual(['created', 'approved', 'received']);
    expect(rd).toMatchObject({ decidedByName: expect.any(String), receivedByName: expect.any(String), finalQty: 2 });
    const cancelled = (await a.get('/execution/requests').expect(200)).body.items.find((x: any) => id(x) === rid);
    expect(cancelled.lines[0]).toMatchObject({ status: 'cancelled' });
    const cd = (await a.get(`/execution/requests/${rid}`).expect(200)).body;
    expect(cd.lines[0].cancelledByName).toBeTruthy();
    expect(cd.history.map((h: any) => h.action)).toEqual(['created', 'cancelled']);
    // the store trail has the restock, the returns and the opening stock
    const trail = (await a.get('/execution/transactions?scope=store').expect(200)).body.items.map((t: any) => t.type);
    expect(trail).toEqual(expect.arrayContaining(['opening', 'issued_to_site', 'return_in', 'purchase_receipt']));
  });

  it('is unreachable when the module is off', async () => {
    const { adminToken } = await h.createEnterprise('NoExec', ['projects'], 'admin@noexec.test');
    await h.api(adminToken).get('/execution/items').expect(403);
  });
});
