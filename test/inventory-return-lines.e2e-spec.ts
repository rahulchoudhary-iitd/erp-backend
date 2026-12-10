import { getConnectionToken } from '@nestjs/mongoose';
import { Connection, Types } from 'mongoose';
import { InventoryModule } from '../src/inventory/inventory.module';
import { Harness, startHarness } from './helpers/harness';

const id = (x: any) => x._id ?? x.id;

describe('factory returns with several items (e2e)', () => {
  let h: Harness;
  beforeAll(async () => {
    h = await startHarness();
  });
  afterAll(async () => h.close());

  it('returns several items on one return, approved, sent and received together', async () => {
    const { adminToken, adminId } = await h.createEnterprise('Multi Return Co', ['inventory', 'procurement', 'costing'], 'admin@multiret.test');
    const a = h.api(adminToken);
    const g = (await a.post('/inventory/groups', { name: 'G' }).expect(201)).body;
    const c = (await a.post('/inventory/categories', { groupId: g.id, name: 'C' }).expect(201)).body;
    const ply = (await a.post('/inventory/items', { categoryId: c.id, name: 'Plywood', unit: 'sheet', openingQty: 10, openingUnitCost: 1000 }).expect(201)).body;
    const hinge = (await a.post('/inventory/items', { categoryId: c.id, name: 'Hinge', unit: 'pcs', openingQty: 20, openingUnitCost: 50 }).expect(201)).body;
    const drill = (await a.post('/inventory/items', { categoryId: c.id, name: 'Drill', unit: 'pcs', isTool: true, openingQty: 3, openingUnitCost: 5000 }).expect(201)).body;
    const project = (await a.post('/projects', { name: 'Lobby', customer: { name: 'Acme' } }).expect(201)).body;
    const dlId = id((await a.post(`/projects/${id(project)}/deliverables`, { name: 'Reception desk', kind: 'furniture' }).expect(201)).body);
    await a.patch(`/deliverables/${dlId}`, { ownerId: adminId }).expect(200);

    // issue 5 ply, 10 hinges and 2 drills to the deliverable
    const mr = (await a.post('/inventory/requests', { deliverableId: dlId, lines: [{ itemId: ply.id, qty: 5 }, { itemId: hinge.id, qty: 10 }, { itemId: drill.id, qty: 2 }] }).expect(201)).body;
    await a.post(`/inventory/requests/${id(mr)}/approve`, { lines: mr.lines.map((l: any) => ({ lineId: id(l), approvedQty: l.requestedQty })) }).expect(201);
    for (const l of mr.lines) await a.post(`/inventory/requests/${id(mr)}/lines/${id(l)}/provide`, { qty: l.requestedQty }).expect(201);
    for (const m of (await a.get('/inventory/movements/pending').expect(200)).body) await a.post(`/inventory/movements/${m.id}/receive`).expect(201);
    const cost = async () => (await a.get(`/deliverables/${dlId}`).expect(200)).body.materialCost;
    expect(await cost()).toBe(5 * 1000 + 10 * 50);

    // every line is checked
    await a.post('/inventory/returns', { deliverableId: dlId, lines: [] }).expect(400);
    await a.post('/inventory/returns', { deliverableId: dlId, lines: [{ itemId: ply.id, qty: 1 }, { itemId: ply.id, qty: 1 }] }).expect(400); // twice
    await a.post('/inventory/returns', { deliverableId: dlId, lines: [{ itemId: ply.id, qty: 1 }, { itemId: hinge.id, qty: 11 }] }).expect(400); // holds 10
    await a.post('/inventory/returns', { deliverableId: dlId, lines: [{ itemId: ply.id, qty: 1, condition: 'good' }] }).expect(400); // not a tool
    await a.post('/inventory/returns', { deliverableId: dlId, lines: [{ itemId: drill.id, qty: 1, condition: 'lost' }] }).expect(400); // needs a reason

    const ret = (await a.post('/inventory/returns', { deliverableId: dlId, reason: 'left over', lines: [{ itemId: ply.id, qty: 2 }, { itemId: hinge.id, qty: 4 }, { itemId: drill.id, qty: 1, condition: 'good' }] }).expect(201)).body;
    expect(ret.lines.map((l: any) => [l.itemName, l.qty, l.isTool])).toEqual([['Plywood', 2, false], ['Hinge', 4, false], ['Drill', 1, true]]);
    // what is already on its way back counts against what can still be returned
    await a.post('/inventory/returns', { deliverableId: dlId, lines: [{ itemId: ply.id, qty: 4 }] }).expect(400);
    expect((await a.get('/inventory/tools').expect(200)).body.items[0]).toMatchObject({ returningQty: 1, outQty: 2 });

    let row = (await a.get('/inventory/returns').expect(200)).body.items[0];
    expect(row).toMatchObject({ summary: 'Plywood, Hinge and Drill', hasTools: true, can: { approve: true } });
    await a.post(`/inventory/returns/${id(ret)}/approve`).expect(201);
    await a.post(`/inventory/returns/${id(ret)}/dispatch`).expect(201);
    await a.post(`/inventory/returns/${id(ret)}/receive`).expect(201);

    // both materials credited back to the deliverable at its own cost; the tool back on the shelf at no cost to it
    expect(await cost()).toBe(3 * 1000 + 6 * 50);
    row = (await a.get('/inventory/returns').expect(200)).body.items[0];
    expect(row).toMatchObject({ status: 'received', value: 2 * 1000 + 4 * 50 + 5000 });
    expect(row.lines.map((l: any) => l.value)).toEqual([2000, 200, 5000]);
    expect(row.history.map((x: any) => x.action)).toEqual(['created', 'approved', 'dispatched', 'received']);
    const stock = (await a.get('/inventory/stock').expect(200)).body.items;
    expect(stock.find((i: any) => i.name === 'Plywood').qty).toBe(7);
    expect(stock.find((i: any) => i.name === 'Hinge').qty).toBe(14);
    expect((await a.get('/inventory/tools').expect(200)).body.items[0]).toMatchObject({ returningQty: 0, outQty: 1 });

    // a lost tool next to material: written off when approved, the rest still comes back
    const mixed = (await a.post('/inventory/returns', { deliverableId: dlId, reason: 'drill stolen', lines: [{ itemId: drill.id, qty: 1, condition: 'lost' }, { itemId: ply.id, qty: 1 }] }).expect(201)).body;
    const approved = (await a.post(`/inventory/returns/${id(mixed)}/approve`).expect(201)).body;
    expect(approved.status).toBe('approved');
    expect(approved.lines.map((l: any) => l.writtenOff)).toEqual([true, false]);
    await a.post(`/inventory/returns/${id(mixed)}/cancel`).expect(400); // the write-off has happened
    expect((await a.get('/inventory/tools?status=all').expect(200)).body.items[0]).toMatchObject({ lostQty: 1, outQty: 0 });
    await a.post(`/inventory/returns/${id(mixed)}/dispatch`).expect(201);
    await a.post(`/inventory/returns/${id(mixed)}/receive`).expect(201);
    expect(await cost()).toBe(2 * 1000 + 6 * 50);
    expect((await a.get('/inventory/stock?kind=tools').expect(200)).body.items[0]).toMatchObject({ qty: 2, toolsOut: 0, toolsLost: 1 });
  });
  it('turns returns made before lines into returns of one line', async () => {
    const { adminToken, enterpriseId } = await h.createEnterprise('Old Return Co', ['inventory'], 'admin@oldret.test');
    const a = h.api(adminToken);
    const db = h.app.get<Connection>(getConnectionToken()).db!;
    const E = new Types.ObjectId(enterpriseId), D = new Types.ObjectId(), I = new Types.ObjectId(), T = new Types.ObjectId();
    const base = { enterpriseId: E, deliverableId: D, deliverableName: 'Old desk', requestedBy: new Types.ObjectId(), history: [], createdAt: new Date(), updatedAt: new Date() };
    await db.collection('stock_returns').insertMany([
      { ...base, number: 1, itemId: I, itemName: 'Ply', unit: 'sheet', qty: 3, status: 'received', isTool: false, unitCost: 100 },
      { ...base, number: 2, itemId: T, itemName: 'Saw', unit: 'pcs', qty: 1, status: 'lost', isTool: true, condition: 'lost', unitCost: 900 },
    ]);
    await db.collection('_migrations').deleteOne({ key: 'return-lines-v1' });
    await (h.app.get(InventoryModule) as any).returnLinesV1();
    const docs = await db.collection('stock_returns').find({ enterpriseId: E }).sort({ number: 1 }).toArray();
    expect(docs.map((d) => [d.lines.length, d.itemId, d.qty])).toEqual([[1, undefined, undefined], [1, undefined, undefined]]);
    expect(docs[0].lines[0]).toMatchObject({ itemName: 'Ply', qty: 3, isTool: false, writtenOff: false, unitCost: 100 });
    expect(docs[1].lines[0]).toMatchObject({ itemName: 'Saw', qty: 1, isTool: true, condition: 'lost', writtenOff: true, unitCost: 900 });
    const listed = (await a.get('/inventory/returns').expect(200)).body.items;
    expect(listed.map((r: any) => [r.number, r.summary, r.value]).sort()).toEqual([[1, '3 sheet of Ply', 300], [2, '1 pcs of Saw', 900]]);
  });
});
