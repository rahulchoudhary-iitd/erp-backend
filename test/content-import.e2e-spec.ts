import { Harness, startHarness } from './helpers/harness';

describe('content plan bulk import (e2e)', () => {
  let h: Harness;
  beforeAll(async () => {
    h = await startHarness();
  });
  afterAll(async () => h.close());

  it('adds nothing when any row has an error, and adds everything when all are fine', async () => {
    const { adminToken } = await h.createEnterprise('Import Co', ['content'], 'admin@import.test');
    const a = h.api(adminToken);
    const good = { scheduledAt: '2026-12-01T10:00', topic: 'Winter teaser', postType: 'Reel', channels: ['Instagram'] };
    const bad = [
      { scheduledAt: '2026-12-02T10:00', topic: 'Bad type', postType: 'Podcast' },
      { scheduledAt: '2026-12-03T10:00', topic: 'Bad channel', channels: ['MySpace'] },
      { scheduledAt: '2026-12-04T10:00', topic: '   ' },
    ];

    const r = await a.post('/content/posts/bulk').send({ rows: [good, ...bad] }).expect(201);
    expect(r.body.created).toBe(0);
    expect(r.body.errors.map((e: any) => e.row)).toEqual([2, 3, 4]);
    expect((await a.get('/content/calendar?year=2026&month=12').expect(200)).body.posts).toHaveLength(0);

    const ok = await a.post('/content/posts/bulk').send({ rows: [good, { ...good, topic: 'Second' }] }).expect(201);
    expect(ok.body).toMatchObject({ created: 2, rejected: 0 });
    expect((await a.get('/content/calendar?year=2026&month=12').expect(200)).body.posts).toHaveLength(2);
  });
});
