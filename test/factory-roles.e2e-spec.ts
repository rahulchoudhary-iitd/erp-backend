import { getConnectionToken } from '@nestjs/mongoose';
import { Connection, Types } from 'mongoose';
import { ProjectsModule } from '../src/projects/projects.module';
import { Harness, startHarness } from './helpers/harness';

describe('the furniture line is called Factory (e2e)', () => {
  let h: Harness;
  beforeAll(async () => {
    h = await startHarness();
  });
  afterAll(async () => h.close());

  it('starter roles carry factory names and keep the factory line\'s access; old roles are renamed once', async () => {
    const { enterpriseId, adminToken } = await h.createEnterprise('Steel Works', ['inventory', 'procurement', 'billing'], 'admin@steel-works.test');
    const a = h.api(adminToken);
    const roles = (await a.get('/roles').expect(200)).body as any[];
    const by = (n: string) => roles.find((r) => r.name === n);
    for (const n of ['Factory head', 'Plant head', 'Factory purchase manager', 'Factory store manager', 'Floor in-charge', 'Factory accounts']) expect(by(n)).toBeTruthy();
    expect(roles.some((r) => r.name.startsWith('Furniture'))).toBe(false);
    expect(by('Factory head').permissions).toEqual(expect.arrayContaining(['deliverables.view_furniture', 'billing.view_furniture']));
    expect(by('Plant head').permissions).toContain('deliverables.view_furniture');
    expect(by('Floor in-charge').permissions).toContain('deliverables.view_furniture');
    expect(by('Factory accounts').permissions).toEqual(expect.arrayContaining(['billing.view_furniture', 'billing.manage_furniture']));
    expect(by('Factory accounts').permissions).not.toContain('billing.manage');

    const cat = (await a.get('/catalog/modules').expect(200)).body as any[];
    expect(cat.find((m) => m.key === 'inventory').name).toBe('Factory inventory');

    // an enterprise from before the rename: its roles get the new names, unless the new name is already taken
    const db = h.app.get<Connection>(getConnectionToken()).db!;
    const eid = new Types.ObjectId(enterpriseId);
    await db.collection('roles').updateOne({ enterpriseId: eid, name: 'Factory head' }, { $set: { name: 'Furniture head' } });
    await db.collection('roles').updateOne({ enterpriseId: eid, name: 'Factory accounts' }, { $set: { name: 'Furniture accounts' } });
    await db.collection('roles').insertOne({ enterpriseId: eid, name: 'Factory accounts', permissions: [], isSystem: false });
    await db.collection('_migrations').deleteOne({ key: 'factory-roles-v1' });
    await h.app.get(ProjectsModule).onModuleInit();
    const after = ((await a.get('/roles').expect(200)).body as any[]).map((r) => r.name);
    expect(after).toContain('Factory head');
    expect(after).not.toContain('Furniture head');
    expect(after).toContain('Furniture accounts'); // left alone: "Factory accounts" was taken
  });
});
