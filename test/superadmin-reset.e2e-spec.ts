import { MailService } from '../src/common/mail.service';
import { Harness, startHarness } from './helpers/harness';

describe('superadmin forgot password (e2e)', () => {
  let h: Harness;
  beforeAll(async () => {
    h = await startHarness();
  });
  afterAll(async () => h.close());

  it('a superadmin gets a reset link, sets a new password and logs in with it; the old password and link stop working', async () => {
    const sent: { to: any; html: string }[] = [];
    jest.spyOn(h.app.get(MailService), 'send').mockImplementation(async (to: any, _s: string, html: string) => { sent.push({ to, html }); return true; });
    await h.http().post('/api/v1/auth/forgot-password').send({ email: 'Root@Platform.test' }).expect(200);
    expect(sent).toHaveLength(1);
    expect(sent[0].to).toBe('root@platform.test');
    const token = decodeURIComponent(/set-password\?token=([^"<\s]+)/.exec(sent[0].html)![1]);

    await h.http().post('/api/v1/auth/set-password').send({ token, password: 'brand-new-pass-1' }).expect(200);
    await h.http().post('/api/v1/auth/set-password').send({ token, password: 'another-pass-12' }).expect(400); // used once
    await h.http().post('/api/v1/auth/login').send({ email: 'root@platform.test', password: 'supersecret123' }).expect(401);
    const me = await h.http().post('/api/v1/auth/login').send({ email: 'root@platform.test', password: 'brand-new-pass-1' }).expect(200);
    await h.api(me.body.accessToken).get('/platform/enterprises').expect(200); // a superadmin-only page

    // unknown e-mails still answer the same and send nothing
    await h.http().post('/api/v1/auth/forgot-password').send({ email: 'nobody@platform.test' }).expect(200);
    expect(sent).toHaveLength(1);
  });
});
