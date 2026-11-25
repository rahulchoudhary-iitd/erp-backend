import { Harness, startHarness } from './helpers/harness';

describe('superadmin edits an enterprise profile (e2e)', () => {
  let h: Harness;
  beforeAll(async () => {
    h = await startHarness();
  });
  afterAll(async () => h.close());

  it('updates, tidies and clears profile fields; only a superadmin may', async () => {
    const { enterpriseId: eid, adminToken } = await h.createEnterprise('Acme Works', [], 'admin@acme-profile.test');
    const sa = h.api(h.superToken);
    const r = await sa.patch(`/platform/enterprises/${eid}`, {
      name: '  Acme Works Pvt  ', legalName: 'Acme Works Private Limited', addressLine1: '12 Industrial Area', city: 'Jaipur', state: 'Rajasthan',
      pincode: '302001', gstNumber: '08abcde1234f1z5', registrationNumber: 'U12345RJ2020PTC000001', contactEmail: 'Office@Acme.test', contactPhone: '+91 98765 43210',
    }).expect(200);
    expect(r.body).toMatchObject({ name: 'Acme Works Pvt', gstNumber: '08ABCDE1234F1Z5', contactEmail: 'office@acme.test', city: 'Jaipur' });

    // clearing optional fields, keeping the rest
    const c = await sa.patch(`/platform/enterprises/${eid}`, { contactEmail: '', addressLine1: '  ' }).expect(200);
    expect(c.body.contactEmail).toBeUndefined();
    expect(c.body.addressLine1).toBeUndefined();
    expect(c.body.city).toBe('Jaipur');

    await sa.patch(`/platform/enterprises/${eid}`, { name: '' }).expect(400);
    await sa.patch(`/platform/enterprises/${eid}`, { contactEmail: 'not-an-email' }).expect(400);
    await h.api(adminToken).patch(`/platform/enterprises/${eid}`, { name: 'Hijack' }).expect(403);

    const d = await sa.get(`/platform/enterprises/${eid}`).expect(200);
    expect(d.body.enterprise).toMatchObject({ name: 'Acme Works Pvt', legalName: 'Acme Works Private Limited', state: 'Rajasthan' });
    // the enterprise sees its new name
    const own = await h.api(adminToken).get('/enterprise').expect(200);
    expect(JSON.stringify(own.body)).toContain('Acme Works Pvt');
  });
});
