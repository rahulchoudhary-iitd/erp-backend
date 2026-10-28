import { getConnectionToken } from '@nestjs/mongoose';
import { Connection } from 'mongoose';
import { MailService } from '../src/common/mail.service';
import { Harness, startHarness } from './helpers/harness';

const id = (x: any) => x.id ?? x._id;

describe('changing the sign-in e-mail with a code sent to the new address (e2e)', () => {
  let h: Harness;
  let sent: Array<{ to: string; subject: string; text?: string }>;
  beforeAll(async () => {
    h = await startHarness();
    jest.spyOn(MailService.prototype, 'send').mockImplementation(async (to: any, subject: string, _html: string, text?: string) => { sent.push({ to: [].concat(to).join(','), subject, text }); return true; });
  });
  beforeEach(() => { sent = []; });
  afterAll(async () => h.close());

  const codeTo = (email: string) => sent.filter((m) => m.to === email).map((m) => /(\d{6})/.exec(m.text ?? '')?.[1]).filter(Boolean).pop() as string;

  it('needs the code from the new address only, and nothing from the old one', async () => {
    const { adminToken } = await h.createEnterprise('MailCo', ['projects'], 'admin@mail.test');
    const admin = h.api(adminToken);
    const role = (await admin.post('/roles', { name: 'Plain', permissions: ['attendance.self'] }).expect(201)).body;
    const u = (await admin.post('/users', { name: 'Maya Mover', email: 'maya@old.test', roleId: id(role) }).expect(201)).body;
    await h.http().post('/api/v1/auth/set-password').send({ token: new URL(u.setPasswordUrl).searchParams.get('token'), password: 'password1234' }).expect(200);
    const maya = h.api(await h.login('maya@old.test', 'password1234'));
    sent = [];

    // not the same e-mail, not one somebody else uses, not an e-mail at all
    await maya.post('/me/email/request', { email: 'MAYA@old.test' }).expect(400);
    await maya.post('/me/email/request', { email: 'admin@mail.test' }).expect(409);
    await maya.post('/me/email/request', { email: 'root@platform.test' }).expect(409);
    await maya.post('/me/email/request', { email: 'not-an-email' }).expect(400);
    await h.http().post('/api/v1/me/email/request').send({ email: 'maya@new.test' }).expect(401);

    // the code goes to the new address - and only there
    await maya.post('/me/email/request', { email: 'Maya@New.test' }).expect(200);
    expect(sent.map((m) => m.to)).toEqual(['maya@new.test']);
    const code = codeTo('maya@new.test');
    expect(code).toMatch(/^\d{6}$/);
    await maya.post('/me/email/request', { email: 'maya@new.test' }).expect(429); // one a minute

    // nothing changes until it is verified
    await h.login('maya@old.test', 'password1234');
    const wrong = code === '000000' ? '111111' : '000000';
    expect((await maya.post('/me/email/verify', { code: wrong }).expect(400)).body.message).toMatch(/not right \(4 tries left\)/);
    await maya.post('/me/email/verify', { code: '12' }).expect(400);
    await maya.post('/me/email/verify', { code }).expect(200);

    // the new e-mail signs in, the old one no longer does; the old address is only told
    await h.login('maya@new.test', 'password1234');
    await h.http().post('/api/v1/auth/login').send({ email: 'maya@old.test', password: 'password1234' }).expect(401);
    expect(sent.find((m) => m.to === 'maya@old.test')?.subject).toMatch(/changed/);
    expect((await h.api(await h.login('maya@new.test', 'password1234')).get('/me/bootstrap').expect(200)).body.user.email).toBe('maya@new.test');
    // the code works once
    await maya.post('/me/email/verify', { code }).expect(400);
  });

  it('gives up after five wrong codes and after the code expires', async () => {
    const { adminToken } = await h.createEnterprise('MailCo2', ['projects'], 'admin@mail2.test');
    const admin = h.api(adminToken);
    const role = (await admin.post('/roles', { name: 'Plain', permissions: ['attendance.self'] }).expect(201)).body;
    const u = (await admin.post('/users', { name: 'Omar', email: 'omar@old.test', roleId: id(role) }).expect(201)).body;
    await h.http().post('/api/v1/auth/set-password').send({ token: new URL(u.setPasswordUrl).searchParams.get('token'), password: 'password1234' }).expect(200);
    const omar = h.api(await h.login('omar@old.test', 'password1234'));

    await omar.post('/me/email/verify', { code: '123456' }).expect(400); // nothing asked for yet
    await omar.post('/me/email/request', { email: 'omar@new.test' }).expect(200);
    const code = codeTo('omar@new.test');
    const wrong = code === '000000' ? '111111' : '000000';
    for (let i = 0; i < 5; i++) await omar.post('/me/email/verify', { code: wrong }).expect(400);
    // the right code no longer helps once the tries are used up
    expect((await omar.post('/me/email/verify', { code }).expect(400)).body.message).toMatch(/Too many wrong codes/);
    await h.login('omar@old.test', 'password1234');

    // a fresh code works; an expired one does not
    await omar.post('/me/email/request', { email: 'omar@new.test' }).expect(200);
    const stale = codeTo('omar@new.test');
    await (h.app.get<Connection>(getConnectionToken())).collection('email_changes').updateMany({}, { $set: { expiresAt: new Date(Date.now() - 1000), lastSentAt: new Date(Date.now() - 600_000) } });
    expect((await omar.post('/me/email/verify', { code: stale }).expect(400)).body.message).toMatch(/expired/);
    await omar.post('/me/email/request', { email: 'omar@new.test' }).expect(200);
    await omar.post('/me/email/verify', { code: codeTo('omar@new.test') }).expect(200);
    await h.login('omar@new.test', 'password1234');
  });
});
