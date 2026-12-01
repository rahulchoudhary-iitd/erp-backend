import { Harness, startHarness } from './helpers/harness';

describe('platform, auth and people (e2e)', () => {
  let h: Harness;
  beforeAll(async () => {
    h = await startHarness();
  });
  afterAll(async () => h.close());

  it('super admin corrects an administrator e-mail: old invite link dies, a new one is issued, logins follow the new address', async () => {
    const r = await h.api(h.superToken).post('/platform/enterprises', { name: 'Typo Ltd', modules: [], admin: { name: 'Tia', email: 'tia@typ.test' } }).expect(201);
    const eid = r.body.enterprise.id;
    const adminId = r.body.admin.id;
    const oldToken = new URL(r.body.setPasswordUrl).searchParams.get('token')!;

    const fixed = await h.api(h.superToken).patch(`/platform/enterprises/${eid}/admins/${adminId}`, { email: 'Tia@Typo.test' }).expect(200);
    expect(fixed.body.admin.email).toBe('tia@typo.test');
    expect(fixed.body.inviteUrl).toBeTruthy();
    await h.http().post('/api/v1/auth/set-password').send({ token: oldToken, password: 'password1234' }).expect(400);
    const newToken = new URL(fixed.body.inviteUrl).searchParams.get('token')!;
    await h.http().post('/api/v1/auth/set-password').send({ token: newToken, password: 'password1234' }).expect(200);
    const adminToken = await h.login('tia@typo.test', 'password1234');

    // once active, a change keeps the password and sends no invite
    const again = await h.api(h.superToken).patch(`/platform/enterprises/${eid}/admins/${adminId}`, { name: 'Tia K', email: 'tia.k@typo.test' }).expect(200);
    expect(again.body).toMatchObject({ admin: { name: 'Tia K', email: 'tia.k@typo.test', status: 'active' }, inviteUrl: null });
    await h.login('tia.k@typo.test', 'password1234');
    await h.http().post('/api/v1/auth/login').send({ email: 'tia@typo.test', password: 'password1234' }).expect(401);

    // e-mails stay unique, only admins can be edited here, and only by a super admin
    const other = await h.createEnterprise('Other Co', [], 'boss@other.test');
    await h.api(h.superToken).patch(`/platform/enterprises/${eid}/admins/${adminId}`, { email: 'boss@other.test' }).expect(409);
    await h.api(h.superToken).patch(`/platform/enterprises/${other.enterpriseId}/admins/${adminId}`, { email: 'x@typo.test' }).expect(404);
    const roles = (await h.api(adminToken).get('/roles').expect(200)).body as any[];
    expect(roles.map((x) => x.name)).toEqual(['Administrator']); // a new enterprise has only the Administrator role
    roles.push((await h.api(adminToken).post('/roles', { name: 'Employee', permissions: [] }).expect(201)).body);
    roles.forEach((x) => (x.id ??= x._id));
    const emp = await h.api(adminToken).post('/users', { name: 'Eli', email: 'eli@typo.test', roleId: roles.find((x) => x.name === 'Employee').id }).expect(201);
    await h.api(h.superToken).patch(`/platform/enterprises/${eid}/admins/${emp.body.user.id}`, { email: 'eli2@typo.test' }).expect(400);
    await h.api(adminToken).patch(`/platform/enterprises/${eid}/admins/${adminId}`, { email: 'hijack@typo.test' }).expect(403);
    // a super admin's e-mail is taken too: login checks super admins first, so such a user could never sign in
    await h.api(h.superToken).patch(`/platform/enterprises/${eid}/admins/${adminId}`, { email: 'root@platform.test' }).expect(409);
    await h.api(adminToken).post('/users', { name: 'Root twin', email: 'Root@Platform.test', roleId: roles.find((x) => x.name === 'Employee').id }).expect(409);
  });

  it('refuses a second setup and unauthenticated access', async () => {
    await h.http().post('/api/v1/setup/superadmin').send({ name: 'x', email: 'x@y.test', password: 'abcdefghijk' }).expect(403);
    await h.http().get('/api/v1/users').expect(401);
  });

  it('super admin provisions an enterprise with chosen modules; admin gets nav & permissions for exactly those modules', async () => {
    const { adminToken, enterpriseId } = await h.createEnterprise('Acme Interiors', ['attendance'], 'admin@acme.test');
    const boot = await h.api(adminToken).get('/me/bootstrap').expect(200);
    expect(boot.body.enterprise.id).toBe(enterpriseId);
    const moduleKeys = boot.body.modules.map((m: any) => m.key);
    expect(moduleKeys).toEqual(expect.arrayContaining(['core', 'attendance']));
    expect(moduleKeys).not.toContain('inventory');
    expect(boot.body.permissions).toContain('attendance.configure');
    expect(boot.body.permissions).not.toContain('inventory.view');
    expect(boot.body.nav.map((n: any) => n.key)).toEqual(expect.arrayContaining(['attendance', 'users']));
    expect(boot.body.nav.map((n: any) => n.key)).not.toContain('stock');

    // enabling a module later widens the admin's access without touching roles
    await h.api(h.superToken).put(`/platform/enterprises/${enterpriseId}/modules`, { modules: ['attendance', 'procurement'] }).expect(200);
    const boot2 = await h.api(adminToken).get('/me/bootstrap').expect(200);
    const keys2 = boot2.body.modules.map((m: any) => m.key);
    expect(keys2).toEqual(expect.arrayContaining(['inventory', 'procurement'])); // dependency pulled in
    expect(boot2.body.permissions).toContain('procurement.order');
  });

  it('role-based access: a limited role cannot manage users; super admin cannot hit tenant endpoints', async () => {
    const { adminToken } = await h.createEnterprise('Beta Works', ['attendance'], 'admin@beta.test');
    const admin = h.api(adminToken);
    const roles = (await admin.get('/roles').expect(200)).body as any[];
    const employee = roles.find((r) => r.name === 'Employee');
    const created = await admin.post('/users', { name: 'Eve', email: 'eve@beta.test', roleId: employee.id }).expect(201);
    const token = new URL(created.body.setPasswordUrl).searchParams.get('token')!;
    await h.http().post('/api/v1/auth/set-password').send({ token, password: 'eve-password-1' }).expect(200);
    const eve = h.api(await h.login('eve@beta.test', 'eve-password-1'));
    await eve.get('/users').expect(403);
    await eve.post('/users', { name: 'Z', email: 'z@beta.test', roleId: employee.id }).expect(403);
    await eve.get('/directory').expect(200);
    await h.api(h.superToken).get('/users').expect(403);
  });

  it('keeps tenants isolated', async () => {
    const a = await h.createEnterprise('Tenant A', [], 'a@tenant.test');
    const b = await h.createEnterprise('Tenant B', [], 'b@tenant.test');
    const rolesA = (await h.api(a.adminToken).get('/roles').expect(200)).body as any[];
    const rolesB = (await h.api(b.adminToken).get('/roles').expect(200)).body as any[];
    const ids = new Set(rolesA.map((r) => r.id));
    expect(rolesB.some((r) => ids.has(r.id))).toBe(false);
    // using tenant A's role id inside tenant B is rejected
    await h.api(b.adminToken).post('/users', { name: 'X', email: 'x@tenant.test', roleId: rolesA[0].id }).expect(400);
  });

  it('rotating refresh tokens detect reuse', async () => {
    await h.createEnterprise('Gamma', [], 'g@gamma.test');
    const r1 = await h.http().post('/api/v1/auth/login').send({ email: 'g@gamma.test', password: 'password1234' }).expect(200);
    const r2 = await h.http().post('/api/v1/auth/refresh').send({ refreshToken: r1.body.refreshToken }).expect(200);
    await h.http().post('/api/v1/auth/refresh').send({ refreshToken: r1.body.refreshToken }).expect(401); // reuse
    await h.http().post('/api/v1/auth/refresh').send({ refreshToken: r2.body.refreshToken }).expect(401); // family revoked
  });

  it('cannot remove the last administrator', async () => {
    const { adminToken, adminId } = await h.createEnterprise('Delta', [], 'd@delta.test');
    const roles = (await h.api(adminToken).get('/roles').expect(200)).body as any[];
    const emp = roles.find((r) => r.name === 'Employee');
    await h.api(adminToken).patch(`/users/${adminId}`, { roleId: emp.id }).expect(400);
    await h.api(adminToken).patch(`/users/${adminId}`, { status: 'disabled' }).expect(400);
  });
});
