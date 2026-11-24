import { Harness, startHarness } from './helpers/harness';

describe('deliverable progress (m of n) and weights in project progress (e2e)', () => {
  let h: Harness;
  beforeAll(async () => {
    h = await startHarness();
  });
  afterAll(async () => h.close());
  const id = (x: any) => x.id ?? x._id;

  it('weighted average of deliverable progress; done = 100%; cancelled left out; owners update progress, managers set weights', async () => {
    const { adminToken } = await h.createEnterprise('Progress Co', ['projects', 'studio'], 'admin@progress.test');
    const admin = h.api(adminToken);
    const role = (await admin.post('/roles', { name: 'Designer', description: 'd', permissions: ['projects.view_all', 'projects.comment', 'deliverables.update'] }).expect(201)).body;
    const c = await admin.post('/users', { name: 'Dee', email: 'dee@progress.test', roleId: id(role) }).expect(201);
    await h.http().post('/api/v1/auth/set-password').send({ token: new URL(c.body.setPasswordUrl).searchParams.get('token')!, password: 'password-12345' }).expect(200);
    const dee = h.api(await h.login('dee@progress.test', 'password-12345'));
    const deeId = c.body.id ?? c.body._id ?? c.body.user?.id;

    const pid = id((await admin.post('/projects', { name: 'Villa' }).expect(201)).body);
    const mk = async (name: string, extra: any = {}) => id((await admin.post(`/projects/${pid}/deliverables`, { name, ...extra }).expect(201)).body);
    const kitchen = await mk('Kitchen', { ownerId: deeId });
    const wardrobe = await mk('Wardrobe');
    const handle = await mk('Handle');
    const extra = await mk('Extra');
    const progress = async () => (await admin.get(`/projects/${pid}`).expect(200)).body.progress;
    const listed = async () => (await admin.get('/projects').expect(200)).body.find((p: any) => p.id === pid).progress;
    expect(await progress()).toBe(0);

    // the owner keeps "m of n" up; someone else without manage rights cannot
    let d = (await dee.put(`/deliverables/${kitchen}/progress`, { done: 16, total: 40, unit: 'panels' }).expect(200)).body;
    expect(d).toMatchObject({ progressDone: 16, progressTotal: 40, progressUnit: 'panels', progress: 40, weight: 1, share: 25 });
    await dee.put(`/deliverables/${wardrobe}/progress`, { done: 1, total: 2 }).expect(403);
    await dee.put(`/deliverables/${kitchen}/progress`, { done: 41, total: 40 }).expect(400);
    await dee.put(`/deliverables/${kitchen}/progress`, { done: 3, total: 0 }).expect(400);
    // equal weights: (40 + 0 + 0 + 0) / 4
    expect(await progress()).toBe(10);

    // done counts as 100% whatever m says; cancelled ("not required") drops out
    await admin.post(`/deliverables/${wardrobe}/status`, { status: 'in_progress' }).expect(201);
    await admin.post(`/deliverables/${wardrobe}/status`, { status: 'done' }).expect(201);
    await admin.post(`/deliverables/${extra}/status`, { status: 'not_required' }).expect(201);
    expect(await progress()).toBe(Math.round((40 + 100 + 0) / 3));

    // weights: only project managers; kitchen 5, wardrobe 3, handle 1 -> (5*40 + 3*100 + 0) / 9 = 56
    await dee.put(`/projects/${pid}/weights`, { weights: [{ deliverableId: kitchen, weight: 5 }] }).expect(403);
    await admin.put(`/projects/${pid}/weights`, { weights: [{ deliverableId: kitchen, weight: 0 }] }).expect(400);
    const after = (await admin.put(`/projects/${pid}/weights`, { weights: [{ deliverableId: kitchen, weight: 5 }, { deliverableId: wardrobe, weight: 3 }] }).expect(200)).body.deliverables;
    const by = (x: string) => after.find((y: any) => y.id === x);
    expect(by(kitchen)).toMatchObject({ weight: 5, share: 55.6, progress: 40 });
    expect(by(handle)).toMatchObject({ weight: 1, share: 11.1 });
    expect(by(extra)).toMatchObject({ share: 0, progress: null });
    expect(await progress()).toBe(56);
    expect(await listed()).toBe(56);

    // m reaching n suggests marking it done, and clearing goes back to progress by status
    d = (await dee.put(`/deliverables/${kitchen}/progress`, { done: 40 }).expect(200)).body;
    expect(d).toMatchObject({ progressDone: 40, progressTotal: 40, progress: 100, readyToMarkDone: true });
    d = (await dee.put(`/deliverables/${kitchen}/progress`, { done: null, total: null }).expect(200)).body;
    expect(d).toMatchObject({ progressDone: null, progressTotal: null, progress: 0 });
    expect(await progress()).toBe(Math.round((3 * 100) / 9));
    const log = (await admin.get(`/deliverables/${kitchen}/comments`).expect(200)).body;
    const bodies = (log.items ?? log).filter((x: any) => x.system).map((x: any) => x.body);
    expect(bodies).toEqual(expect.arrayContaining(['Progress: by status → 16 of 40 panels (40%)', "Weight in the project's progress: 1 → 5"]));
  });
});
