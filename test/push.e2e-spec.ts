import { drainBackground } from '../src/common/background';
import { WebPushService } from '../src/notifications/push.service';
import { RealtimeService } from '../src/realtime/realtime.service';
import { Harness, startHarness } from './helpers/harness';

/** Web Push and the WebSocket are replaced by recorders, so preferences and routing can be checked end to end. */
describe('notification preferences and Web Push (e2e)', () => {
  let h: Harness;
  let push: WebPushService;
  let rt: RealtimeService;
  const pushes: Array<{ endpoint: string; payload: any }> = [];
  const frames: Array<{ connectionId: string; event: any }> = [];
  const dead = new Set<string>();
  beforeAll(async () => {
    h = await startHarness();
    push = h.app.get(WebPushService);
    rt = h.app.get(RealtimeService);
    push.setSender(async (sub, payload) => {
      if (dead.has(sub.endpoint)) return 'gone';
      pushes.push({ endpoint: sub.endpoint, payload: JSON.parse(payload) });
      return 'ok';
    });
    rt.setTransport(async (connectionId, data) => { frames.push({ connectionId, event: JSON.parse(data) }); return true; });
  });
  afterAll(async () => {
    push.setSender(null);
    rt.setTransport(null);
    await h.close();
  });
  const id = (x: any) => x?._id ?? x?.id;
  const settle = async () => { await drainBackground(); };
  const clear = () => { pushes.splice(0); frames.splice(0); };
  const sub = (n: string) => ({ endpoint: `https://push.example.com/${n}`, keys: { p256dh: 'BPk-key', auth: 'auth-secret' } });

  async function person(adminToken: string, name: string, email: string, permissions: string[] = []) {
    const a = h.api(adminToken);
    const role = (await a.post('/roles', { name: `${name} role`, permissions }).expect(201)).body;
    const u = (await a.post('/users', { name, email, roleId: id(role) }).expect(201)).body;
    await h.http().post('/api/v1/auth/set-password').send({ token: new URL(u.setPasswordUrl).searchParams.get('token'), password: 'password1234' }).expect(200);
    const token = await h.login(email, 'password1234');
    return { id: id(u.user), token, api: h.api(token) };
  }

  it('preferences per area decide alerts, pushes and e-mail; chat pushes respect mute; dead browsers are dropped', async () => {
    const { adminToken } = await h.createEnterprise('Push Co', ['chat', 'leave', 'projects'], 'admin@push.test');
    const ana = await person(adminToken, 'Ana', 'ana@push.test');
    const ben = await person(adminToken, 'Ben', 'ben@push.test');

    // preferences: only the areas of enabled modules, everything on by default
    const prefs = (await ben.api.get('/notifications/preferences').expect(200)).body;
    expect(prefs.push).toMatchObject({ available: true });
    expect(prefs.categories.map((c: any) => c.key)).toEqual(expect.arrayContaining(['chat', 'leave', 'deliverable', 'other']));
    expect(prefs.categories.map((c: any) => c.key)).not.toContain('execution');
    expect(prefs.categories.every((c: any) => c.push && c.email)).toBe(true);

    // browsers subscribe; the same browser signing in as someone else moves over
    await ben.api.post('/notifications/push-subscriptions', sub('ben-laptop')).expect(201);
    await ben.api.post('/notifications/push-subscriptions', sub('ben-phone')).expect(201);
    await ana.api.post('/notifications/push-subscriptions', sub('shared-pc')).expect(201);
    await ben.api.post('/notifications/push-subscriptions', sub('shared-pc')).expect(201);
    await ben.api.post('/notifications/push-subscriptions', { endpoint: 'http://insecure.example.com/x', keys: { p256dh: 'a', auth: 'b' } }).expect(400);

    // chat: a message pushes to Ben's three browsers with the chat's tag; never to the sender
    const dm = (await ana.api.post('/chat/direct', { userId: ben.id }).expect(201)).body;
    clear();
    await ana.api.post(`/chat/conversations/${dm.id}/messages`, { text: 'Pump at 4?' }).expect(201);
    await settle();
    expect(pushes.map((p) => p.endpoint).sort()).toEqual(['https://push.example.com/ben-laptop', 'https://push.example.com/ben-phone', 'https://push.example.com/shared-pc']);
    expect(pushes[0].payload).toMatchObject({ title: 'Ana', body: 'Pump at 4?', url: `/chat/${dm.id}`, tag: `chat-${dm.id}` });

    // muted chat: no push
    await ben.api.put(`/chat/conversations/${dm.id}/mute`, { muted: true }).expect(200);
    clear();
    await ana.api.post(`/chat/conversations/${dm.id}/messages`, { text: 'hello?' }).expect(201);
    await settle();
    expect(pushes).toHaveLength(0);
    await ben.api.put(`/chat/conversations/${dm.id}/mute`, { muted: false }).expect(200);

    // chat alerts off: no push, but bell notifications from other areas still push
    await ben.api.put('/notifications/preferences', { channels: { chat: { push: false }, nonsense: { push: false } } }).expect(200);
    const after = (await ben.api.get('/notifications/preferences').expect(200)).body.categories;
    expect(after.find((c: any) => c.key === 'chat')).toMatchObject({ push: false, email: true });
    clear();
    await ana.api.post(`/chat/conversations/${dm.id}/messages`, { text: 'still nothing' }).expect(201);
    await settle();
    expect(pushes).toHaveLength(0);

    // a mention is a notification in the chat area: no push while chat alerts are off; with them on, one alert under the chat's tag
    const g = (await ana.api.post('/chat/groups', { name: 'Site', memberIds: [ben.id] }).expect(201)).body;
    clear();
    await ana.api.post(`/chat/conversations/${g.id}/messages`, { text: '@Ben check', mentions: [ben.id] }).expect(201);
    await settle();
    expect(pushes).toHaveLength(0); // chat.mention belongs to the chat area, which Ben turned off
    await ben.api.put('/notifications/preferences', { channels: { chat: { push: true } } }).expect(200);
    clear();
    await ana.api.post(`/chat/conversations/${g.id}/messages`, { text: '@Ben check again', mentions: [ben.id] }).expect(201);
    await settle();
    expect(new Set(pushes.map((p) => p.payload.tag))).toEqual(new Set([`chat-${g.id}`])); // only the mention, sharing the chat's tag
    expect(pushes.every((p) => p.payload.title.includes('mentioned you'))).toBe(true);

    // live frames carry whether to alert
    expect(await rt.connect('ben-tab', ben.token)).toBe(true);
    await ben.api.put('/notifications/preferences', { channels: { chat: { push: false } } }).expect(200);
    clear();
    await ana.api.post(`/chat/conversations/${g.id}/messages`, { text: '@Ben quiet please', mentions: [ben.id] }).expect(201);
    await settle();
    expect(frames.find((f) => f.event.type === 'notification')!.event).toMatchObject({ alert: false, notification: { category: 'chat' } });

    // a browser that unsubscribed or died stops getting pushes
    await ben.api.put('/notifications/preferences', { channels: { chat: { push: true } } }).expect(200);
    await ben.api.del(`/notifications/push-subscriptions?endpoint=${encodeURIComponent('https://push.example.com/ben-phone')}`).expect(200);
    dead.add('https://push.example.com/ben-laptop');
    clear();
    await ana.api.post(`/chat/conversations/${dm.id}/messages`, { text: 'one' }).expect(201);
    await settle();
    expect(pushes.map((p) => p.endpoint)).toEqual(['https://push.example.com/shared-pc']);
    dead.clear();
    clear();
    await ana.api.post(`/chat/conversations/${dm.id}/messages`, { text: 'two' }).expect(201);
    await settle();
    expect(pushes.map((p) => p.endpoint)).toEqual(['https://push.example.com/shared-pc']); // the dead laptop was removed

    // a browser whose registration changed replaces its old one, so only live registrations are pushed to
    await ben.api.post('/notifications/push-subscriptions', { ...sub('shared-pc-2'), replaces: 'https://push.example.com/shared-pc' }).expect(201);
    clear();
    await ana.api.post(`/chat/conversations/${dm.id}/messages`, { text: 'three' }).expect(201);
    await settle();
    expect(pushes.map((p) => p.endpoint)).toEqual(['https://push.example.com/shared-pc-2']);

    // the settings test pushes to exactly this browser and reports the answer
    clear();
    expect((await ben.api.post('/notifications/push-test', { endpoint: 'https://push.example.com/shared-pc-2' }).expect(201)).body).toMatchObject({ result: 'sent' });
    expect(pushes).toEqual([expect.objectContaining({ endpoint: 'https://push.example.com/shared-pc-2', payload: expect.objectContaining({ tag: 'push-test' }) })]);
    expect((await ana.api.post('/notifications/push-test', { endpoint: 'https://push.example.com/shared-pc-2' }).expect(201)).body.result).toBe('not_registered'); // not Ana's browser
    dead.add('https://push.example.com/shared-pc-2');
    expect((await ben.api.post('/notifications/push-test', { endpoint: 'https://push.example.com/shared-pc-2' }).expect(201)).body.result).toBe('gone');
  });
});
