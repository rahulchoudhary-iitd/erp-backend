import { Harness, startHarness } from './helpers/harness';

const id = (x: any) => x.id ?? x._id;

describe('site execution: BOQ, two-level approval, costing, loans, POs, work orders (e2e)', () => {
  let h: Harness;
  beforeAll(async () => {
    h = await startHarness();
  });
  afterAll(async () => h.close());

  /** a person holding exactly these permissions (everything is permission based) */
  async function person(adminToken: string, name: string, email: string, permissions: string[]) {
    const a = h.api(adminToken);
    const role = (await a.post('/roles', { name: `${name} role`, permissions }).expect(201)).body;
    const u = (await a.post('/users', { name, email, roleId: id(role) }).expect(201)).body;
    const token = new URL(u.setPasswordUrl).searchParams.get('token');
    await h.http().post('/api/v1/auth/set-password').send({ token, password: 'password1234' }).expect(200);
    return { id: id(u.user), api: h.api(await h.login(email, 'password1234')) };
  }

  it('BOQ-limited requests, project manager then procurement, every channel costed, loans, work orders and project cost', async () => {
    const { adminToken } = await h.createEnterprise('BuildCo', ['execution'], 'admin@build.test');
    const admin = h.api(adminToken);
    const sup = await person(adminToken, 'Sam Supervisor', 'sup@build.test', ['execution.request', 'execution.wo_progress']);
    const pmA = await person(adminToken, 'Asha PM', 'pma@build.test', ['execution.approve_pm']);
    const pmB = await person(adminToken, 'Bala PM', 'pmb@build.test', ['execution.approve_pm']);
    const proc = await person(adminToken, 'Priya Procurement', 'proc@build.test', ['execution.approve_procurement', 'execution.procure', 'execution.view_costs']);
    const store = await person(adminToken, 'Store Keeper', 'store@build.test', ['execution.store']);
    const approver = await person(adminToken, 'Vikram Approver', 'boq@build.test', ['execution.boq_approve', 'execution.wo_approve', 'execution.view_costs']);

    const cement = (await admin.post('/execution/items', { name: 'Cement', unit: 'bag', storeQty: 100, openingRate: 400 }).expect(201)).body;
    const vendor = (await admin.post('/execution/vendors', { name: 'Shree Traders', gstin: '29ABCDE1234F1Z5' }).expect(201)).body;
    const mason = (await admin.post('/execution/vendors', { name: 'Raju Contractors', contractor: true }).expect(201)).body;
    const A = id((await admin.post('/projects', { name: 'Tower A', budgets: { studio: 0, furniture: 0 } }).expect(201)).body);
    const B = id((await admin.post('/projects', { name: 'Tower B' }).expect(201)).body);
    await admin.put(`/execution/sites/${A}/assignment`, { supervisorId: sup.id, managerId: pmA.id }).expect(200);
    await admin.put(`/execution/sites/${B}/assignment`, { supervisorId: sup.id, managerId: pmB.id }).expect(200);
    const items = (await admin.get('/execution/items').expect(200)).body;
    expect(items[0]).toMatchObject({ storeQty: 100, storeValue: 40000, avgCost: 400 });
    expect((await sup.api.get('/execution/items').expect(200)).body[0].storeValue).toBeUndefined(); // no cost permission

    // ---- BOQ: prepared, approved by someone else; requests need it and stay within it
    await sup.api.post('/execution/requests', { projectId: A, lines: [{ itemId: id(cement), qty: 5 }] }).expect(400); // no approved BOQ yet
    // the setting lets requests through before the BOQ (unchecked), and a BOQ later brings the limits back
    await admin.put('/execution/settings', { allowRequestsWithoutBoq: true }).expect(200);
    const early = (await sup.api.post('/execution/requests', { projectId: A, lines: [{ itemId: id(cement), qty: 5 }] }).expect(201)).body;
    expect(early.lines[0].boq ?? null).toBeNull(); // nothing checked against a BOQ
    await pmA.api.post(`/execution/requests/${id(early)}/pm-decision`, { decisions: [{ lineId: id(early.lines[0]), approve: false, reason: 'not needed' }] }).expect(201);
    await admin.put('/execution/settings', { allowRequestsWithoutBoq: false }).expect(200);
    await sup.api.post('/execution/requests', { projectId: A, lines: [{ itemId: id(cement), qty: 5 }] }).expect(400);
    const boqLines = [{ kind: 'material', itemId: id(cement), qty: 60, rate: 410 }, { kind: 'labour', description: 'Mason work', unit: 'sqm', qty: 100, rate: 50 }];
    await admin.put(`/execution/sites/${A}/boq`, { lines: boqLines }).expect(200);
    await admin.post(`/execution/sites/${A}/boq/submit`).expect(201);
    await admin.post(`/execution/sites/${A}/boq/decision`, { approve: true }).expect(403); // prepared it himself
    await approver.api.post(`/execution/sites/${A}/boq/decision`, { approve: true }).expect(201);
    expect((await admin.get(`/projects/${A}`).expect(200)).body.budgets.execution).toBe(29600); // BOQ total becomes the execution budget
    await admin.put(`/execution/sites/${B}/boq`, { lines: [{ kind: 'material', itemId: id(cement), qty: 40, rate: 400 }] }).expect(200);
    await admin.post(`/execution/sites/${B}/boq/submit`).expect(201);
    await approver.api.post(`/execution/sites/${B}/boq/decision`, { approve: true }).expect(201);
    const supBoq = (await sup.api.get(`/execution/sites/${A}/boq`).expect(200)).body;
    expect(supBoq.lines[0]).toMatchObject({ qty: 60, remaining: 60 });
    expect(supBoq.lines[0].rate).toBeUndefined(); // quantities for everyone, prices only with permission
    expect(supBoq.totalAmount).toBeUndefined();

    // ---- seed site B with 30 bags from the store (two approvals, dispatch, receipt at the store's average cost)
    const rb = (await sup.api.post('/execution/requests', { projectId: B, lines: [{ itemId: id(cement), qty: 30 }] }).expect(201)).body;
    const rbl = id(rb.lines[0]);
    await proc.api.post(`/execution/requests/${id(rb)}/lines/${rbl}/allocate`, { fromStore: 30 }).expect(400); // project manager first
    await pmA.api.post(`/execution/requests/${id(rb)}/pm-decision`, { decisions: [{ lineId: rbl, approve: true }] }).expect(403); // not B's manager
    await pmB.api.post(`/execution/requests/${id(rb)}/pm-decision`, { decisions: [{ lineId: rbl, approve: true }] }).expect(201);
    await proc.api.post(`/execution/requests/${id(rb)}/lines/${rbl}/allocate`, { fromStore: 30 }).expect(201);
    await store.api.post(`/execution/dispatches/${id((await store.api.get('/execution/dispatches').expect(200)).body[0])}/dispatch`).expect(201);
    await sup.api.post(`/execution/requests/${id(rb)}/lines/${rbl}/receive`, { fromStore: 30 }).expect(201);

    // ---- site A: limit, flag, both levels, then every channel
    await sup.api.post('/execution/requests', { projectId: A, lines: [{ itemId: id(cement), qty: 61 }] }).expect(400); // above the BOQ's 60
    const ra = (await sup.api.post('/execution/requests', { projectId: A, lines: [{ itemId: id(cement), qty: 50 }] }).expect(201)).body;
    const rid = id(ra), lid = id(ra.lines[0]);
    expect(ra.lines[0].boq).toMatchObject({ boqQty: 60, usedBefore: 0, flagged: false });
    let d = (await pmA.api.get(`/execution/requests/${rid}`).expect(200)).body;
    expect(d.lines[0].boqNow).toMatchObject({ boqQty: 60, used: 50, remaining: 10 }); // the approver sees what is left
    await pmA.api.post(`/execution/requests/${rid}/pm-decision`, { decisions: [{ lineId: lid, approve: true, qty: 51 }] }).expect(400); // more than asked
    await pmA.api.post(`/execution/requests/${rid}/pm-decision`, { decisions: [{ lineId: lid, approve: true }] }).expect(201);
    await proc.api.post(`/execution/requests/${rid}/lines/${lid}/allocate`, { fromStore: 20, purchase: 15, vendorId: id(vendor) }).expect(400); // a PO needs its price
    await proc.api.post(`/execution/requests/${rid}/lines/${lid}/allocate`, { fromStore: 20, siteToSite: [{ siteId: B, qty: 10, transferType: 'loan' }], localPurchase: 5, purchase: 15, vendorId: id(vendor), rate: 420, gstPercent: 18 }).expect(201);
    d = (await proc.api.get(`/execution/requests/${rid}`).expect(200)).body;
    expect(d.lines[0].fulfilments.find((f: any) => f.kind === 'site')).toMatchObject({ status: 'awaiting_provider', transferType: 'loan' });
    const sitePo = (await proc.api.get('/execution/pos?deliverTo=site').expect(200)).body.items[0];
    expect(sitePo).toMatchObject({ status: 'approved', vendorName: 'Shree Traders', subtotal: 6300, gstAmount: 1134, totalAmount: 7434 });

    // the providing site's project manager approves giving its material; only then can it be dispatched
    const transfer = (await pmB.api.get('/execution/transfers/awaiting').expect(200)).body[0];
    expect((await pmA.api.get('/execution/transfers/awaiting').expect(200)).body).toHaveLength(0);
    await sup.api.post(`/execution/dispatches/${id(transfer)}/dispatch`).expect(400);
    await pmB.api.post(`/execution/transfers/${id(transfer)}/decision`, { approve: true }).expect(201);
    for (const f of (await store.api.get('/execution/dispatches').expect(200)).body) await store.api.post(`/execution/dispatches/${id(f)}/dispatch`).expect(201);
    for (const f of (await sup.api.get('/execution/dispatches').expect(200)).body) await sup.api.post(`/execution/dispatches/${id(f)}/dispatch`).expect(201);

    const rcv = (b: any) => sup.api.post(`/execution/requests/${rid}/lines/${lid}/receive`, b);
    await rcv({ localPurchase: 5, localAmount: 2100 }).expect(400); // the bill is required
    await rcv({ fromStore: 20, siteToSite: [{ siteId: B, qty: 10 }], localPurchase: 5, localAmount: 2100, localBill: { key: 'k/bill.jpg', name: 'bill.jpg' } }).expect(201);
    await rcv({ purchase: 15, challanNo: 'DC-77', challan: { key: 'k/dc.jpg', name: 'dc.jpg' } }).expect(201);
    d = (await sup.api.get(`/execution/requests/${rid}`).expect(200)).body;
    expect(d.lines[0].status).toBe('received');
    const po = (await proc.api.get(`/execution/pos/${id(sitePo)}`).expect(200)).body;
    expect(po).toMatchObject({ status: 'received' });
    expect(po.grns[0]).toMatchObject({ challanNo: 'DC-77', byName: 'Sam Supervisor' });

    // real cost: store 20 x 400 + loan 10 x 400 (B's average) + local 2,100 + PO 15 x 420; B is credited what it lent
    let costA = (await proc.api.get(`/execution/sites/${A}/cost`).expect(200)).body;
    expect(costA.actual.total).toBe(8000 + 4000 + 2100 + 6300);
    expect(costA.actual.bySource).toMatchObject({ store_issue: 8000, loan_in: 4000, local_purchase: 2100, vendor_purchase: 6300 });
    expect(costA.loans).toMatchObject({ borrowedValue: 4000 });
    expect((await proc.api.get(`/execution/sites/${B}/cost`).expect(200)).body.actual.total).toBe(12000 - 4000);
    await sup.api.get(`/execution/sites/${A}/cost`).expect(403);
    expect((await admin.get(`/execution/sites/${A}/stock`).expect(200)).body[0]).toMatchObject({ qty: 50, value: 20400 });

    // BOQ: 50 held, so only 10 more; the last 10 is flagged to the approvers
    await sup.api.post('/execution/requests', { projectId: A, lines: [{ itemId: id(cement), qty: 11 }] }).expect(400);
    const last = (await sup.api.post('/execution/requests', { projectId: A, lines: [{ itemId: id(cement), qty: 10 }] }).expect(201)).body;
    expect(last.lines[0].boq).toMatchObject({ flagged: true, usagePercent: 100 });
    const undelivered = (await proc.api.get('/execution/reports/undelivered').expect(200)).body;
    expect(undelivered.rows.find((r: any) => r.stage === 'awaiting_pm')).toMatchObject({ project: 'Tower A', qty: 10, flagged: true });
    expect(undelivered.rows.find((r: any) => r.stage === 'loan_outstanding')).toMatchObject({ qty: 10, value: 4000 });

    // ---- the loan: 4 back (cost goes back with it), the other 6 made permanent with both approvals
    const loan = (await sup.api.get(`/execution/loans?projectId=${A}`).expect(200)).body[0];
    expect(loan).toMatchObject({ qty: 10, outstanding: 10, fromName: 'Tower B', toName: 'Tower A' });
    expect(loan.unitCost).toBeUndefined(); // costs hidden from the supervisor
    await sup.api.post(`/execution/loans/${id(loan)}/send-back`, { qty: 11 }).expect(400);
    await sup.api.post(`/execution/loans/${id(loan)}/send-back`, { qty: 4 }).expect(201);
    await sup.api.post(`/execution/loans/${id(loan)}/receive-back`, { qty: 4 }).expect(201); // he supervises B as well
    await sup.api.post(`/execution/loans/${id(loan)}/permanent`, { qty: 6, note: 'used in the slab' }).expect(201);
    await pmA.api.post(`/execution/loans/${id(loan)}/permanent/decision`, { as: 'provider', approve: true }).expect(403); // not the lending site's manager
    await pmB.api.post(`/execution/loans/${id(loan)}/permanent/decision`, { as: 'provider', approve: true }).expect(201);
    let loans = (await proc.api.get(`/execution/loans?projectId=${A}`).expect(200)).body;
    expect(loans[0]).toMatchObject({ outstanding: 6, status: 'open', permanentRequest: { qty: 6, providerApprovedByName: 'Bala PM' } });
    await proc.api.post(`/execution/loans/${id(loan)}/permanent/decision`, { as: 'procurement', approve: true }).expect(201);
    loans = (await proc.api.get(`/execution/loans?projectId=${A}`).expect(200)).body;
    expect(loans[0]).toMatchObject({ returnedQty: 4, permanentQty: 6, outstanding: 0, status: 'closed' });
    costA = (await proc.api.get(`/execution/sites/${A}/cost`).expect(200)).body;
    expect(costA.actual.total).toBe(20400 - 1600); // the 4 returned at the loan cost; making 6 permanent moves nothing
    expect((await proc.api.get(`/execution/sites/${B}/cost`).expect(200)).body.actual.total).toBe(8000 + 1600);

    // ---- work order on the BOQ's labour line: limited by it, approved by someone else, cost as work is done
    const woBody = { projectId: A, type: 'labour', contractorId: id(mason), title: 'Masonry - tower A', lines: [{ boqLineId: id(supBoq.lines[1]), description: 'Mason work', unit: 'sqm', qty: 101, rate: 55 }], gstPercent: 18, startDate: '2026-11-01', endDate: '2026-12-31', terms: { payment: 'Fortnightly on measurement', retentionPercent: 5, penalty: '0.5% per week of delay, max 5%' } };
    await admin.post('/execution/work-orders', woBody).expect(400); // more than the BOQ's 100 sqm
    const wo = (await admin.post('/execution/work-orders', { ...woBody, lines: [{ ...woBody.lines[0], qty: 40 }] }).expect(201)).body;
    await admin.post(`/execution/work-orders/${id(wo)}/decision`, { approve: true }).expect(403); // wrote it
    await sup.api.post(`/execution/work-orders/${id(wo)}/progress`, { lines: [{ lineId: id(wo.lines[0]), qty: 10 }] }).expect(400); // not approved yet
    await approver.api.post(`/execution/work-orders/${id(wo)}/decision`, { approve: true }).expect(201);
    await sup.api.post(`/execution/work-orders/${id(wo)}/progress`, { lines: [{ lineId: id(wo.lines[0]), qty: 10 }] }).expect(201);
    expect((await sup.api.get(`/execution/work-orders/${id(wo)}`).expect(200)).body.lines[0].rate).toBeUndefined();
    costA = (await proc.api.get(`/execution/sites/${A}/cost`).expect(200)).body;
    expect(costA.actual.byCategory).toMatchObject({ material: 18800, labour: 550 });
    expect(costA.committed).toMatchObject({ workOrders: 30 * 55, purchaseOrders: 0 });
    expect(costA).toMatchObject({ budget: { execution: 29600 }, forecast: 18800 + 550 + 1650 });
    expect(costA.lines.find((l: any) => l.kind === 'labour')).toMatchObject({ boqAmount: 5000, contracted: 2200, actualAmount: 550, committed: 1650 });

    // ---- BOQ change: approved by someone else, never below what is used
    const usedLine = id(supBoq.lines[0]);
    await admin.post(`/execution/sites/${A}/boq/changes`, { ops: [{ op: 'update', lineId: usedLine, qty: 40 }], reason: 'less needed' }).expect(400); // 56 used (46 held after the loan return + 10 pending)
    const ch = (await admin.post(`/execution/sites/${A}/boq/changes`, { ops: [{ op: 'update', lineId: usedLine, qty: 80 }], reason: 'extra floor' }).expect(201)).body;
    await approver.api.post(`/execution/boq-changes/${id(ch)}/decision`, { approve: true }).expect(201);
    const boq2 = (await proc.api.get(`/execution/sites/${A}/boq`).expect(200)).body;
    expect(boq2).toMatchObject({ version: 2 });
    expect(boq2.lines[0]).toMatchObject({ qty: 80, used: 56, remaining: 24 });
    await sup.api.post('/execution/requests', { projectId: A, lines: [{ itemId: id(cement), qty: 20 }] }).expect(201); // now within the BOQ

    // ---- material reconciliation of site A
    const rec = (await proc.api.get(`/execution/sites/${A}/reconciliation`).expect(200)).body.rows[0];
    expect(rec).toMatchObject({ name: 'Cement', boqQty: 80, totalIn: 50, held: 46, in: { fromStore: 20, borrowed: 10, localPurchase: 5, vendorPurchase: 15 }, out: { loanReturnedOut: 4 } });
    expect(rec.actualAmount).toBe(18800);

    // ---- BOQ against actuals: original vs current BOQ, quantity / rate / amount, estimate at completion
    await sup.api.get(`/execution/sites/${A}/analysis`).expect(403);
    const an = (await proc.api.get(`/execution/sites/${A}/analysis`).expect(200)).body;
    expect(an.totals).toMatchObject({ boqAmount: 37800, originalBoqAmount: 29600, actual: 18800 + 550 });
    expect(an.boq).toMatchObject({ version: 2, changes: 1 });
    const cem = an.lines.find((l: any) => l.kind === 'material');
    expect(cem).toMatchObject({ boqQty: 80, originalQty: 60, actualQty: 46, actualAmount: 18800 });
    expect(cem.sources.map((s: any) => s.source).sort()).toEqual(expect.arrayContaining(['loan_in', 'local_purchase', 'store_issue', 'vendor_purchase']));
    const lab = an.lines.find((l: any) => l.kind === 'labour');
    expect(lab).toMatchObject({ contractedQty: 40, actualQty: 10, actualAmount: 550, committedAmount: 1650, avgRate: 55, rateVariance: -200, eac: 2200 + 60 * 50 });
    expect(an.categories.find((c: any) => c.key === 'labour')).toMatchObject({ boqAmount: 5000, actual: 550, committed: 1650 });
    expect(an.timeline).toHaveLength(1);
    expect(an.timeline[0].cumulative).toBe(18800 + 550);
    const port = (await proc.api.get('/execution/analysis').expect(200)).body;
    expect(port.map((x: any) => x.name).sort()).toEqual(['Tower A', 'Tower B']);
    expect(port.find((x: any) => x.name === 'Tower A')).toMatchObject({ boqAmount: 37800, actual: 19350, version: 2 });
  });

  it('store POs with GRN and closing short, returns at the site average cost, level-2-only store purchasing', async () => {
    const { adminToken } = await h.createEnterprise('BuildCo2', ['execution'], 'admin@build2.test');
    const admin = h.api(adminToken);
    const proc = await person(adminToken, 'Proc One', 'p1@build2.test', ['execution.procure', 'execution.approve_procurement', 'execution.view_costs']);
    const proc2 = await person(adminToken, 'Proc Two', 'p2@build2.test', ['execution.approve_procurement']);
    const store = await person(adminToken, 'Store', 'st@build2.test', ['execution.store']);
    const sand = (await admin.post('/execution/items', { name: 'Sand', unit: 'ton' }).expect(201)).body;
    const v = (await admin.post('/execution/vendors', { name: 'Sand Co' }).expect(201)).body;

    const po = (await proc.api.post('/execution/pos', { vendorId: id(v), lines: [{ itemId: id(sand), qty: 20, rate: 900, gstPercent: 5 }], expectedDate: '2026-11-15' }).expect(201)).body;
    expect(po).toMatchObject({ status: 'pending_approval', subtotal: 18000, gstAmount: 900, totalAmount: 18900 });
    await store.api.post(`/execution/pos/${id(po)}/receive`, { lines: [{ lineId: id(po.lines[0]), qty: 5 }] }).expect(400); // not approved
    await proc.api.post(`/execution/pos/${id(po)}/decision`, { approve: true }).expect(403); // raised it
    await proc2.api.post(`/execution/pos/${id(po)}/decision`, { approve: true }).expect(201);
    await store.api.post(`/execution/pos/${id(po)}/receive`, { lines: [{ lineId: id(po.lines[0]), qty: 21 }] }).expect(400);
    await store.api.post(`/execution/pos/${id(po)}/receive`, { lines: [{ lineId: id(po.lines[0]), qty: 12 }], challanNo: 'SC-1' }).expect(201);
    let p = (await proc.api.get(`/execution/pos/${id(po)}`).expect(200)).body;
    expect(p).toMatchObject({ status: 'partially_received' });
    expect(p.lines[0]).toMatchObject({ receivedQty: 12, due: 8 });
    await proc.api.post(`/execution/pos/${id(po)}/lines/${id(po.lines[0])}/close`, { reason: 'vendor out of stock' }).expect(201);
    p = (await proc.api.get(`/execution/pos/${id(po)}`).expect(200)).body;
    expect(p).toMatchObject({ status: 'closed' });
    expect(p.lines[0]).toMatchObject({ closedQty: 8, due: 0 });
    expect((await admin.get('/execution/items').expect(200)).body[0]).toMatchObject({ storeQty: 12, storeValue: 10800, avgCost: 900 });
    expect((await proc.api.get(`/execution/items/${id(sand)}/price-history`).expect(200)).body[0]).toMatchObject({ rate: 900, vendorName: 'Sand Co' });

    // a site gets 8 tons, returns 5 to the store: credited at the site's average, store values it at that cost
    const { adminId } = { adminId: (await admin.get('/me/bootstrap').expect(200)).body.user.id };
    const pm = await person(adminToken, 'PM', 'pm@build2.test', ['execution.approve_pm']);
    const site = id((await admin.post('/projects', { name: 'Villa' }).expect(201)).body);
    await admin.put(`/execution/sites/${site}/assignment`, { supervisorId: adminId, managerId: pm.id }).expect(200);
    await admin.put(`/execution/sites/${site}/boq`, { lines: [{ kind: 'material', itemId: id(sand), qty: 10, rate: 950 }] }).expect(200);
    await admin.post(`/execution/sites/${site}/boq/submit`).expect(201);
    await proc2.api.post(`/execution/sites/${site}/boq/decision`, { approve: true }).expect(403); // needs the BOQ approval permission
    const boqApprover = await person(adminToken, 'BOQ', 'boq@build2.test', ['execution.boq_approve']);
    await boqApprover.api.post(`/execution/sites/${site}/boq/decision`, { approve: true }).expect(201);
    const r = (await admin.post('/execution/requests', { projectId: site, lines: [{ itemId: id(sand), qty: 8 }] }).expect(201)).body;
    await pm.api.post(`/execution/requests/${id(r)}/pm-decision`, { decisions: [{ lineId: id(r.lines[0]), approve: true }] }).expect(201);
    await pm.api.post(`/execution/requests/${id(r)}/lines/${id(r.lines[0])}/allocate`, { fromStore: 8 }).expect(403); // level 2 is not theirs
    await proc2.api.post(`/execution/requests/${id(r)}/lines/${id(r.lines[0])}/allocate`, { fromStore: 8 }).expect(201);
    await store.api.post(`/execution/dispatches/${id((await store.api.get('/execution/dispatches').expect(200)).body[0])}/dispatch`).expect(201);
    await admin.post(`/execution/requests/${id(r)}/lines/${id(r.lines[0])}/receive`, { fromStore: 8 }).expect(201);
    const ret = (await admin.post('/execution/returns', { projectId: site, itemId: id(sand), qty: 5, reason: 'surplus' }).expect(201)).body;
    await admin.post(`/execution/returns/${id(ret)}/approve`, { toVendor: false }).expect(201);
    await store.api.post(`/execution/returns/${id(ret)}/receive`).expect(201);
    const cost = (await proc.api.get(`/execution/sites/${site}/cost`).expect(200)).body;
    expect(cost.actual.bySource).toMatchObject({ store_issue: 7200, return_to_store: -4500 });
    expect(cost.actual.total).toBe(2700);
    expect((await admin.get('/execution/items').expect(200)).body[0]).toMatchObject({ storeQty: 9, storeValue: 8100 });
  });

  it('re-allocates what a providing site refuses or a vendor never delivers, reminds waiting approvers, bills the real cost', async () => {
    const { adminToken, adminId } = await h.createEnterprise('BuildCo3', ['execution', 'billing'], 'admin@build3.test');
    const admin = h.api(adminToken);
    const pmA = await person(adminToken, 'PM A', 'pma@build3.test', ['execution.approve_pm']);
    const pmB = await person(adminToken, 'PM B', 'pmb@build3.test', ['execution.approve_pm']);
    const proc = await person(adminToken, 'Proc', 'proc@build3.test', ['execution.approve_procurement', 'execution.procure', 'execution.view_costs']);
    const boqOk = await person(adminToken, 'BOQ', 'boq@build3.test', ['execution.boq_approve']);
    const steel = (await admin.post('/execution/items', { name: 'Steel', unit: 'kg', storeQty: 500, openingRate: 60 }).expect(201)).body;
    const v = (await admin.post('/execution/vendors', { name: 'Steel Mart' }).expect(201)).body;
    const A = id((await admin.post('/projects', { name: 'Site A', customer: { name: 'Client' } }).expect(201)).body);
    const B = id((await admin.post('/projects', { name: 'Site B' }).expect(201)).body);
    for (const [p, pm] of [[A, pmA], [B, pmB]] as const) {
      await admin.put(`/execution/sites/${p}/assignment`, { supervisorId: adminId, managerId: pm.id }).expect(200);
      await admin.put(`/execution/sites/${p}/boq`, { lines: [{ kind: 'material', itemId: id(steel), qty: 1000, rate: 62 }] }).expect(200);
      await admin.post(`/execution/sites/${p}/boq/submit`).expect(201);
      await boqOk.api.post(`/execution/sites/${p}/boq/decision`, { approve: true }).expect(201);
    }
    const flow = async (p: string, pm: any, qty: number) => {
      const r = (await admin.post('/execution/requests', { projectId: p, lines: [{ itemId: id(steel), qty }] }).expect(201)).body;
      await pm.api.post(`/execution/requests/${id(r)}/pm-decision`, { decisions: [{ lineId: id(r.lines[0]), approve: true }] }).expect(201);
      return { rid: id(r), lid: id(r.lines[0]) };
    };
    // B holds 100 kg
    const b = await flow(B, pmB, 100);
    await proc.api.post(`/execution/requests/${b.rid}/lines/${b.lid}/allocate`, { fromStore: 100 }).expect(201);
    const store = await person(adminToken, 'Store', 'st@build3.test', ['execution.store']);
    await store.api.post(`/execution/dispatches/${id((await store.api.get('/execution/dispatches').expect(200)).body[0])}/dispatch`).expect(201);
    await admin.post(`/execution/requests/${b.rid}/lines/${b.lid}/receive`, { fromStore: 100 }).expect(201);

    // A asks for 80: 50 from B (refused) + 30 on a PO (half delivered, rest closed)
    const a = await flow(A, pmA, 80);
    await proc.api.post(`/execution/requests/${a.rid}/lines/${a.lid}/allocate`, { siteToSite: [{ siteId: B, qty: 50 }], purchase: 30, vendorId: id(v), rate: 65 }).expect(201);
    await proc.api.post(`/execution/requests/${a.rid}/lines/${a.lid}/allocate`, { fromStore: 1 }).expect(400); // nothing left to allocate
    const t = (await pmB.api.get('/execution/transfers/awaiting').expect(200)).body[0];
    await pmB.api.post(`/execution/transfers/${id(t)}/decision`, { approve: false, note: 'we need it' }).expect(201);
    let d = (await proc.api.get(`/execution/requests/${a.rid}`).expect(200)).body;
    expect(d.lines[0]).toMatchObject({ status: 'approved', unallocated: 50 });
    await proc.api.post(`/execution/requests/${a.rid}/lines/${a.lid}/allocate`, { fromStore: 50 }).expect(201); // re-sourced
    const sitePo = (await proc.api.get('/execution/pos?deliverTo=site').expect(200)).body.items[0];
    await admin.post(`/execution/requests/${a.rid}/lines/${a.lid}/receive`, { purchase: 15 }).expect(201);
    await proc.api.post(`/execution/pos/${id(sitePo)}/lines/${id(sitePo.lines[0])}/close`, { reason: 'vendor stopped' }).expect(201);
    d = (await proc.api.get(`/execution/requests/${a.rid}`).expect(200)).body;
    expect(d.lines[0]).toMatchObject({ status: 'approved', unallocated: 15 }); // the undelivered 15 can be sourced again
    await proc.api.post(`/execution/requests/${a.rid}/lines/${a.lid}/short-close`, { reason: 'enough for now' }).expect(201);
    await store.api.post(`/execution/dispatches/${id((await store.api.get('/execution/dispatches').expect(200)).body[0])}/dispatch`).expect(201);
    await admin.post(`/execution/requests/${a.rid}/lines/${a.lid}/receive`, { fromStore: 50 }).expect(201);
    d = (await proc.api.get(`/execution/requests/${a.rid}`).expect(200)).body;
    expect(d.lines[0]).toMatchObject({ status: 'received', shortClosedQty: 15 });
    const usage = (await proc.api.get(`/execution/sites/${A}/boq`).expect(200)).body.lines[0];
    expect(usage).toMatchObject({ held: 65, pending: 0 }); // closed / short-closed quantity no longer counts against the BOQ

    // reminders: a line waiting longer than the setting reminds its approver once a day
    const late = await flow(A, pmA, 5);
    const conn = h.app.get(require('@nestjs/mongoose').getConnectionToken());
    await conn.db.collection('exec_requests').updateOne({ _id: new (require('mongoose').Types.ObjectId)(late.rid) }, { $set: { 'lines.0.pmApprovedAt': new Date(Date.now() - 5 * 86400_000) } });
    await admin.put('/execution/settings', { reminderDays: 2 }).expect(200);
    const insights = h.app.get(require('../src/execution/insights.service').ExecInsightsService);
    expect((await insights.remind()).sent).toBeGreaterThanOrEqual(1);
    expect((await insights.remind()).sent).toBe(0); // not again the same day

    // billing an execution project: priced from the real cost (65 kg received at 15 x 65 + 50 x 60), which can be changed
    const real = 15 * 65 + 50 * 60;
    const billable = (await admin.get(`/billing/billable/${A}?kind=execution`).expect(200)).body;
    expect(billable.execution).toMatchObject({ realCost: real, billedCost: 0 });
    const inv = (await admin.post('/billing/invoices', { projectId: A, kind: 'execution', taxRatePercent: 18, wastagePercent: 0, overheadPercent: 10, profitPercent: 20, lines: [{ description: 'Steel work to date', qty: 1, unitPrice: 0, fromCost: true, projectCost: true }] }).expect(201)).body;
    expect(inv.lines[0]).toMatchObject({ projectCost: true, realCost: real, costBase: real, unitPrice: Math.round(real * 1.1 * 1.2 * 100) / 100 });
    const inv2 = (await admin.post('/billing/invoices', { projectId: A, kind: 'execution', taxRatePercent: 18, profitPercent: 10, lines: [{ description: 'Adjusted', qty: 1, unitPrice: 0, fromCost: true, projectCost: true, costOverride: 4000 }] }).expect(201)).body;
    expect(inv2.lines[0]).toMatchObject({ realCost: real, costOverride: 4000, costBase: 4000, unitPrice: 4400 });
    expect((await admin.get(`/billing/billable/${A}?kind=execution`).expect(200)).body.execution.billedCost).toBe(real + 4000);
  });

  it('is unreachable when the module is off', async () => {
    const { adminToken } = await h.createEnterprise('NoExec', ['projects'], 'admin@noexec.test');
    await h.api(adminToken).get('/execution/items').expect(403);
  });

  it('an execution item is registered only once (import and by hand)', async () => {
    const { adminToken } = await h.createEnterprise('Once Build', ['execution'], 'admin@oncebuild.test');
    const a = h.api(adminToken);
    // a sheet that repeats an item is refused as a whole - nothing is created
    const dup = (await a.post('/execution/items/import', { rows: [{ name: 'Cement 50kg', unit: 'bag', qty: 100, rate: 400 }, { name: 'cement  50KG ', unit: 'bag', qty: 50, rate: 400 }] }).expect(400)).body;
    expect(JSON.stringify(dup)).toMatch(/Nothing was imported: 1 row has problems/);
    expect((await a.get('/execution/items').expect(200)).body).toHaveLength(0);
    expect((await a.post('/execution/items/import', { rows: [{ name: 'Cement 50kg', unit: 'bag', qty: 100, rate: 400 }] }).expect(201)).body).toMatchObject({ created: 1 });
    await a.post('/execution/items/import', { rows: [{ name: 'Cement 50kg', unit: 'bag', qty: 100, rate: 400 }] }).expect(400); // already registered
    const items = (await a.get('/execution/items').expect(200)).body;
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ name: 'Cement 50kg', storeQty: 100 });
    await a.post('/execution/items', { name: 'CEMENT 50kg', unit: 'bag' }).expect(409);
    const sand = (await a.post('/execution/items', { name: 'River sand', unit: 'cft' }).expect(201)).body;
    await a.patch(`/execution/items/${sand._id ?? sand.id}`, { name: 'cement 50kg' }).expect(409);
  });
});
