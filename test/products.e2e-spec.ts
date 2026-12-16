import { Harness, startHarness } from './helpers/harness';

describe('factory products: catalog, production for stock, approvals, sales (e2e)', () => {
  let h: Harness;
  beforeAll(async () => {
    h = await startHarness();
  });
  afterAll(async () => h.close());
  const id = (x: any) => x?._id ?? x?.id;

  it('makes products for stock with project costing rules, moves stock only on a second person\'s approval, and sells from stock', async () => {
    const { adminToken } = await h.createEnterprise('Tables Co', ['inventory', 'procurement', 'costing', 'labour', 'billing', 'products'], 'admin@tables.test');
    const a = h.api(adminToken);
    const mk = async (name: string, email: string, permissions: string[]) => {
      const role = (await a.post('/roles', { name: `${name} role`, permissions }).expect(201)).body;
      const u = (await a.post('/users', { name, email, roleId: id(role) }).expect(201)).body;
      await h.http().post('/api/v1/auth/set-password').send({ token: new URL(u.setPasswordUrl).searchParams.get('token'), password: 'password1234' }).expect(200);
      return { id: id(u.user), api: h.api(await h.login(email, 'password1234')) };
    };
    const ravi = await mk('Ravi', 'ravi@tables.test', ['inventory.request', 'inventory.production_incharge', 'labour.log']);
    const asha = await mk('Asha', 'asha@tables.test', ['product_stock.approve', 'products.view']);
    const sam = await mk('Sam', 'sam@tables.test', ['customers.manage', 'sales.view', 'sales.manage', 'sales.dispatch']);

    // material and a bill of materials for one table: 2 sheets of ply + 0.5 l of polish = 2100
    const g = (await a.post('/inventory/groups', { name: 'Raw' }).expect(201)).body;
    const c = (await a.post('/inventory/categories', { groupId: g.id, name: 'Wood' }).expect(201)).body;
    const ply = (await a.post('/inventory/items', { categoryId: c.id, name: 'Plywood', unit: 'sheet', openingQty: 100, openingUnitCost: 1000 }).expect(201)).body;
    const polish = (await a.post('/inventory/items', { categoryId: c.id, name: 'Polish', unit: 'l', openingQty: 50, openingUnitCost: 200 }).expect(201)).body;
    const bom = (await a.post('/inventory/boms', { name: 'Table', lines: [{ itemId: id(ply), qtyPerUnit: 2 }, { itemId: id(polish), qtyPerUnit: 0.5 }] }).expect(201)).body;

    // ---------------------------------------------------------------- the product, with variants
    await ravi.api.post('/products', { name: 'Dining table' }).expect(403); // only with products.manage
    const prod = (await a.post('/products', {
      name: 'Dining table', category: 'Tables', description: 'Solid top', specs: [{ label: 'Finish', value: 'Walnut' }], images: [{ key: 'x/1.jpg', name: '1.jpg' }],
      sellingPrice: 22000, taxPercent: 12, hsn: '9403', bomId: id(bom), labourEstimate: 500, minStock: 1,
      variants: [{ name: '6-seater', sku: 'DT-6', sellingPrice: 30000 }, { name: '4-seater', sku: 'DT-4' }],
    }).expect(201)).body;
    expect(prod.variants.map((v: any) => [v.name, v.price])).toEqual([['4-seater', 22000], ['6-seater', 30000]]);
    const six = prod.variants.find((v: any) => v.name === '6-seater');
    expect(six.estimate).toEqual(expect.objectContaining({ material: 2100, labour: 500, total: 2600 }));
    await a.post('/products', { name: 'Dining table' }).expect(409);
    await a.post(`/products/${prod.id}/variants`, { name: '8-seater', sku: 'DT-6' }).expect(409); // SKU taken
    // product stock never shows up as material
    expect((await a.get('/inventory/stock').expect(200)).body.items.map((i: any) => i.name).sort()).toEqual(['Plywood', 'Polish']);
    expect((await a.get('/inventory/stock?kind=products').expect(200)).body.items).toHaveLength(2);
    await a.post('/inventory/requests', { productionOrderId: undefined, deliverableId: undefined, lines: [{ itemId: six.itemId, qty: 1 }] }).expect(400);
    // whoever cannot see costs does not get them
    const seen = (await asha.api.get(`/products/${prod.id}`).expect(200)).body;
    expect(seen.canSeeCost).toBe(false);
    expect(seen.variants[0].estimate).toBeUndefined();

    // ---------------------------------------------------------------- production order, run by the floor in-charge
    await ravi.api.post('/production/orders', { variantId: six.id, qty: 5 }).expect(403);
    const order = (await a.post('/production/orders', { variantId: six.id, qty: 5, inchargeId: ravi.id, dueDate: '2026-12-31' }).expect(201)).body;
    expect(order.label).toBe('PRD-0001 · 5 × Dining table (6-seater)');
    expect((await ravi.api.get('/production/orders').expect(200)).body.items).toHaveLength(1);
    expect((await asha.api.get('/production/orders').expect(403)));

    // material: only the in-charge requests it, it is approved and issued as for a deliverable, and costed to the order
    await a.post('/inventory/requests/from-bom', { productionOrderId: order.id }).expect(403);
    const req = (await ravi.api.post('/inventory/requests/from-bom', { productionOrderId: order.id }).expect(201)).body;
    expect(req.productionLabel).toBe(order.label);
    expect(req.lines.map((l: any) => [l.itemName, l.requestedQty])).toEqual([['Plywood', 10], ['Polish', 2.5]]);
    await a.post(`/inventory/requests/${id(req)}/approve`, { lines: req.lines.map((l: any) => ({ lineId: id(l), approvedQty: l.requestedQty })) }).expect(201);
    for (const l of req.lines) await a.post(`/inventory/requests/${id(req)}/lines/${id(l)}/provide`, { qty: l.requestedQty }).expect(201);
    let o = (await a.get(`/production/orders/${order.id}`).expect(200)).body;
    expect(o).toMatchObject({ status: 'in_progress', materialCost: 10500 });
    // a sheet comes back: the order gets its cost back
    const ret = (await ravi.api.post('/inventory/returns', { productionOrderId: order.id, lines: [{ itemId: id(ply), qty: 1 }] }).expect(201)).body;
    await ravi.api.post('/inventory/returns', { productionOrderId: order.id, lines: [{ itemId: id(ply), qty: 20 }] }).expect(400); // holds only 9 more
    await a.post(`/inventory/returns/${id(ret)}/approve`, {}).expect(201);
    await ravi.api.post(`/inventory/returns/${id(ret)}/dispatch`).expect(201);
    await a.post(`/inventory/returns/${id(ret)}/receive`).expect(201);
    // labour: 10 hours at 100 an hour
    const w = (await a.post('/labour/workers', { name: 'Kamal', salaryType: 'hourly', rate: 100 }).expect(201)).body;
    await ravi.api.post('/labour/logs', { workerId: id(w), productionOrderId: order.id, startTime: '2026-12-01T03:00:00Z', endTime: '2026-12-01T13:00:00Z' }).expect(201);
    o = (await a.get(`/production/orders/${order.id}`).expect(200)).body;
    expect(o).toMatchObject({ materialCost: 9500, laborCost: 1000, totalCost: 10500 });
    expect(o.labour).toHaveLength(1);

    // ---------------------------------------------------------------- finished pieces go into stock after a second person approves
    const in1 = (await ravi.api.post(`/production/orders/${order.id}/stock-in`, { qty: 3 }).expect(201)).body;
    await ravi.api.post(`/product-stock/moves/${id(in1)}/approve`).expect(403); // no permission, and it is theirs
    await asha.api.post(`/product-stock/moves/${id(in1)}/approve`).expect(201);
    await ravi.api.post(`/production/orders/${order.id}/stock-in`, { qty: 3 }).expect(400); // only 2 left
    const in2 = (await ravi.api.post(`/production/orders/${order.id}/stock-in`, { qty: 2 }).expect(201)).body;
    await a.post(`/production/orders/${order.id}/complete`).expect(400); // a stock-in is waiting
    await asha.api.post(`/product-stock/moves/${id(in2)}/approve`).expect(201);
    o = (await a.get(`/production/orders/${order.id}`).expect(200)).body;
    expect(o).toMatchObject({ producedQty: 5, provisionalValue: 13000 }); // at the estimate, 2600 each

    // the person who raises a stock change can never approve it - not even the admin
    const adj = (await a.post('/product-stock/moves', { kind: 'adjust_in', storeId: o.storeId, lines: [{ variantId: six.id, qty: 1, price: 2600 }], reason: 'Found in count' }).expect(201)).body;
    await a.post(`/product-stock/moves/${id(adj)}/approve`).expect(403);
    await asha.api.post(`/product-stock/moves/${id(adj)}/reject`, { reason: 'Recount' }).expect(201);
    await a.post('/product-stock/moves', { kind: 'adjust_out', storeId: o.storeId, lines: [{ variantId: six.id, qty: 9 }], reason: 'Damaged' }).expect(400); // only 5

    // ---------------------------------------------------------------- selling from stock
    const cust = (await sam.api.post('/sales/customers', { name: 'Acme Homes', gstin: '29ABCDE1234F1Z5', billingAddress: 'Bengaluru' }).expect(201)).body;
    const so = (await sam.api.post('/sales/orders', { customerId: id(cust), lines: [{ variantId: six.id, qty: 2 }] }).expect(201)).body;
    expect(so).toMatchObject({ status: 'draft', subtotal: 60000, totalTax: 7200, totalAmount: 67200 });
    await sam.api.post(`/sales/orders/${id(so)}/dispatch`, { storeId: o.storeId, lines: [{ lineId: id(so.lines[0]), qty: 2 }] }).expect(400); // not confirmed
    await sam.api.post(`/sales/orders/${id(so)}/confirm`).expect(201);
    await sam.api.post(`/sales/orders/${id(so)}/dispatch`, { storeId: o.storeId, lines: [{ lineId: id(so.lines[0]), qty: 3 }] }).expect(400); // only 2 ordered
    const disp = (await sam.api.post(`/sales/orders/${id(so)}/dispatch`, { storeId: o.storeId, lines: [{ lineId: id(so.lines[0]), qty: 2 }], vehicle: 'KA01AB1234', challanNo: 'DC-7' }).expect(201)).body;
    await sam.api.post(`/product-stock/moves/${id(disp)}/approve`).expect(403);
    await asha.api.post(`/product-stock/moves/${id(disp)}/approve`).expect(201);
    let sale = (await a.get(`/sales/orders/${id(so)}`).expect(200)).body;
    expect(sale).toMatchObject({ status: 'dispatched', margin: { dispatchedValue: 60000, dispatchedCost: 5200, profit: 54800 } });

    // ---------------------------------------------------------------- completing fixes the value from the real cost
    o = (await a.post(`/production/orders/${order.id}/complete`).expect(201)).body;
    // real 10500 for 5 = 2100 each; 2500 less than the estimate; 3 of 5 pieces still in the store take 1500 of it
    expect(o).toMatchObject({ status: 'completed', finalUnitCost: 2100, revaluedAmount: -1500, costDifference: -1000 });
    const st = (await a.get('/product-stock').expect(200)).body.items.find((v: any) => v.variantId === six.id);
    expect(st).toMatchObject({ qty: 3, value: 6300 });
    // nothing more can be booked to a completed order
    await ravi.api.post('/labour/logs', { workerId: id(w), productionOrderId: order.id, startTime: '2026-12-02T09:00:00Z', endTime: '2026-12-02T10:00:00Z' }).expect(400);
    await ravi.api.post('/inventory/requests', { productionOrderId: order.id, lines: [{ itemId: id(ply), qty: 1 }] }).expect(400);

    // ---------------------------------------------------------------- invoice from what was dispatched
    await sam.api.post(`/sales/orders/${id(so)}/invoice`).expect(403);
    const inv = (await a.post(`/sales/orders/${id(so)}/invoice`).expect(201)).body;
    expect(inv).toMatchObject({ kind: 'furniture', status: 'draft', totalAmount: 67200, salesOrderNumber: 'SO-0001', customerGstin: '29ABCDE1234F1Z5' });
    await a.post(`/sales/orders/${id(so)}/invoice`).expect(400); // nothing left to invoice
    await a.patch(`/billing/invoices/${id(inv)}`, { lines: [{ description: 'x', qty: 3, unitPrice: 30000, salesLineId: inv.lines[0].salesLineId }] }).expect(400); // only 2 went out
    await a.post(`/billing/invoices/${id(inv)}/issue`).expect(201);
    sale = (await a.get(`/sales/orders/${id(so)}`).expect(200)).body;
    expect(sale.invoices).toHaveLength(1);

    // ---------------------------------------------------------------- reports
    const margin = (await a.get('/product-reports/margin').expect(200)).body;
    expect(margin.rows).toEqual([['Dining table (6-seater)', 2, 60000, 5200, 54800, 91.33]]);
    expect((await a.get('/product-reports/pending-dispatch').expect(200)).body.rows).toEqual([]);
    expect((await a.get('/product-reports/wip').expect(200)).body.rows).toEqual([]);
    expect((await asha.api.get('/product-reports/wip').expect(403)));
    const prodRep = (await a.get('/product-reports/production').expect(200)).body;
    expect(prodRep.rows[0]).toEqual(expect.arrayContaining(['PRD-0001', 5, 'completed', 10500, 2100, 2600, -500]));
    const sum = (await a.get('/products/summary').expect(200)).body;
    expect(sum).toMatchObject({ products: 1, piecesInStock: 3, openOrders: 0, stockValue: 6300 });
    expect((await a.get('/product-reports/stock?format=xlsx').expect(200)).headers['content-type']).toContain('spreadsheet');
  });

  it('keeps every enterprise\'s products apart and is closed without the module', async () => {
    const one = await h.createEnterprise('One Co', ['inventory', 'products'], 'admin@one.test');
    const two = await h.createEnterprise('Two Co', ['inventory'], 'admin@two.test');
    const p = (await h.api(one.adminToken).post('/products', { name: 'Stool' }).expect(201)).body;
    await h.api(two.adminToken).get('/products').expect(403);
    const three = await h.createEnterprise('Three Co', ['inventory', 'products'], 'admin@three.test');
    await h.api(three.adminToken).get(`/products/${p.id}`).expect(404);
    expect((await h.api(three.adminToken).get('/products').expect(200)).body.items).toEqual([]);
  });

  it('cancels an order nothing was booked to, and refuses once cost is booked', async () => {
    const { adminToken } = await h.createEnterprise('Chairs Co', ['inventory', 'products'], 'admin@chairs.test');
    const a = h.api(adminToken);
    const p = (await a.post('/products', { name: 'Chair', sellingPrice: 1500 }).expect(201)).body;
    expect(p.variants).toEqual([expect.objectContaining({ name: 'Standard', isDefault: true })]);
    // adding a real variant replaces the unused stand-in
    await a.post(`/products/${p.id}/variants`, { name: 'Teak' }).expect(201);
    const after = (await a.get(`/products/${p.id}`).expect(200)).body;
    expect(after.variants.map((v: any) => v.name)).toEqual(['Teak']);
    const o = (await a.post('/production/orders', { variantId: after.variants[0].id, qty: 2 }).expect(201)).body;
    await a.post(`/production/orders/${o.id ?? o._id}/complete`).expect(400); // nothing made
    await a.post(`/production/orders/${o.id ?? o._id}/cancel`, { reason: 'Not needed' }).expect(201);
    expect((await a.get(`/production/orders/${o.id ?? o._id}`).expect(200)).body.status).toBe('cancelled');
  });
});
