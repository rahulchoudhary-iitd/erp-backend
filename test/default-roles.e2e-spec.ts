import { Harness, startHarness } from './helpers/harness';

describe('new enterprises start with only the Administrator role (e2e)', () => {
  let h: Harness;
  beforeAll(async () => {
    h = await startHarness();
  });
  afterAll(async () => h.close());

  it('no starter roles on creation or when a module is switched on, and no way to add them in bulk', async () => {
    const { enterpriseId, adminToken } = await h.createEnterprise('Fresh Co', ['inventory'], 'admin@fresh-co.test', { starterRoles: false });
    const a = h.api(adminToken);
    const names = async () => ((await a.get('/roles').expect(200)).body as any[]).map((r) => r.name);
    expect(await names()).toEqual(['Administrator']);

    await h.api(h.superToken).put(`/platform/enterprises/${enterpriseId}/modules`, { modules: ['inventory', 'procurement', 'execution', 'attendance'] }).expect(200);
    expect(await names()).toEqual(['Administrator']);
    await a.post('/roles/starter').expect(404);
  });
});
