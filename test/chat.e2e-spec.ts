import { Harness, startHarness } from './helpers/harness';

describe('chat (e2e)', () => {
  let h: Harness;
  beforeAll(async () => {
    h = await startHarness();
  });
  afterAll(async () => h.close());
  const id = (x: any) => x?._id ?? x?.id;

  async function person(adminToken: string, name: string, email: string) {
    const a = h.api(adminToken);
    const role = (await a.post('/roles', { name: `${name} role`, permissions: [] }).expect(201)).body;
    const u = (await a.post('/users', { name, email, roleId: id(role) }).expect(201)).body;
    await h.http().post('/api/v1/auth/set-password').send({ token: new URL(u.setPasswordUrl).searchParams.get('token'), password: 'password1234' }).expect(200);
    return { id: id(u.user), api: h.api(await h.login(email, 'password1234')) };
  }

  it('direct and group chats for everyone, unread counts, polling, edits, reactions, mentions, membership', async () => {
    const { adminToken } = await h.createEnterprise('Talk Co', ['chat'], 'admin@talk.test');
    const ana = await person(adminToken, 'Ana', 'ana@talk.test');
    const ben = await person(adminToken, 'Ben', 'ben@talk.test');
    const cat = await person(adminToken, 'Cat', 'cat@talk.test');
    const other = await h.createEnterprise('Elsewhere', ['chat'], 'admin@else.test');
    const stranger = (await h.api(other.adminToken).get('/me/bootstrap').expect(200)).body.user.id;

    // no permission needed: a role with none can chat; nav shows Chat
    const boot = (await ana.api.get('/me/bootstrap').expect(200)).body;
    expect(boot.nav.some((n: any) => n.key === 'chat')).toBe(true);
    expect((await ana.api.get('/chat/people').expect(200)).body.map((p: any) => p.name)).toEqual(expect.arrayContaining(['Ben', 'Cat']));
    await ana.api.post('/chat/direct', { userId: stranger }).expect(400); // another enterprise
    await ana.api.post('/chat/direct', { userId: ana.id }).expect(400);

    // direct chat: one per pair, whoever opens it
    const dm = (await ana.api.post('/chat/direct', { userId: ben.id }).expect(201)).body;
    expect((await ben.api.post('/chat/direct', { userId: ana.id }).expect(201)).body.id).toBe(dm.id);
    expect((await ben.api.get('/chat/conversations').expect(200)).body).toHaveLength(0); // empty direct chats stay hidden
    const first = (await ana.api.post(`/chat/conversations/${dm.id}/messages`, { text: 'Hi Ben, site visit at 4?' }).expect(201)).body;
    await ana.api.post(`/chat/conversations/${dm.id}/messages`, {}).expect(400);
    await cat.api.get(`/chat/conversations/${dm.id}/messages`).expect(403); // not a member
    await cat.api.post(`/chat/conversations/${dm.id}/messages`, { text: 'hey' }).expect(403);

    let inbox = (await ben.api.get('/chat/conversations').expect(200)).body;
    expect(inbox[0]).toMatchObject({ id: dm.id, kind: 'direct', name: 'Ana', unread: 1, lastMessage: { text: 'Hi Ben, site visit at 4?', senderName: 'Ana', mine: false } });
    expect((await ben.api.get('/chat/unread').expect(200)).body).toMatchObject({ total: 1, conversations: 1 });

    // polling: Ben loads, then gets only what changed since
    const page = (await ben.api.get(`/chat/conversations/${dm.id}/messages`).expect(200)).body;
    expect(page.messages.map((m: any) => m.text)).toEqual(['Hi Ben, site visit at 4?']);
    await ben.api.post(`/chat/conversations/${dm.id}/read`).expect(201);
    expect((await ben.api.get('/chat/unread').expect(200)).body.total).toBe(0);
    const reply = (await ben.api.post(`/chat/conversations/${dm.id}/messages`, { text: 'Yes, see you there', replyToId: first.id, attachments: [{ key: 'not-ours/x.pdf', name: 'x.pdf' }] }).expect(400)).body;
    expect(reply).toBeDefined();
    const r = (await ben.api.post(`/chat/conversations/${dm.id}/messages`, { text: 'Yes, see you there', replyToId: first.id }).expect(201)).body;
    expect(r.replyTo).toMatchObject({ senderName: 'Ana', text: 'Hi Ben, site visit at 4?' });
    const poll = (await ana.api.get(`/chat/conversations/${dm.id}/messages`).query({ since: page.serverTime }).expect(200)).body;
    expect(poll.messages.map((m: any) => m.text)).toContain('Yes, see you there');
    expect(poll.reads.find((x: any) => x.userId === ben.id)).toBeDefined();

    // edits, reactions and deletes show up in a poll too
    await ben.api.patch(`/chat/messages/${first.id}`, { text: 'hacked' }).expect(403);
    await new Promise((res) => setTimeout(res, 3100)); // past the poll overlap
    const t0 = (await ana.api.get(`/chat/conversations/${dm.id}/messages`).expect(200)).body.serverTime;
    await ana.api.patch(`/chat/messages/${first.id}`, { text: 'Hi Ben, site visit at 5?' }).expect(200);
    const react = (await ben.api.post(`/chat/messages/${first.id}/reactions`, { emoji: '👍' }).expect(201)).body;
    expect(react.reactions).toEqual([expect.objectContaining({ emoji: '👍', count: 1, mine: true })]);
    const changed = (await ben.api.get(`/chat/conversations/${dm.id}/messages`).query({ since: t0 }).expect(200)).body.messages;
    expect(changed).toHaveLength(1);
    expect(changed[0]).toMatchObject({ text: 'Hi Ben, site visit at 5?', editedAt: expect.any(String) });
    expect((await ben.api.post(`/chat/messages/${first.id}/reactions`, { emoji: '👍' }).expect(201)).body.reactions).toEqual([]); // toggles off
    await ben.api.del(`/chat/messages/${first.id}`).expect(403);
    expect((await ana.api.del(`/chat/messages/${first.id}`).expect(200)).body).toMatchObject({ deleted: true, text: '' });

    // groups: creator is admin; mentions notify; members can leave; admins manage
    const g = (await ana.api.post('/chat/groups', { name: 'Tower A team', memberIds: [ben.id] }).expect(201)).body;
    expect(g).toMatchObject({ kind: 'group', name: 'Tower A team', memberCount: 2, admin: true });
    await ben.api.post(`/chat/conversations/${g.id}/members`, { userIds: [cat.id] }).expect(403); // not an admin
    await ana.api.post(`/chat/conversations/${g.id}/members`, { userIds: [cat.id] }).expect(201);
    expect((await cat.api.get('/chat/conversations').expect(200)).body[0]).toMatchObject({ id: g.id, unread: 0 }); // history before joining is not unread
    await ana.api.post(`/chat/conversations/${g.id}/messages`, { text: '@Cat please check the cement stock', mentions: [cat.id, ana.id] }).expect(201);
    const notes = (await cat.api.get('/notifications').expect(200)).body;
    expect((notes.items ?? notes).some((n: any) => n.type === 'chat.mention' && n.link === `/chat/${g.id}`)).toBe(true);
    await ana.api.post(`/chat/conversations/${dm.id}/read`).expect(201);
    await ana.api.put(`/chat/conversations/${g.id}/mute`, { muted: true }).expect(200);
    await ben.api.post(`/chat/conversations/${g.id}/messages`, { text: 'on it' }).expect(201);
    expect((await ana.api.get('/chat/unread').expect(200)).body).toMatchObject({ total: 0, muted: 1 });
    await ana.api.patch(`/chat/conversations/${g.id}`, { name: 'Tower A site team' }).expect(200);
    await ana.api.put(`/chat/conversations/${g.id}/members/${ben.id}/role`, { role: 'admin' }).expect(200);
    await ana.api.del(`/chat/conversations/${g.id}/members/${ana.id}`).expect(200); // leaves
    await ana.api.get(`/chat/conversations/${g.id}/messages`).expect(403);
    const detail = (await ben.api.get(`/chat/conversations/${g.id}`).expect(200)).body;
    expect(detail.members.map((m: any) => m.name).sort()).toEqual(['Ben', 'Cat']);
    const sys = (await ben.api.get(`/chat/conversations/${g.id}/messages`).expect(200)).body.messages.filter((m: any) => m.kind === 'system').map((m: any) => m.text);
    expect(sys).toEqual(expect.arrayContaining(['Ana created the group "Tower A team"', 'Ana added Cat', 'Ana renamed the group to "Tower A site team"', 'Ana left the group']));
    await ben.api.del(`/chat/conversations/${dm.id}/members/${ana.id}`).expect(400); // direct chats cannot be left

    // search only looks in my conversations
    expect((await cat.api.get('/chat/search').query({ q: 'cement' }).expect(200)).body).toHaveLength(1);
    expect((await cat.api.get('/chat/search').query({ q: 'see you' }).expect(200)).body).toHaveLength(0);

    // switched off for an enterprise: gone
    const off = await h.createEnterprise('Quiet Co', ['projects'], 'admin@quiet.test');
    await h.api(off.adminToken).get('/chat/conversations').expect(403);
  });
});
