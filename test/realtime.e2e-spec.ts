import { drainBackground } from '../src/common/background';
import { RealtimeService } from '../src/realtime/realtime.service';
import { Harness, startHarness } from './helpers/harness';

/** The WebSocket API is replaced by a transport that records every frame, so pushes can be checked end to end. */
describe('real-time push (e2e)', () => {
  let h: Harness;
  let rt: RealtimeService;
  const frames: Array<{ connectionId: string; event: any }> = [];
  const gone = new Set<string>();
  beforeAll(async () => {
    h = await startHarness();
    rt = h.app.get(RealtimeService);
    rt.setTransport(async (connectionId, data) => {
      if (gone.has(connectionId)) return false;
      frames.push({ connectionId, event: JSON.parse(data) });
      return true;
    });
  });
  afterAll(async () => {
    rt.setTransport(null);
    await h.close();
  });
  const id = (x: any) => x?._id ?? x?.id;
  const to = async (conn: string) => { await drainBackground(); return frames.filter((f) => f.connectionId === conn).map((f) => f.event); };
  const clear = () => frames.splice(0, frames.length);

  async function person(adminToken: string, name: string, email: string) {
    const a = h.api(adminToken);
    const role = (await a.post('/roles', { name: `${name} role`, permissions: [] }).expect(201)).body;
    const u = (await a.post('/users', { name, email, roleId: id(role) }).expect(201)).body;
    await h.http().post('/api/v1/auth/set-password').send({ token: new URL(u.setPasswordUrl).searchParams.get('token'), password: 'password1234' }).expect(200);
    const token = await h.login(email, 'password1234');
    return { id: id(u.user), token, api: h.api(token) };
  }

  it('connections are authenticated; chat and notifications reach every open tab instantly', async () => {
    const { adminToken } = await h.createEnterprise('Live Co', ['chat'], 'admin@live.test');
    const ana = await person(adminToken, 'Ana', 'ana@live.test');
    const ben = await person(adminToken, 'Ben', 'ben@live.test');
    const cat = await person(adminToken, 'Cat', 'cat@live.test');

    // $connect needs a valid user token
    expect(await rt.connect('bad', 'not-a-token')).toBe(false);
    expect(await rt.connect('none', null)).toBe(false);
    expect(await rt.connect('ana-1', ana.token)).toBe(true);
    expect(await rt.connect('ben-1', ben.token)).toBe(true);
    expect(await rt.connect('ben-2', ben.token)).toBe(true); // a second tab
    expect(await rt.connect('cat-1', cat.token)).toBe(true);

    // presence
    const people = (await ana.api.get('/chat/people').expect(200)).body;
    expect(people.find((p: any) => p.name === 'Ben').online).toBe(true);
    await rt.disconnect('cat-1');
    expect((await ana.api.get('/chat/people').expect(200)).body.find((p: any) => p.name === 'Cat').online).toBe(false);

    // a message reaches both of Ben's tabs (and Ana's own tab, so her other devices stay in step)
    const dm = (await ana.api.post('/chat/direct', { userId: ben.id }).expect(201)).body;
    clear();
    const sent = (await ana.api.post(`/chat/conversations/${dm.id}/messages`, { text: 'Concrete arrives at 3' }).expect(201)).body;
    for (const c of ['ben-1', 'ben-2', 'ana-1']) expect(await to(c)).toEqual([expect.objectContaining({ type: 'chat.message', conversationId: dm.id, message: expect.objectContaining({ id: sent.id, text: 'Concrete arrives at 3', senderId: ana.id }) })]);
    expect(await to('cat-1')).toEqual([]); // not in the chat (and disconnected)

    // reads, reactions and edits are pushed too
    clear();
    await ben.api.post(`/chat/conversations/${dm.id}/read`).expect(201);
    expect(await to('ana-1')).toEqual([expect.objectContaining({ type: 'chat.read', conversationId: dm.id, userId: ben.id })]);
    clear();
    await ben.api.post(`/chat/messages/${sent.id}/reactions`, { emoji: '👍' }).expect(201);
    expect((await to('ana-1'))[0].message.reactions[0]).toMatchObject({ emoji: '👍', userIds: [ben.id] });

    // typing goes only to the others, from the browser frame
    clear();
    await rt.message('ana-1', JSON.stringify({ action: 'typing', conversationId: dm.id }));
    expect(await to('ben-1')).toEqual([expect.objectContaining({ type: 'chat.typing', conversationId: dm.id, userId: ana.id, name: 'Ana' })]);
    expect(await to('ana-1')).toEqual([]);
    await rt.message('cat-1', JSON.stringify({ action: 'typing', conversationId: dm.id })); // cat's connection is gone: ignored
    await rt.message('ben-1', 'not json');
    await rt.message('ben-1', JSON.stringify({ action: 'ping' }));

    // a connection that has gone away is cleaned up on the next push
    gone.add('ben-2');
    clear();
    await ana.api.post(`/chat/conversations/${dm.id}/messages`, { text: 'still there?' }).expect(201);
    expect(await to('ben-1')).toHaveLength(1);
    gone.delete('ben-2');
    clear();
    await ana.api.post(`/chat/conversations/${dm.id}/messages`, { text: 'again' }).expect(201);
    expect(await to('ben-2')).toEqual([]);

    // group mentions: a chat event plus a bell notification, live
    const g = (await ana.api.post('/chat/groups', { name: 'Pour team', memberIds: [ben.id] }).expect(201)).body;
    clear();
    await ana.api.post(`/chat/conversations/${g.id}/messages`, { text: '@Ben confirm the pump', mentions: [ben.id] }).expect(201);
    const benGot = await to('ben-1');
    expect(benGot.map((e) => e.type).sort()).toEqual(['chat.message', 'notification']);
    expect(benGot.find((e) => e.type === 'notification').notification).toMatchObject({ type: 'chat.mention', link: `/chat/${g.id}` });

    // removed from a group: told once, then nothing more
    clear();
    await ana.api.del(`/chat/conversations/${g.id}/members/${ben.id}`).expect(200);
    expect((await to('ben-1')).some((e) => e.type === 'chat.conversation' && e.conversationId === g.id)).toBe(true);
    clear();
    await ana.api.post(`/chat/conversations/${g.id}/messages`, { text: 'bye' }).expect(201);
    expect(await to('ben-1')).toEqual([]);

    // the web app learns where to connect from the bootstrap (null without a WebSocket API configured)
    expect((await ana.api.get('/me/bootstrap').expect(200)).body.realtime).toBeNull();
  });
});
