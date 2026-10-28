import { Harness, startHarness } from './helpers/harness';

const id = (x: any) => x.id ?? x._id;

describe('tracker: stages per row, selection toggles, client dates, view counts (e2e)', () => {
  let h: Harness;
  beforeAll(async () => {
    h = await startHarness();
  });
  afterAll(async () => h.close());

  it('installs the default tracker, applies it to a project and keeps derived stages in step', async () => {
    const { adminToken } = await h.createEnterprise('TrackCo', ['projects', 'studio'], 'admin@track.test');
    const a = h.api(adminToken);
    const lib = (await a.get('/project-setup/tracker-library').expect(200)).body;
    expect(lib.map((l: any) => l.key)).toContain('studio-status-tracker');
    const tpl = (await a.post('/project-setup/tracker-library/studio-status-tracker/install').expect(201)).body;

    const items = (t: any) => t.stages.flatMap((s: any) => s.subSections.flatMap((x: any) => x.items));
    const find = (t: any, name: string, nth = 0) => items(t).filter((i: any) => i.name === name)[nth];
    // each row has its own stages; the catalog lists them all
    expect(find(tpl, 'Concept').phases).toEqual(['Presentation']);
    expect(find(tpl, 'Elevation and Section').phases).toEqual(['Design', 'Drawing', 'Selection', 'Procurement', 'Execution']);
    expect(find(tpl, 'Wardrobe').dependencies.map((d: any) => d.label)).toEqual(['Client Requirement', 'Finishes', 'Hardware/Lock', 'Wardrobe Accessories']);
    expect(find(tpl, 'Door BOQ').clientNeeded).toBe(true);
    expect(find(tpl, '3D').quantity).toEqual({ label: 'views', total: null });
    expect(tpl.statusOptions).toEqual(expect.arrayContaining(['Presentation', 'Modeling', 'QC', 'Delivery/Installation']));

    const pid = id((await a.post('/projects', { name: 'Villa' }).expect(201)).body);
    await a.post(`/projects/${pid}/tracker/apply/${id(tpl)}`).expect(201);
    const t = (await a.get(`/projects/${pid}/tracker?kind=studio`).expect(200)).body;

    // 3D: 9 views, modeling 9 of 9 (done), texture 2 of 9, render 0 of 9
    const d3 = find(t, '3D');
    d3.quantity.total = 9;
    d3.counts = { Modeling: 9, 'Texture/light': 2, Render: 0 };
    d3.status = ['Render']; // hand-set stages are replaced by what the counts say
    // selection of an item with toggles follows its toggles
    const water = find(t, 'Water Supply');
    water.dependencies[0].enabled = true; water.dependencies[0].done = true;
    water.dependencies[1].enabled = true; // required but not yet selected
    water.dependencies[2].done = true; // not required: ignored
    // client dates
    const concept = find(t, 'Concept');
    concept.sharedDate = '2026-10-01'; concept.approvalDate = '2026-10-05';
    const saved = (await a.put(`/projects/${pid}/tracker`).send({ kind: 'studio', statusOptions: t.statusOptions, stages: t.stages }).expect(200)).body;
    expect(find(saved, '3D').status).toEqual(['Modeling']);
    expect(find(saved, '3D').counts).toEqual({ Modeling: 9, 'Texture/light': 2, Render: 0 });
    expect(find(saved, 'Water Supply').status).toEqual([]);
    expect(find(saved, 'Water Supply').dependencies.map((d: any) => [d.enabled, d.done])).toEqual([[true, true], [true, false], [false, false], [false, false]]);
    expect(find(saved, 'Concept')).toMatchObject({ sharedDate: '2026-10-01', approvalDate: '2026-10-05' });

    // the second required toggle is selected: the Selection stage completes
    const w2 = find(saved, 'Water Supply');
    w2.dependencies[1].done = true;
    const again = (await a.put(`/projects/${pid}/tracker`).send({ kind: 'studio', statusOptions: saved.statusOptions, stages: saved.stages }).expect(200)).body;
    expect(find(again, 'Water Supply').status).toEqual(['Selection']);

    // counts cannot exceed the total; dates must be real and in order
    find(again, '3D').counts.Render = 50;
    const capped = (await a.put(`/projects/${pid}/tracker`).send({ kind: 'studio', statusOptions: again.statusOptions, stages: again.stages }).expect(200)).body;
    expect(find(capped, '3D').counts.Render).toBe(9);
    expect(find(capped, '3D').status).toEqual(expect.arrayContaining(['Modeling', 'Render']));
    find(capped, 'Concept').approvalDate = '2026-09-01';
    await a.put(`/projects/${pid}/tracker`).send({ kind: 'studio', statusOptions: capped.statusOptions, stages: capped.stages }).expect(400);
    find(capped, 'Concept').approvalDate = 'soon';
    await a.put(`/projects/${pid}/tracker`).send({ kind: 'studio', statusOptions: capped.statusOptions, stages: capped.stages }).expect(400);

    // a project's tracker takes progress only: nothing can be added, removed or renamed here
    await a.put(`/projects/${await id((await a.post('/projects', { name: 'Empty' }).expect(201)).body)}/tracker`).send({ kind: 'studio', stages: [] }).expect(400); // no tracker yet
    const before = (await a.get(`/projects/${pid}/tracker?kind=studio`).expect(200)).body;
    const tampered = JSON.parse(JSON.stringify(before));
    const tItems = items(tampered);
    tItems[0].name = 'Renamed';
    tItems[0].phases = ['Anything'];
    tItems[1].dependencies = [{ label: 'Extra', enabled: true, done: true }];
    tampered.stages[0].subSections[0].items.splice(2, 1); // delete a row
    tampered.stages[0].subSections[0].items.push({ id: 'new-row', name: 'Sneaky', phases: ['Design'], status: ['Design'] }); // add a row
    tampered.stages.push({ id: 'new-stage', title: 'NEW', subSections: [] }); // add a stage
    tampered.stages[0].title = 'RENAMED STAGE';
    tampered.statusOptions = ['X'];
    find(tampered, 'Opening Schedule').status = ['Drawing'];
    const after = (await a.put(`/projects/${pid}/tracker`).send({ kind: 'studio', stages: tampered.stages, statusOptions: tampered.statusOptions }).expect(200)).body;
    const names = (t: any) => items(t).map((i: any) => i.name);
    expect(names(after)).toEqual(names(before));
    expect(after.stages.map((x: any) => x.title)).toEqual(before.stages.map((x: any) => x.title));
    expect(after.statusOptions).toEqual(before.statusOptions);
    expect(find(after, 'Concept').phases).toEqual(['Presentation']);
    expect(find(after, 'Opening Schedule').status).toEqual(['Drawing']); // progress did go through

    // it stays configurable: a template can be edited and saved with its own stages
    const mine = items(tpl);
    mine[0].phases = ['Brief', 'Presentation'];
    const upd = (await a.put(`/project-setup/tracker-templates/${id(tpl)}`).send({ name: tpl.name, kind: 'studio', statusOptions: [...tpl.statusOptions, 'Brief'], stages: tpl.stages }).expect(200)).body;
    expect(items(upd)[0].phases).toEqual(['Brief', 'Presentation']);
  });
});
