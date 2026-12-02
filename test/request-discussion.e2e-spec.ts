import { Harness, startHarness } from './helpers/harness';

const id = (x: any) => x.id ?? x._id;

describe('site requests: comments with replies, store visibility, asking a store (e2e)', () => {
  let h: Harness;
  beforeAll(async () => { h = await startHarness(); });
  afterAll(async () => h.close());

  async function person(adminToken: string, name: string, email: string, permissions: string[]) {
    const a = h.api(adminToken);
    const role = (await a.post('/roles', { name: `${name} role`, permissions }).expect(201)).body;
    const u = (await a.post('/users', { name, email, roleId: id(role) }).expect(201)).body;
    const token = new URL(u.setPasswordUrl).searchParams.get('token');
    await h.http().post('/api/v1/auth/set-password').send({ token, password: 'password1234' }).expect(200);
    return { id: id(u.user), api: h.api(await h.login(email, 'password1234')) };
  }

  it('discussion threads, every store manager sees every request, and procurement asks a store which only its manager answers', async () => {
    const { adminToken } = await h.createEnterprise('TalkCo', ['execution'], 'admin@talk.test');
    const admin = h.api(adminToken);
    const sup = await person(adminToken, 'Sam Supervisor', 'sup@talk.test', ['execution.site_supervisor']);
    const pm = await person(adminToken, 'Asha PM', 'pm@talk.test', ['execution.project_manager']);
    const proc = await person(adminToken, 'Priya Procurement', 'proc@talk.test', ['execution.procurement_manager']);
    const proc2 = await person(adminToken, 'Other Procurement', 'proc2@talk.test', ['execution.procurement_manager']);
    const storeA = await person(adminToken, 'Anil Store', 'storea@talk.test', ['execution.store_manager']);
    const storeB = await person(adminToken, 'Bina Store', 'storeb@talk.test', ['execution.store_manager']);
    const nobody = await person(adminToken, 'No Store', 'none@talk.test', ['execution.store_manager']); // runs no store
    const outsider = await person(adminToken, 'Out Sider', 'out@talk.test', ['execution.project_manager']); // a different site

    const cement = (await admin.post('/execution/items', { name: 'Cement', unit: 'bag', storeQty: 100, openingRate: 400 }).expect(201)).body;
    const sA = (await admin.post('/execution/stores', { name: 'Store A', managerId: storeA.id }).expect(201)).body;
    const sB = (await admin.post('/execution/stores', { name: 'Store B', managerId: storeB.id }).expect(201)).body;
    const sC = (await admin.post('/execution/stores', { name: 'Store C' }).expect(201)).body; // no manager
    const P1 = id((await admin.post('/projects', { name: 'Tower A' }).expect(201)).body);
    await admin.put(`/execution/sites/${P1}/assignment`, { supervisorId: sup.id, managerId: pm.id, procurementManagerId: proc.id }).expect(200);
    await admin.put('/execution/settings', { allowRequestsWithoutBoq: true }).expect(200);
    const req = (await sup.api.post('/execution/requests', { projectId: P1, lines: [{ itemId: id(cement), qty: 20 }] }).expect(201)).body;
    const rid = id(req), lid = id(req.lines[0]);

    // ---- visibility: a store manager sees every request; a manager of nothing, or of another site, does not
    expect((await storeA.api.get('/execution/requests').expect(200)).body.items.map(id)).toContain(rid);
    await storeB.api.get(`/execution/requests/${rid}`).expect(200);
    await outsider.api.get(`/execution/requests/${rid}`).expect(403);
    await nobody.api.get(`/execution/requests/${rid}`).expect(403);

    // ---- comments and replies
    const c1 = (await sup.api.post(`/execution/requests/${rid}/comments`, { body: 'Needed by Friday' }).expect(201)).body;
    const r1 = (await pm.api.post(`/execution/requests/${rid}/comments`, { body: 'Noted', parentId: c1.id }).expect(201)).body;
    expect(r1).toMatchObject({ parentId: c1.id, replyToName: 'Sam Supervisor' });
    const r2 = (await storeA.api.post(`/execution/requests/${rid}/comments`, { body: 'We can do Thursday', parentId: r1.id }).expect(201)).body;
    expect(r2).toMatchObject({ parentId: c1.id, replyToName: 'Asha PM' }); // a reply to a reply stays in the same thread
    await sup.api.post(`/execution/requests/${rid}/comments`, { body: '   ' }).expect(400);
    await sup.api.post(`/execution/requests/${rid}/comments`, { body: 'x', parentId: '5f1d7f3b8b3b3b3b3b3b3b3b' }).expect(404);
    await outsider.api.post(`/execution/requests/${rid}/comments`, { body: 'hi' }).expect(403);
    expect((await storeB.api.get(`/execution/requests/${rid}/comments`).expect(200)).body.map((c: any) => c.body)).toEqual(['Needed by Friday', 'Noted', 'We can do Thursday']);

    // ---- asking a store: only once procurement is deciding, only by this site's procurement manager
    await proc.api.post(`/execution/requests/${rid}/lines/${lid}/ask-store`, { storeId: id(sA) }).expect(400); // not through the project manager yet
    await pm.api.post(`/execution/requests/${rid}/pm-decision`, { decisions: [{ lineId: lid, approve: true }] }).expect(201);
    await proc2.api.post(`/execution/requests/${rid}/lines/${lid}/ask-store`, { storeId: id(sA) }).expect(403); // not this site's procurement manager
    await storeA.api.post(`/execution/requests/${rid}/lines/${lid}/ask-store`, { storeId: id(sA) }).expect(403); // store people cannot ask
    await proc.api.post(`/execution/requests/${rid}/lines/${lid}/ask-store`, { storeId: id(sC) }).expect(400); // that store has no manager
    await proc.api.post(`/execution/requests/${rid}/lines/${lid}/ask-store`, { storeId: id(sA), note: 'Need it Thursday' }).expect(201);
    await proc.api.post(`/execution/requests/${rid}/lines/${lid}/ask-store`, { storeId: id(sA) }).expect(409); // still waiting
    await proc.api.post(`/execution/requests/${rid}/lines/${lid}/ask-store`, { storeId: id(sB) }).expect(201);

    // ---- who sees and who answers
    const asked = (await proc.api.get(`/execution/requests/${rid}/store-queries`).expect(200)).body;
    expect(asked.canAsk).toBe(true);
    expect(asked.stores.map((x: any) => x.name)).toEqual(expect.arrayContaining(['Store A', 'Store B', 'Store C']));
    expect(asked.stores.find((x: any) => x.name === 'Store A').managerName).toBe('Anil Store');
    expect(asked.items).toHaveLength(2);
    expect(asked.items.every((q: any) => q.canAnswer === false)).toBe(true);
    const forA = (await storeA.api.get(`/execution/requests/${rid}/store-queries`).expect(200)).body;
    expect(forA.canAsk).toBe(false);
    expect(forA.stores).toEqual([]);
    const qA = forA.items.find((q: any) => q.storeName === 'Store A');
    const qB = forA.items.find((q: any) => q.storeName === 'Store B');
    expect(qA).toMatchObject({ canAnswer: true, status: 'open', qtyNeeded: 20 });
    expect(qB.canAnswer).toBe(false); // someone else's store
    await storeA.api.post(`/execution/requests/${rid}/store-queries/${qB.id}/answer`, { answer: 'available' }).expect(403);
    await proc.api.post(`/execution/requests/${rid}/store-queries/${qA.id}/answer`, { answer: 'available' }).expect(403); // procurement cannot answer for a store
    await storeA.api.post(`/execution/requests/${rid}/store-queries/${qA.id}/answer`, { answer: 'partial' }).expect(400); // how much?
    await storeA.api.post(`/execution/requests/${rid}/store-queries/${qA.id}/answer`, { answer: 'partial', qty: 20 }).expect(400); // that is everything
    await storeA.api.post(`/execution/requests/${rid}/store-queries/${qA.id}/answer`, { answer: 'partial', qty: 12, note: 'rest next week' }).expect(201);
    await storeA.api.post(`/execution/requests/${rid}/store-queries/${qA.id}/answer`, { answer: 'available' }).expect(409); // already answered
    await storeB.api.post(`/execution/requests/${rid}/store-queries/${qB.id}/answer`, { answer: 'unavailable' }).expect(201);

    const done = (await proc.api.get(`/execution/requests/${rid}/store-queries`).expect(200)).body.items;
    expect(done.find((q: any) => q.storeName === 'Store A')).toMatchObject({ status: 'answered', answer: 'partial', answerQty: 12, answerNote: 'rest next week', answeredByName: 'Anil Store' });
    expect(done.find((q: any) => q.storeName === 'Store B')).toMatchObject({ status: 'answered', answer: 'unavailable', answerQty: 0 });
    const hist = (await proc.api.get(`/execution/requests/${rid}`).expect(200)).body.history.map((x: any) => x.action);
    expect(hist).toEqual(expect.arrayContaining(['store_asked', 'store_answered']));
    // a fresh question to the same store is fine once it has answered
    await proc.api.post(`/execution/requests/${rid}/lines/${lid}/ask-store`, { storeId: id(sA) }).expect(201);
  });
});
