import { Harness, startHarness } from './helpers/harness';

describe('business lines: studio, furniture and execution deliverables (e2e)', () => {
  let h: Harness;
  beforeAll(async () => {
    h = await startHarness();
  });
  afterAll(async () => h.close());
  const id = (x: any) => x.id ?? x._id;

  it('each line is created and managed only by the people who run it', async () => {
    const { adminToken, adminId } = await h.createEnterprise('Lines Co', ['projects', 'studio', 'inventory', 'execution'], 'admin@lines.test');
    const admin = h.api(adminToken);
    const person = async (name: string, permissions: string[]) => {
      const role = (await admin.post('/roles', { name: `${name} role`, description: name, permissions: ['projects.view_all', 'projects.comment', 'deliverables.update', ...permissions] }).expect(201)).body;
      const email = `${name.toLowerCase()}@lines.test`;
      const c = await admin.post('/users', { name, email, roleId: id(role) }).expect(201);
      await h.http().post('/api/v1/auth/set-password').send({ token: new URL(c.body.setPasswordUrl).searchParams.get('token')!, password: 'password-12345' }).expect(200);
      return h.api(await h.login(email, 'password-12345'));
    };
    const studio = await person('Sia', ['deliverables.manage_studio']);
    const exec = await person('Eka', ['deliverables.manage_execution']);
    const furn = await person('Fay', ['deliverables.manage_furniture']);
    const nobody = await person('Nia', []);

    const project = (await admin.post('/projects', { name: 'Villa 12' }).expect(201)).body;
    const pid = id(project);

    // each person creates their own line (the only line they manage is the default)
    const s1 = (await studio.post(`/projects/${pid}/deliverables`, { name: 'Concept' }).expect(201)).body;
    expect(s1.kind).toBe('studio');
    const e1 = (await exec.post(`/projects/${pid}/deliverables`, { name: 'Foundation' }).expect(201)).body;
    expect(e1.kind).toBe('execution');
    const f1 = (await furn.post(`/projects/${pid}/deliverables`, { name: 'Wardrobe' }).expect(201)).body;
    expect(f1.kind).toBe('furniture');

    // ...and not anyone else's
    await studio.post(`/projects/${pid}/deliverables`, { name: 'Pour slab', kind: 'execution' }).expect(403);
    await exec.post(`/projects/${pid}/deliverables`, { name: 'Moodboard', kind: 'studio' }).expect(403);
    await furn.post(`/projects/${pid}/deliverables`, { name: 'Bed', kind: 'studio' }).expect(403);
    await nobody.post(`/projects/${pid}/deliverables`, { name: 'Anything' }).expect(403);
    await exec.patch(`/deliverables/${id(s1)}`, { name: 'Hijacked' }).expect(403);
    await exec.del(`/deliverables/${id(s1)}`).expect(403);
    await exec.put(`/projects/${pid}/deliverables/order`, { ids: [id(s1), id(e1)] }).expect(403);
    await studio.patch(`/deliverables/${id(s1)}`, { name: 'Concept v2' }).expect(200);
    await studio.patch(`/deliverables/${id(s1)}`, { bomId: id(project) }).expect(400); // a BOM is furniture-only

    // the administrator, holding the all-lines permission, manages every line
    expect((await admin.post(`/projects/${pid}/deliverables`, { name: 'Handover', kind: 'execution' }).expect(201)).body.kind).toBe('execution');

    // views: per project by line, and across projects with counts
    const execOnly = (await admin.get(`/projects/${pid}/deliverables?kind=execution`).expect(200)).body;
    expect(execOnly.deliverables.map((d: any) => d.name).sort()).toEqual(['Foundation', 'Handover']);
    expect(execOnly.lines).toEqual([{ key: 'studio', label: 'Studio', canManage: true }, { key: 'furniture', label: 'Furniture', canManage: true }, { key: 'execution', label: 'Execution', canManage: true }]);
    // each person sees only their own line (managing a line implies viewing it)
    const sv = (await studio.get(`/projects/${pid}/deliverables`).expect(200)).body;
    expect(sv.lines).toEqual([{ key: 'studio', label: 'Studio', canManage: true }]);
    expect(sv.deliverables.map((d: any) => d.kind)).toEqual(['studio']);
    expect((await exec.get(`/projects/${pid}/deliverables`).expect(200)).body.deliverables.map((d: any) => d.name).sort()).toEqual(['Foundation', 'Handover']);
    expect((await furn.get(`/projects/${pid}/deliverables`).expect(200)).body.deliverables.map((d: any) => d.name)).toEqual(['Wardrobe']);
    expect((await nobody.get(`/projects/${pid}/deliverables`).expect(200)).body.deliverables).toEqual([]);
    await studio.get(`/deliverables/${id(e1)}`).expect(403);
    await studio.get(`/deliverables/${id(e1)}/comments`).expect(403);
    await studio.get(`/deliverables/${id(s1)}`).expect(200);
    const sAll = (await studio.get('/deliverables').expect(200)).body;
    expect(sAll.counts).toEqual({ studio: 1, furniture: 0, execution: 0 });
    expect(sAll.items.map((d: any) => d.kind)).toEqual(['studio']);
    await studio.get(`/projects/${pid}/tracker?kind=furniture`).expect(403);
    expect((await studio.get('/dashboard').expect(200)).body.lines.map((l: any) => l.key)).toEqual(['studio']);
    const all = (await admin.get('/deliverables').expect(200)).body;
    expect(all.counts).toEqual({ studio: 1, furniture: 1, execution: 2 });
    expect(all.total).toBe(4);
    const filtered = (await admin.get('/deliverables?kind=execution&q=found').expect(200)).body;
    expect(filtered.items.map((d: any) => d.name)).toEqual(['Foundation']);
    expect(filtered.items[0].project.name).toBe('Villa 12');
    expect(filtered.counts.execution).toBe(1);

    const dash = (await admin.get('/dashboard').expect(200)).body;
    expect(dash.lines.map((l: any) => [l.key, l.total])).toEqual([['studio', 1], ['furniture', 1], ['execution', 2]]);

    // material and labour belong to furniture deliverables only
    const owned = (await admin.post(`/projects/${pid}/deliverables`, { name: 'Sofa', kind: 'studio', ownerId: adminId }).expect(201)).body;
    const item = await (async () => {
      const g = (await admin.post('/inventory/groups', { name: 'G' }).expect(201)).body;
      const c = (await admin.post('/inventory/categories', { groupId: id(g), name: 'C' }).expect(201)).body;
      return (await admin.post('/inventory/items', { categoryId: id(c), name: 'Board', unit: 'sheet', openingQty: 5, openingUnitCost: 10 }).expect(201)).body;
    })();
    await admin.post('/inventory/requests', { deliverableId: id(owned), lines: [{ itemId: id(item), qty: 1 }] }).expect(400);

    // a line that is not enabled does not exist
    const { adminToken: t2 } = await h.createEnterprise('Studio Only', ['studio'], 'admin@so.test');
    const so = h.api(t2);
    const p2 = (await so.post('/projects', { name: 'P' }).expect(201)).body;
    await so.post(`/projects/${id(p2)}/deliverables`, { name: 'X', kind: 'execution' }).expect(400);
    expect((await so.get(`/projects/${id(p2)}/deliverables`).expect(200)).body.lines.map((l: any) => l.key)).toEqual(['studio']);
  });

  it('applying a template needs the permission of the template\'s line', async () => {
    const { adminToken } = await h.createEnterprise('Tpl Co', ['projects', 'studio', 'execution'], 'admin@tpl.test');
    const admin = h.api(adminToken);
    const role = async (name: string, permissions: string[]) => {
      const r = (await admin.post('/roles', { name, description: name, permissions: ['projects.view_all', 'projects.manage', ...permissions] }).expect(201)).body;
      const c = await admin.post('/users', { name, email: `${name}@tpl.test`, roleId: id(r) }).expect(201);
      await h.http().post('/api/v1/auth/set-password').send({ token: new URL(c.body.setPasswordUrl).searchParams.get('token')!, password: 'password-12345' }).expect(200);
      return h.api(await h.login(`${name}@tpl.test`, 'password-12345'));
    };
    const studio = await role('studio-lead', ['deliverables.manage_studio']);
    const exec = await role('exec-head', ['deliverables.manage_execution']);
    const tpl = (await admin.post('/project-setup/template-library/architecture-studio/install').expect(201)).body;
    expect(tpl.kind).toBe('studio');
    const proj = (await admin.post('/projects', { name: 'Existing' }).expect(201)).body;
    await exec.post(`/projects/${id(proj)}/apply-template/${id(tpl)}`).expect(403); // execution people cannot add studio deliverables
    const ok = (await studio.post(`/projects/${id(proj)}/apply-template/${id(tpl)}`).expect(201)).body;
    expect(ok.added).toBe(122);
    expect((await admin.get('/deliverables?kind=studio&limit=1').expect(200)).body.counts.studio).toBe(122);
    await exec.post(`/projects/from-template/${id(tpl)}`, { name: 'New from studio template' }).expect(403);
    expect((await studio.post(`/projects/from-template/${id(tpl)}`, { name: 'New from studio template' }).expect(201)).body.name).toBe('New from studio template');
  });

  it('trackers and tracker templates are kept separately for each line', async () => {
    const { adminToken } = await h.createEnterprise('Trk Co', ['projects', 'studio', 'inventory', 'execution'], 'admin@trk.test');
    const a = h.api(adminToken);
    const stages = (t: string) => [{ title: t, subSections: [{ title: null, items: [{ name: `${t} item`, status: [], remarks: '', dependencies: [] }] }] }];
    const ts = (await a.post('/project-setup/tracker-templates').send({ name: 'Std', kind: 'studio', statusOptions: ['A'], stages: stages('S') }).expect(201)).body;
    const tf = (await a.post('/project-setup/tracker-templates').send({ name: 'Std', kind: 'furniture', statusOptions: ['B'], stages: stages('F') }).expect(201)).body; // same name, different line
    expect((await a.get('/project-setup/tracker-templates?kind=furniture').expect(200)).body.map((t: any) => t.id)).toEqual([tf.id ?? tf._id]);
    expect((await a.get('/project-setup/tracker-templates?kind=studio').expect(200)).body).toHaveLength(1);

    const pid = (await a.post('/projects', { name: 'P' }).expect(201)).body.id;
    await a.post(`/projects/${pid}/tracker/apply/${ts.id ?? ts._id}`).expect(201);
    await a.post(`/projects/${pid}/tracker/apply/${tf.id ?? tf._id}`).expect(201);
    expect((await a.get(`/projects/${pid}/tracker?kind=studio`).expect(200)).body.stages[0].title).toBe('S');
    expect((await a.get(`/projects/${pid}/tracker?kind=furniture`).expect(200)).body.stages[0].title).toBe('F');
    expect((await a.get(`/projects/${pid}/tracker?kind=execution`).expect(200)).body.stages).toEqual([]);

    // a project template can only carry a tracker of its own line
    await a.post('/project-setup/templates').send({ name: 'T1', kind: 'execution', trackerTemplateId: ts.id ?? ts._id, items: [] }).expect(400);
    await a.post('/project-setup/templates').send({ name: 'T2', kind: 'furniture', trackerTemplateId: tf.id ?? tf._id, items: [] }).expect(201);
  });

  it('invoices are separate per business line: numbering, people and receivables', async () => {
    const { adminToken } = await h.createEnterprise('Inv Co', ['projects', 'studio', 'inventory', 'execution', 'billing'], 'admin@inv.test');
    const admin = h.api(adminToken);
    const id2 = (x: any) => x.id ?? x._id;
    const person = async (name: string, permissions: string[]) => {
      const role = (await admin.post('/roles', { name: `${name} role`, description: name, permissions: ['projects.view_all', ...permissions] }).expect(201)).body;
      const email = `${name.toLowerCase()}@inv.test`;
      const c = await admin.post('/users', { name, email, roleId: id2(role) }).expect(201);
      await h.http().post('/api/v1/auth/set-password').send({ token: new URL(c.body.setPasswordUrl).searchParams.get('token')!, password: 'password-12345' }).expect(200);
      return h.api(await h.login(email, 'password-12345'));
    };
    const studioAcc = await person('Sam', ['billing.manage_studio', 'billing.payments', 'deliverables.manage_studio']);
    const furnAcc = await person('Faye', ['billing.manage_furniture', 'billing.payments', 'deliverables.manage_furniture']);
    const pid = id2((await admin.post('/projects', { name: 'Villa' }).expect(201)).body);
    const sd = id2((await admin.post(`/projects/${pid}/deliverables`, { name: 'Concept', kind: 'studio' }).expect(201)).body);
    const fd = id2((await admin.post(`/projects/${pid}/deliverables`, { name: 'Wardrobe', kind: 'furniture' }).expect(201)).body);
    const line = (deliverableId: string) => ({ description: 'Work', qty: 1, unitPrice: 1000, deliverableId });

    // each line bills only its own deliverables
    await studioAcc.post('/billing/invoices', { projectId: pid, kind: 'studio', lines: [line(fd)] }).expect(400);
    await studioAcc.post('/billing/invoices', { projectId: pid, kind: 'furniture', lines: [line(fd)] }).expect(403);
    const si = (await studioAcc.post('/billing/invoices', { projectId: pid, kind: 'studio', customerName: 'Acme', lines: [line(sd)] }).expect(201)).body;
    const fi = (await furnAcc.post('/billing/invoices', { projectId: pid, kind: 'furniture', customerName: 'Acme', lines: [line(fd)] }).expect(201)).body;
    expect(si.kind).toBe('studio');
    expect(fi.kind).toBe('furniture');

    // separate number series
    const s1 = (await studioAcc.post(`/billing/invoices/${id2(si)}/issue`).expect(201)).body;
    const f1 = (await furnAcc.post(`/billing/invoices/${id2(fi)}/issue`).expect(201)).body;
    expect(s1.invoiceNumber).toBe('INV-STU-00001');
    expect(f1.invoiceNumber).toBe('INV-FUR-00001');

    // each person sees and acts on their own line only
    expect((await studioAcc.get('/billing/invoices').expect(200)).body.items.map((i: any) => i.kind)).toEqual(['studio']);
    await studioAcc.get(`/billing/invoices/${id2(fi)}`).expect(403);
    await studioAcc.post(`/billing/invoices/${id2(fi)}/payments`, { amount: 100, method: 'cash' }).expect(403);
    await furnAcc.post(`/billing/invoices/${id2(fi)}/payments`, { amount: 500, method: 'cash' }).expect(201);
    expect((await studioAcc.get('/billing/receivables').expect(200)).body.total).toBe(1180);
    expect((await furnAcc.get('/billing/receivables').expect(200)).body.total).toBe(680);
    const all = (await admin.get('/billing/invoices').expect(200)).body;
    expect(all.counts).toEqual({ studio: 1, furniture: 1, execution: 0 });
    expect((await admin.get('/billing/receivables').expect(200)).body.total).toBe(1860);
    expect((await admin.get('/billing/receivables?kind=furniture').expect(200)).body.total).toBe(680);
    expect((await admin.get(`/billing/billable/${pid}?kind=furniture`).expect(200)).body.deliverables.map((d: any) => d.name)).toEqual(['Wardrobe']);
  });
  it('Studio is a line of its own: projects can run with furniture only, or with no business line at all', async () => {
    // furniture brings Projects along, but not Studio
    const fur = await h.createEnterprise('Furniture Only', ['inventory', 'billing'], 'admin@furonly.test');
    const a = h.api(fur.adminToken);
    const boot = (await a.get('/me/bootstrap').expect(200)).body;
    expect(boot.modules.map((m: any) => m.key)).toEqual(expect.arrayContaining(['projects', 'inventory']));
    expect(boot.modules.map((m: any) => m.key)).not.toContain('studio');
    expect(boot.permissions).not.toContain('deliverables.manage_studio');
    expect(boot.permissions).not.toContain('billing.view_studio'); // studio invoices need Studio, even with Billing on
    expect(boot.permissions).toContain('billing.view_furniture');
    const perms = (await a.get('/catalog/permissions').expect(200)).body.flatMap((g: any) => g.permissions.map((p: any) => p.key));
    expect(perms).not.toContain('billing.manage_studio');
    expect(perms).toContain('billing.manage_furniture');
    const pid = (await a.post('/projects', { name: 'Wardrobes', customer: { name: 'Iyer' } }).expect(201)).body.id;
    expect((await a.post(`/projects/${pid}/deliverables`, { name: 'Wardrobe' }).expect(201)).body.kind).toBe('furniture'); // the only line
    await a.post(`/projects/${pid}/deliverables`, { name: 'Moodboard', kind: 'studio' }).expect(400);
    expect((await a.get(`/projects/${pid}/deliverables`).expect(200)).body.lines.map((l: any) => l.key)).toEqual(['furniture']);
    expect((await a.get('/project-setup/template-library').expect(200)).body).toEqual([]); // the studio design library is hidden
    await a.post('/project-setup/template-library/architecture-studio/install').expect(400);
    expect((await a.post('/project-setup/templates', { name: 'Wardrobe kit', items: [] }).expect(201)).body.kind).toBe('furniture');

    // switching Studio on later brings the line, its permissions and its starter roles
    await h.api(h.superToken).put(`/platform/enterprises/${fur.enterpriseId}/modules`, { modules: ['inventory', 'billing', 'studio'] }).expect(200);
    expect((await a.get('/roles').expect(200)).body.map((r: any) => r.name)).toEqual(expect.arrayContaining(['Studio head', 'Studio lead', 'Studio']));
    expect((await a.get('/me/bootstrap').expect(200)).body.permissions).toEqual(expect.arrayContaining(['deliverables.manage_studio', 'billing.view_studio']));
    expect((await a.post(`/projects/${pid}/deliverables`, { name: 'Moodboard', kind: 'studio' }).expect(201)).body.kind).toBe('studio');

    // Projects on its own is allowed: projects work, deliverables need a line first
    const bare = await h.createEnterprise('Projects Only', ['projects'], 'admin@bare.test');
    const b = h.api(bare.adminToken);
    const bp = (await b.post('/projects', { name: 'Planning', customer: { name: 'Rao' } }).expect(201)).body.id;
    const no = await b.post(`/projects/${bp}/deliverables`, { name: 'Anything' }).expect(400);
    expect(no.body.message).toMatch(/No business line/);
    expect((await b.get(`/projects/${bp}/deliverables`).expect(200)).body).toMatchObject({ deliverables: [], lines: [] });
    await b.post('/project-setup/templates', { name: 'x', items: [] }).expect(400);
  });
});
