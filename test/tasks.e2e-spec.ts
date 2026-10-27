import { Harness, startHarness } from './helpers/harness';

describe('tasks (e2e)', () => {
  let h: Harness;
  beforeAll(async () => {
    h = await startHarness();
  });
  afterAll(async () => h.close());
  const id = (x: any) => x.id ?? x._id;
  const today = new Date().toISOString().slice(0, 10);

  it('assign, estimate, move through statuses and log time - each person seeing and changing only what they may', async () => {
    const { adminToken, adminId } = await h.createEnterprise('Tasks Co', ['tasks', 'projects', 'studio'], 'admin@tasks.test');
    const admin = h.api(adminToken);
    const person = async (name: string, permissions: string[], managerId?: string) => {
      const role = (await admin.post('/roles', { name: `${name} role`, description: name, permissions }).expect(201)).body;
      const email = `${name.toLowerCase()}@tasks.test`;
      const c = await admin.post('/users', { name, email, roleId: id(role), ...(managerId ? { managerId } : {}) }).expect(201);
      await h.http().post('/api/v1/auth/set-password').send({ token: new URL(c.body.setPasswordUrl).searchParams.get('token')!, password: 'password-12345' }).expect(200);
      return { api: h.api(await h.login(email, 'password-12345')), id: id(c.body.user ?? c.body) as string };
    };
    const lead = await person('Lea', ['tasks.use', 'tasks.create']);
    const dev = await person('Dev', ['tasks.use', 'tasks.create'], lead.id);
    const viewer = await person('Vic', ['tasks.use']);
    const outsider = await person('Out', ['tasks.use', 'tasks.create']);

    // the admin (all permissions) creates and assigns a task with an estimate
    const t = (await admin.post('/tasks', { title: 'Fix login timeout', type: 'Bug', priority: 'high', assigneeId: dev.id, estimateMinutes: 240, dueDate: today, labels: ['auth'] }).expect(201)).body;
    expect(t).toMatchObject({ key: 'TSK-1', status: 'todo', statusCategory: 'todo', priority: 'high', type: 'Bug', estimateMinutes: 240 });
    await admin.post('/tasks', { title: 'x', type: 'Epic' }).expect(400); // not a configured type

    // visibility: the assignee and their manager see it; someone uninvolved does not
    expect((await dev.api.get('/tasks?view=mine').expect(200)).body.items.map((x: any) => x.key)).toEqual(['TSK-1']);
    expect((await lead.api.get('/tasks').expect(200)).body.total).toBe(1);
    expect((await outsider.api.get('/tasks').expect(200)).body.total).toBe(0);
    await outsider.api.get(`/tasks/${t.id}`).expect(403);

    // editing: the assignee may, their manager (without tasks.manage) only watches
    const moved = (await dev.api.post(`/tasks/${t.id}/status`, { status: 'in_progress' }).expect(201)).body;
    expect(moved).toMatchObject({ statusCategory: 'active', can: { edit: true, delete: false } });
    await lead.api.patch(`/tasks/${t.id}`, { priority: 'low' }).expect(403);
    await viewer.api.post('/tasks', { title: 'Not allowed' }).expect(403); // tasks.use alone cannot create

    // a watcher sees it too, and the history records what changed
    await admin.patch(`/tasks/${t.id}`, { watcherIds: [viewer.id], estimateMinutes: 300 }).expect(200);
    expect((await viewer.api.get(`/tasks/${t.id}`).expect(200)).body.watchers.map((w: any) => w.name)).toEqual(['Vic']);
    const history = (await dev.api.get(`/tasks/${t.id}/comments`).expect(200)).body.filter((c: any) => c.system).map((c: any) => c.body);
    expect(history).toEqual(['Created this task', 'Status: To do → In progress', 'Estimate: 4h → 5h']);
    await viewer.api.post(`/tasks/${t.id}/comments`, { body: 'Seen on mobile too' }).expect(201);

    // time: manual logs add up against the estimate; only the author (or a manager) removes one; no logging in the future
    const w = (await dev.api.post(`/tasks/${t.id}/worklogs`, { minutes: 90, date: today, note: 'Repro' }).expect(201)).body;
    await dev.api.post(`/tasks/${t.id}/worklogs`, { minutes: 30, date: '2999-01-01' }).expect(400);
    expect((await dev.api.get(`/tasks/${t.id}`).expect(200)).body).toMatchObject({ loggedMinutes: 90, remainingMinutes: 210, overEstimate: false });
    await viewer.api.del(`/tasks/worklogs/${id(w)}`).expect(403);
    await admin.del(`/tasks/${t.id}`).expect(400); // time is on record: cancel it instead

    // workload: the admin sees everyone with work; the lead sees themselves and their report
    const load = (await admin.get(`/tasks/workload?from=${today}&to=${today}`).expect(200)).body;
    expect(load.find((r: any) => r.userId === dev.id)).toMatchObject({ open: 1, estimateMinutes: 300, remainingMinutes: 210, loggedMinutes: 90, overdue: 0 });
    expect((await lead.api.get(`/tasks/workload?from=${today}&to=${today}`).expect(200)).body.map((r: any) => r.name).sort()).toEqual(['Dev', 'Lea']);

    // subtasks are one level deep and hidden from the top-level list
    const sub = (await dev.api.post('/tasks', { title: 'Write regression test', parentId: t.id, assigneeId: dev.id }).expect(201)).body;
    await dev.api.post('/tasks', { title: 'Too deep', parentId: sub.id }).expect(400);
    expect((await dev.api.get('/tasks?view=mine').expect(200)).body.items.map((x: any) => x.key)).toEqual(['TSK-1']);
    expect((await dev.api.get(`/tasks/${t.id}`).expect(200)).body).toMatchObject({ subtasks: { total: 1, done: 0 }, children: [{ key: sub.key }] });
    await dev.api.post(`/tasks/${sub.id}/status`, { status: 'done' }).expect(201);
    expect((await dev.api.get(`/tasks/${t.id}`).expect(200)).body.subtasks).toEqual({ total: 1, done: 1 });

    // linking a project shows the task to the project's members; a deliverable implies its project
    const project = (await admin.post('/projects', { name: 'Portal', memberIds: [outsider.id] }).expect(201)).body;
    const dl = (await admin.post(`/projects/${id(project)}/deliverables`, { name: 'Release 1', kind: 'studio' }).expect(201)).body;
    const linked = (await admin.post('/tasks', { title: 'Release notes', deliverableId: id(dl) }).expect(201)).body;
    expect(String(linked.projectId)).toBe(String(id(project)));
    expect((await outsider.api.get(`/tasks/${linked.id}`).expect(200)).body.project.name).toBe('Portal');
    const other = (await admin.post('/projects', { name: 'Other' }).expect(201)).body;
    await admin.patch(`/tasks/${linked.id}`, { projectId: id(other), deliverableId: id(dl) }).expect(400);

    // filters
    expect((await admin.get('/tasks?priority=high').expect(200)).body.items.map((x: any) => x.key)).toEqual(['TSK-1']);
    expect((await admin.get('/tasks?q=tsk-1').expect(200)).body.total).toBe(1);
    expect((await admin.get('/tasks?assigneeId=none').expect(200)).body.items.map((x: any) => x.title)).toEqual(['Release notes']);
    expect((await dev.api.get('/tasks/options').expect(200)).body[0]).toMatchObject({ key: 'TSK-1', mine: true });

    // the reporter (with tasks.create) deletes their own task when no time is on it
    const scratch = (await dev.api.post('/tasks', { title: 'Scratch' }).expect(201)).body;
    await lead.api.del(`/tasks/${scratch.id}`).expect(403);
    await dev.api.del(`/tasks/${scratch.id}`).expect(200);

    // settings: a status still in use cannot be dropped
    const s = (await admin.get('/tasks/settings').expect(200)).body;
    await admin.put('/tasks/settings', { statuses: s.statuses.filter((x: any) => x.key !== 'in_progress') }).expect(400);
    await admin.put('/tasks/settings', { types: ['Task', 'Bug', 'Chore'], keyPrefix: 'WRK' }).expect(200);
    expect((await admin.post('/tasks', { title: 'Next', type: 'Chore' }).expect(201)).body.key).toMatch(/^WRK-\d+$/);
    await dev.api.put('/tasks/settings', { keyPrefix: 'NOPE' }).expect(403);
    void adminId;
  });
});
