import { addDays, toZoned } from '../src/common/utils/dates';
import { Harness, startHarness } from './helpers/harness';

describe('time, labour, billing, content, reports, dashboard (e2e)', () => {
  let h: Harness;
  beforeAll(async () => {
    h = await startHarness();
  });
  afterAll(async () => h.close());

  it('everything lights up for an enterprise with all modules, and costs roll up to deliverables', async () => {
    const mods = ['attendance', 'leave', 'projects', 'studio', 'timetracking', 'inventory', 'procurement', 'labour', 'billing', 'costing', 'content'];
    const { adminToken, adminId } = await h.createEnterprise('Everything Ltd', mods, 'admin@all.test');
    const a = h.api(adminToken);
    const boot = (await a.get('/me/bootstrap').expect(200)).body;
    expect(boot.modules.map((m: any) => m.key).sort()).toEqual(['core', ...mods].sort());
    expect(boot.nav.length).toBeGreaterThan(15);

    // project + deliverable
    const project = (await a.post('/projects', { name: 'Show flat', customer: { name: 'ACME Homes' }, budget: 100000 }).expect(201)).body;
    const pid = project._id ?? project.id;
    const dl = (await a.post(`/projects/${pid}/deliverables`, { name: 'Wardrobe', kind: 'furniture' }).expect(201)).body;
    const dlId = dl._id ?? dl.id;
    const dl2 = (await a.post(`/projects/${pid}/deliverables`, { name: 'Wardrobe finishing', kind: 'furniture', dependsOn: [dlId] }).expect(201)).body;
    const dl2Id = dl2._id ?? dl2.id;

    // dependencies: cannot start finishing before the wardrobe is done; loops are refused
    await a.post(`/deliverables/${dl2Id}/status`, { status: 'in_progress' }).expect(409);
    await a.patch(`/deliverables/${dlId}`, { dependsOn: [dl2Id] }).expect(400);
    const list = (await a.get(`/projects/${pid}/deliverables`).expect(200)).body;
    expect(list.deliverables.find((d: any) => d.id === dl2Id).isBlocked).toBe(true);
    await a.post(`/deliverables/${dlId}/status`, { status: 'in_progress' }).expect(201);
    await a.post(`/deliverables/${dlId}/status`, { status: 'done' }).expect(201);
    await a.post(`/deliverables/${dl2Id}/status`, { status: 'in_progress' }).expect(201);
    const th = (await a.get(`/deliverables/${dl2Id}/comments`).expect(200)).body;
    expect(th.some((c: any) => c.system)).toBe(true);
    await a.post(`/deliverables/${dl2Id}/comments`, { body: 'Doors arrive Monday' }).expect(201);
    const unread = (await a.get(`/projects/${pid}/unread`).expect(200)).body;
    expect(Object.keys(unread)).toBeDefined();

    // template -> project
    const tpl = (await a.post('/project-setup/templates', { name: 'Kitchen', items: [{ key: 'a', name: 'Measure', dependsOn: [], offsetDays: 0 }, { key: 'b', name: 'Fabricate', dependsOn: ['a'], offsetDays: 10 }] }).expect(201)).body;
    await a.post('/project-setup/templates', { name: 'Loop', items: [{ key: 'a', name: 'A', dependsOn: ['b'] }, { key: 'b', name: 'B', dependsOn: ['a'] }] }).expect(400);
    const fromTpl = (await a.post(`/projects/from-template/${tpl._id ?? tpl.id}`, { name: 'Kitchen 12B', startDate: '2026-01-05' }).expect(201)).body;
    const gen = (await a.get(`/projects/${fromTpl._id ?? fromTpl.id}/deliverables`).expect(200)).body.deliverables;
    expect(gen).toHaveLength(2);
    expect(gen.find((d: any) => d.name === 'Fabricate').dueDate).toBe('2026-01-15');
    expect(gen.find((d: any) => d.name === 'Fabricate').isBlocked).toBe(true);

    // timer: one at a time, minutes booked to the deliverable
    const t1 = (await a.post('/time/timers', { title: 'Cutting', deliverableId: dl2Id }).expect(201)).body;
    const t2 = (await a.post('/time/timers', { title: 'Sanding' }).expect(201)).body;
    const mine = (await a.get('/time/mine').expect(200)).body;
    expect(mine.find((t: any) => t.id === t1.id).status).toBe('held');
    await a.post(`/time/timers/${t1.id}/resume`).expect(409); // t2 is running
    await a.post(`/time/timers/${t2.id}/complete`).expect(201);
    await a.post(`/time/timers/${t1.id}/resume`).expect(201);
    await a.post(`/time/timers/${t1.id}/complete`).expect(201);

    // labour: hourly + piece-rate roll into the deliverable
    const w = (await a.post('/labour/workers', { name: 'Ramesh', salaryType: 'hourly', rate: 200 }).expect(201)).body;
    const wid = w._id ?? w.id;
    const start = new Date(Date.now() - 4 * 3600_000).toISOString();
    const end = new Date(Date.now() - 2 * 3600_000).toISOString();
    const log1 = (await a.post('/labour/logs', { workerId: wid, deliverableId: dl2Id, startTime: start, endTime: end }).expect(201)).body;
    expect(log1.cost).toBe(400);
    await a.post('/labour/logs', { workerId: wid, deliverableId: dl2Id, startTime: start, endTime: end, unitsCompleted: 5 }).expect(400); // piece rate must go with units
    await a.post('/labour/logs', { workerId: wid, deliverableId: dl2Id, startTime: start, unitsCompleted: 5, pieceRate: 90 }).expect(201);
    const wl = (await a.get(`/labour/logs?workerId=${wid}`).expect(200)).body.items;
    expect(wl[0]).toMatchObject({ deliverableName: 'Wardrobe finishing', projectName: 'Show flat' });
    const wp = (await a.get(`/labour/workers/${wid}`).expect(200)).body;
    expect(wp.deliverables[0]).toMatchObject({ name: 'Wardrobe finishing', projectName: 'Show flat' });
    let d2 = (await a.get(`/deliverables/${dl2Id}`).expect(200)).body;
    expect(d2.laborCost).toBe(850);
    await a.put(`/labour/logs/${log1._id ?? log1.id}`, { endTime: new Date(Date.now() - 3 * 3600_000).toISOString() }).expect(200);
    d2 = (await a.get(`/deliverables/${dl2Id}`).expect(200)).body;
    expect(d2.laborCost).toBe(650);
    const prof = (await a.get(`/labour/workers/${wid}`).expect(200)).body;
    expect(prof.totals.cost).toBe(650);

    // reports
    const cost = (await a.get(`/reports/projects/${pid}/cost`).expect(200)).body;
    expect(cost.totals.laborCost).toBe(650);
    expect(cost.budgetUsedPct).toBeCloseTo(0.65, 2);
    const dcost = (await a.get(`/reports/deliverables/${dl2Id}/cost`).expect(200)).body;
    expect(dcost.labourByStage.length).toBeGreaterThan(0);
    expect(cost.lines.find((l: any) => l.key === 'furniture').laborCost).toBe(650);

    // reports follow business lines: a studio-only viewer sees only studio cost and none of the furniture inventory reports
    const studioDl = (await a.post(`/projects/${pid}/deliverables`, { name: 'Concept', kind: 'studio' }).expect(201)).body;
    const role = (await a.post('/roles', { name: 'Studio analyst', permissions: ['reports.cost', 'deliverables.view_studio'] }).expect(201)).body;
    const su = (await a.post('/users', { name: 'Sia Studio', email: 'sia@all.test', roleId: role._id ?? role.id }).expect(201)).body;
    await h.http().post('/api/v1/auth/set-password').send({ token: new URL(su.setPasswordUrl).searchParams.get('token'), password: 'password1234' }).expect(200);
    const s = h.api(await h.login('sia@all.test', 'password1234'));
    const scost = (await s.get(`/reports/projects/${pid}/cost`).expect(200)).body;
    expect(scost.lines.map((l: any) => l.key)).toEqual(['studio']);
    expect(scost.deliverables.map((d: any) => d.id)).toEqual([studioDl._id ?? studioDl.id]);
    expect(scost.totals.laborCost).toBe(0);
    expect(scost.project.budget).toBe(0); // the single project budget covers lines this person cannot see
    await s.get(`/reports/projects/${pid}/cost`).query({ line: 'furniture' }).expect(403);
    await s.get(`/reports/deliverables/${dl2Id}/cost`).expect(403);
    await s.get(`/reports/deliverables/${studioDl._id ?? studioDl.id}/cost`).expect(200);
    for (const path of ['/reports/pending-receipts', '/reports/wastage', '/reports/stock-valuation', '/reports/purchases']) await s.get(path).expect(403);
    expect((await a.get(`/reports/projects/${pid}/cost`).query({ line: 'furniture' }).expect(200)).body.deliverables).toHaveLength(2);

    // billing: GST split, numbering, payments
    const inv = (await a.post('/billing/invoices', { projectId: pid, kind: 'furniture', taxTreatment: 'intra_state', taxRatePercent: 18, lines: [{ description: 'Wardrobe', qty: 2, unitPrice: 5000, deliverableId: dlId }, { description: 'Transport', qty: 1, unitPrice: 1000, taxPercent: 5 }] }).expect(201)).body;
    expect(inv).toMatchObject({ subtotal: 11000, totalTax: 1850, cgst: 925, sgst: 925, igst: 0, totalAmount: 12850, status: 'draft' });
    await a.post(`/billing/invoices/${inv._id ?? inv.id}/payments`, { amount: 10, method: 'cash' }).expect(400); // not issued
    const issued = (await a.post(`/billing/invoices/${inv._id ?? inv.id}/issue`).expect(201)).body;
    expect(issued.invoiceNumber).toBe('INV-FUR-00001');

    // price from the deliverable's booked cost: wastage on cost, overhead on that, profit on that
    const unitCost0 = (await a.get(`/deliverables/${dl2Id}`).expect(200)).body.totalCost;
    expect(unitCost0).toBeGreaterThan(0);
    const priced = (await a.post('/billing/invoices', { projectId: pid, kind: 'furniture', taxRatePercent: 0, wastagePercent: 5, overheadPercent: 10, profitPercent: 20, lines: [{ description: 'Wardrobe', qty: 2, unitPrice: 1, deliverableId: dl2Id, fromCost: true }] }).expect(201)).body;
    const wst = Math.round(unitCost0 * 5) / 100;
    const ovh = Math.round(unitCost0 * 10) / 100; // overhead is on the cost only, never on wastage
    const prf = Math.round((unitCost0 + wst + ovh) * 20) / 100;
    expect(priced.lines[0]).toMatchObject({ fromCost: true, costBase: unitCost0, wastageAmount: wst, overheadAmount: ovh, profitAmount: prf, unitPrice: Math.round((unitCost0 + wst + ovh + prf) * 100) / 100 });
    expect(priced).toMatchObject({ wastagePercent: 5, overheadPercent: 10, profitPercent: 20 });
    expect(priced.subtotal).toBeCloseTo(2 * priced.lines[0].unitPrice, 2);
    const plain = (await a.get(`/billing/billable/${pid}?kind=furniture`).expect(200)).body;
    expect(plain.project.customer === null || typeof plain.project.customer === 'string').toBe(true);
    await a.post(`/billing/invoices/${inv._id ?? inv.id}/payments`, { amount: 5000, method: 'upi', reference: 'UTR1' }).expect(201);
    await a.post(`/billing/invoices/${inv._id ?? inv.id}/payments`, { amount: 9000, method: 'upi' }).expect(400); // more than balance
    const part = (await a.get(`/billing/invoices/${inv._id ?? inv.id}`).expect(200)).body;
    expect(part.history.map((h: any) => h.action)).toEqual(['created', 'issued', 'payment']);
    expect(part).toMatchObject({ createdByName: expect.any(String), issuedByName: expect.any(String) });
    expect(part.payments[0].recordedByName).toEqual(expect.any(String));
    expect(part.status).toBe('partially_paid');
    expect((await a.get('/billing/receivables').expect(200)).body.total).toBe(7850);

    // content calendar: approval rules
    const day = addDays(toZoned(new Date(), 'Asia/Kolkata').date, 20);
    const post = (await a.post('/content/posts', { scheduledAt: `${day}T10:00`, topic: 'Diwali offer', channels: ['Instagram'] }).expect(201)).body;
    const pidc = post._id ?? post.id;
    await a.patch(`/content/posts/${pidc}`, { stages: { published: true } }).expect(400); // copy not approved yet
    await a.patch(`/content/posts/${pidc}`, { stages: { copy_ready: true, copy_approved: true } }).expect(200); // admin is an approver
    await a.patch(`/content/posts/${pidc}`, { stages: { published: true } }).expect(200);
    const reopened = (await a.patch(`/content/posts/${pidc}`, { stages: { copy_approved: false } }).expect(200)).body;
    expect(reopened.stages.published.done).toBe(false); // cascade

    // dashboard adapts to what the caller can do
    const dash = (await a.get('/dashboard').expect(200)).body;
    expect(dash.myWork).toBeDefined();
    expect(dash.receivables.due).toBe(7850);
    expect(dash.stock).toBeDefined();
    void adminId;
  });

  it('a module that is switched off is genuinely unreachable', async () => {
    const { adminToken } = await h.createEnterprise('Tiny Co', [], 'admin@tiny.test');
    const a = h.api(adminToken);
    await a.get('/inventory/stock').expect(403);
    await a.get('/billing/invoices').expect(403);
    await a.get('/projects').expect(403);
    const dash = (await a.get('/dashboard').expect(200)).body;
    expect(dash.stock).toBeUndefined();
  });

  it('installs the studio design library as a template and instantiates it with dependencies', async () => {
    const { adminToken } = await h.createEnterprise('Studio Ltd', ['studio'], 'admin@studio.test');
    const a = h.api(adminToken);
    const lib = (await a.get('/project-setup/template-library').expect(200)).body;
    expect(lib[0]).toMatchObject({ key: 'architecture-studio', itemCount: 122 });
    const t = (await a.post('/project-setup/template-library/architecture-studio/install').expect(201)).body;
    await a.post('/project-setup/template-library/architecture-studio/install').expect(409);
    expect(t.items).toHaveLength(122);
    // the studio template comes with the default status tracker, installed and linked automatically
    const trackers = (await a.get('/project-setup/tracker-templates').expect(200)).body;
    expect(trackers).toHaveLength(1);
    expect(trackers[0].name).toBe('Studio tracker v2 (28-10)');
    expect(trackers[0].statusOptions).toEqual(expect.arrayContaining(['Presentation', 'Design', 'Drawing', 'Selection', 'Procurement', 'Execution', 'QC']));
    expect(String(t.trackerTemplateId)).toBe(String(trackers[0]._id ?? trackers[0].id));
    await a.post('/project-setup/tracker-library/studio-status-tracker/install').expect(409);
    const withDeps = t.items.filter((i: any) => i.dependsOn.length).length;
    expect(withDeps).toBeGreaterThan(100);
    const proj = (await a.post(`/projects/from-template/${t._id ?? t.id}`, { name: 'Villa 12' }).expect(201)).body;
    const pid = proj.project?._id ?? proj.project?.id ?? proj._id ?? proj.id;
    const tr = (await a.get(`/projects/${pid}/tracker`).expect(200)).body;
    expect(tr.stages.map((x: any) => x.title)).toEqual(['ARCHITECTURE', 'INTERIOR DESIGN']);
    expect(tr.stages.flatMap((x: any) => x.subSections.flatMap((y: any) => y.items)).length).toBe(64);
    const ds = (await a.get(`/projects/${pid}/deliverables`).expect(200)).body;
    expect((ds.deliverables ?? ds).length).toBe(122);

    // apply to a project that already exists: matching names are skipped, dependencies point at the existing item
    const blank = (await a.post('/projects', { name: 'Existing villa' }).expect(201)).body;
    const bid = blank._id ?? blank.id;
    const own = (await a.post(`/projects/${bid}/deliverables`, { name: 'life style questionaire - doc1' }).expect(201)).body;
    const applied = (await a.post(`/projects/${bid}/apply-template/${t._id ?? t.id}`).expect(201)).body;
    expect(applied).toEqual({ added: 121, skipped: 1, tracker: true });
    expect((await a.get(`/projects/${bid}/tracker`).expect(200)).body.stages).toHaveLength(2);
    const mine = (await a.get(`/projects/${bid}/deliverables`).expect(200)).body.deliverables;
    expect(mine).toHaveLength(122);
    const space = mine.find((d: any) => d.name.startsWith('Space Planning Layout & Presentation for'));
    expect(space.dependsOn.map(String)).toContain(String(own._id ?? own.id)); // depends on the item that was already there
    expect(((await a.post(`/projects/${bid}/apply-template/${t._id ?? t.id}`).expect(201)).body)).toEqual({ added: 0, skipped: 122, tracker: false }); // the tracker is never overwritten
  });

  it('seeds every legacy role, limited to enabled modules, and extends them when a module is switched on later', async () => {
    const { adminToken, enterpriseId } = await h.createEnterprise('Roles Ltd', ['inventory', 'procurement'], 'admin@roles.test');
    const a = h.api(adminToken);
    const roles = async () => (await a.get('/roles').expect(200)).body as any[];
    let names = (await roles()).map((r) => r.name);
    for (const n of ['Administrator', 'Employee', 'HR', 'Furniture head', 'Furniture plant head', 'Furniture purchase manager', 'Furniture store manager', 'Furniture floor in-charge', 'Furniture accounts']) expect(names).toContain(n);
    expect(names).not.toContain('Execution site supervisor'); // no execution module yet
    expect(names).not.toContain('Studio head'); // furniture brings Projects along, but not the Studio line
    expect(names).not.toContain('Social media head');
    expect(names).not.toContain('Support');

    const store = (await roles()).find((r) => r.name === 'Furniture store manager');
    // store and plant roles act for the store / plant they are assigned to, not everywhere
    expect(store.permissions).toEqual(expect.arrayContaining(['inventory.store_manager', 'inventory.catalog', 'procurement.request']));
    expect(store.permissions).not.toContain('inventory.issue');
    expect(store.permissions).not.toContain('inventory.approve'); // approving request lines is the plant head's job
    const plant = (await roles()).find((r) => r.name === 'Furniture plant head');
    expect(plant.permissions).toEqual(expect.arrayContaining(['inventory.plant_head', 'procurement.approve', 'procurement.allocate']));
    expect(plant.permissions).not.toContain('inventory.approve');

    // switching modules on later brings the matching roles in
    await h.api(h.superToken).put(`/platform/enterprises/${enterpriseId}/modules`, { modules: ['inventory', 'procurement', 'execution', 'content', 'studio'] }).expect(200);
    const after = await roles();
    names = after.map((r) => r.name);
    for (const n of ['Execution head', 'Execution site supervisor', 'Execution project manager', 'Execution procurement manager', 'Execution store manager', 'Social media team member', 'Social media team lead', 'Social media head', 'Studio head', 'Studio lead', 'Studio']) expect(names).toContain(n);
    expect(after.find((r) => r.name === 'Execution site supervisor').permissions).toContain('execution.site_supervisor');
    expect(after.find((r) => r.name === 'Employee').permissions).toContain('projects.view_assigned'); // existing role extended

    // the explicit action only adds what is missing
    const gone = after.find((r) => r.name === 'Studio');
    await a.del(`/roles/${gone.id}`).expect(200);
    const added = (await a.post('/roles/starter').expect(201)).body;
    expect(added.created).toEqual(['Studio']);
    expect((await a.post('/roles/starter').expect(201)).body.created).toEqual([]);
    expect((await roles()).length).toBe(after.length);
  });

  it('stores the logo as a bare file key and never keeps an access token', async () => {
    const { adminToken } = await h.createEnterprise('Brand Ltd', ['projects'], 'admin@brand.test');
    const a = h.api(adminToken);
    const link = '/api/v1/files?key=abc123%2Fbranding%2Fu1%2Flogo.png&access_token=eyJ.secret.token';
    const saved = (await a.patch('/enterprise', { branding: { logoUrl: link, primaryColor: '#112233' } }).expect(200)).body;
    expect(saved.branding.logoUrl).toBe('abc123/branding/u1/logo.png');
    expect(JSON.stringify(saved)).not.toContain('access_token');
    expect((await a.get('/enterprise').expect(200)).body.branding.logoUrl).toBe('abc123/branding/u1/logo.png');
    const boot = (await a.get('/me/bootstrap').expect(200)).body;
    expect(boot.enterprise.branding).toMatchObject({ logoUrl: 'abc123/branding/u1/logo.png', primaryColor: '#112233' });
    // an external logo is left alone
    expect(((await a.patch('/enterprise', { branding: { logoUrl: 'https://cdn.example.com/l.png' } }).expect(200)).body).branding.logoUrl).toBe('https://cdn.example.com/l.png');
  });

  it('cost reports work without furniture inventory', async () => {
    const { adminToken } = await h.createEnterprise('Studio Only', ['studio', 'costing'], 'admin@studioonly.test');
    const a = h.api(adminToken);
    const boot = (await a.get('/me/bootstrap').expect(200)).body;
    expect(boot.modules.map((m: any) => m.key)).not.toContain('inventory');
    const p = (await a.post('/projects', { name: 'Brand film' }).expect(201)).body;
    await a.post(`/projects/${p._id ?? p.id}/deliverables`, { name: 'Storyboard', kind: 'studio' }).expect(201);
    const cost = (await a.get(`/reports/projects/${p._id ?? p.id}/cost`).expect(200)).body;
    expect(cost.lines.map((l: any) => l.key)).toEqual(['studio']);
    expect(cost.deliverables).toHaveLength(1);
    await a.get('/reports/stock-valuation').expect(403);
  });
});
