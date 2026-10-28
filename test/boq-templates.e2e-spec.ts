import { Harness, startHarness } from './helpers/harness';

const id = (x: any) => x.id ?? x._id;

describe('BOQ templates (e2e)', () => {
  let h: Harness;
  beforeAll(async () => {
    h = await startHarness();
  });
  afterAll(async () => h.close());

  it('saves a site BOQ as a template, serves it for a new BOQ, and guards names, items and permission', async () => {
    const { adminToken } = await h.createEnterprise('TplCo', ['execution'], 'admin@tpl.test');
    const admin = h.api(adminToken);
    const cement = (await admin.post('/execution/items', { name: 'Cement', unit: 'bag', storeQty: 10, openingRate: 400 }).expect(201)).body;
    const sand = (await admin.post('/execution/items', { name: 'Sand', unit: 'cft', storeQty: 10, openingRate: 40 }).expect(201)).body;
    const A = id((await admin.post('/projects', { name: 'Flat A' }).expect(201)).body);
    const B = id((await admin.post('/projects', { name: 'Flat B' }).expect(201)).body);

    await admin.post('/execution/boq-templates', { name: 'From nothing', projectId: A }).expect(400); // no BOQ yet
    await admin.put(`/execution/sites/${A}/boq`, { lines: [
      { kind: 'material', itemId: id(cement), qty: 100, rate: 410 },
      { kind: 'material', itemId: id(sand), qty: 50, rate: 45 },
      { kind: 'labour', description: 'Mason work', unit: 'day', qty: 20, rate: 800 },
    ] }).expect(200);

    const t = (await admin.post('/execution/boq-templates', { name: '2BHK interior', description: 'Standard', projectId: A }).expect(201)).body;
    await admin.post('/execution/boq-templates', { name: '2bhk INTERIOR', projectId: A }).expect(409);
    const list = (await admin.get('/execution/boq-templates').expect(200)).body;
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ name: '2BHK interior', lineCount: 3, totalAmount: 100 * 410 + 50 * 45 + 20 * 800 });

    // switching an item off leaves it out of what the template hands back, and says so
    await admin.patch(`/execution/items/${id(sand)}`, { active: false }).expect(200);
    const got = (await admin.get(`/execution/boq-templates/${id(t)}`).expect(200)).body;
    expect(got.lines.map((l: any) => l.description)).toEqual(['Cement', 'Mason work']);
    expect(got.skipped).toEqual(['Sand']);

    // the lines go straight into another site's draft
    await admin.put(`/execution/sites/${B}/boq`, { lines: got.lines.map((l: any) => ({ ...l, qty: l.qty * 2 })) }).expect(200);
    const b = (await admin.get(`/execution/sites/${B}/boq`).expect(200)).body;
    expect(b.lines.find((l: any) => l.description === 'Cement').qty).toBe(200);

    // a template can also be written directly
    await admin.post('/execution/boq-templates', { name: 'Labour only', lines: [{ kind: 'labour', description: 'Helper', unit: 'day', qty: 1, rate: 500 }] }).expect(201);

    // only people who prepare BOQs can use templates
    const role = (await admin.post('/roles', { name: 'Viewer', permissions: ['execution.view_all'] }).expect(201)).body;
    const u = (await admin.post('/users', { name: 'View Only', email: 'view@tpl.test', roleId: id(role) }).expect(201)).body;
    await h.http().post('/api/v1/auth/set-password').send({ token: new URL(u.setPasswordUrl).searchParams.get('token'), password: 'password1234' }).expect(200);
    const viewer = h.api(await h.login('view@tpl.test', 'password1234'));
    await viewer.get('/execution/boq-templates').expect(403);

    await admin.del(`/execution/boq-templates/${id(t)}`).expect(200);
    await admin.get(`/execution/boq-templates/${id(t)}`).expect(404);
  });
});
