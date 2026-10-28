import { BadRequestException, ForbiddenException, Injectable, NotFoundException, OnModuleInit } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { AuthUser } from '../common/decorators';
import { eq, oid } from '../common/db/objectid';
import { escapeRegex } from '../common/utils/pagination';
import { NotificationsService } from '../notifications/notifications.service';
import { WebPushService } from '../notifications/push.service';
import { User } from '../org/org.schemas';
import { RealtimeEvent, RealtimeService } from '../realtime/realtime.service';
import { ChatConversation, ChatMessage } from './chat.schemas';

type ConvDoc = ChatConversation & { _id: Types.ObjectId };
const PREVIEW = 140;
const preview = (text: string, files: number) => (text.trim() ? text.trim().replace(/\s+/g, ' ').slice(0, PREVIEW) : files ? `📎 ${files} file${files === 1 ? '' : 's'}` : '');
/** a poll asks for everything changed since its last server time; a little overlap covers writes that landed in between */
const OVERLAP_MS = 3000;

/**
 * Enterprise chat: direct messages between any two people of the enterprise and named groups. The web app polls for new
 * messages (the API runs on Lambda without sockets); unread counts are kept on each membership so the inbox is cheap.
 */
@Injectable()
export class ChatService implements OnModuleInit {
  constructor(
    @InjectModel(ChatConversation.name) private readonly convs: Model<ChatConversation>,
    @InjectModel(ChatMessage.name) private readonly msgs: Model<ChatMessage>,
    @InjectModel(User.name) private readonly users: Model<User>,
    private readonly notifications: NotificationsService,
    private readonly realtime: RealtimeService,
    private readonly webPush: WebPushService,
  ) {}

  onModuleInit() {
    // "typing..." goes straight from one browser to the other members' browsers; nothing is stored
    this.realtime.on('typing', async (client, body) => {
      if (typeof body.conversationId !== 'string' || !/^[0-9a-f]{24}$/i.test(body.conversationId)) return;
      const c = await this.convs.findOne({ _id: oid(body.conversationId), enterpriseId: oid(client.enterpriseId), memberIds: oid(client.userId) }).select('memberIds').lean();
      if (!c) return;
      this.realtime.toUsers(client.enterpriseId, c.memberIds.filter((m) => !eq(m, client.userId)), { type: 'chat.typing', conversationId: body.conversationId, userId: client.userId, name: client.name ?? null });
    });
  }

  /** Live update to everyone in the conversation (plus anyone just removed from it). */
  private push(c: { enterpriseId: Types.ObjectId; memberIds: Types.ObjectId[] }, event: RealtimeEvent, extra: Array<string | Types.ObjectId> = []) {
    this.realtime.toUsers(c.enterpriseId, [...c.memberIds, ...extra], event);
  }

  // ---------------------------------------------------------------- people

  async people(eid: string, actor: AuthUser, q?: string) {
    const filter: any = { enterpriseId: oid(eid), status: { $ne: 'disabled' }, _id: { $ne: oid(actor.sub) } };
    if (q?.trim()) filter.$or = [{ name: new RegExp(escapeRegex(q.trim()), 'i') }, { email: new RegExp(escapeRegex(q.trim()), 'i') }, { designation: new RegExp(escapeRegex(q.trim()), 'i') }];
    const rows = await this.users.find(filter).select('name email designation').sort({ name: 1 }).limit(500).lean();
    const online = await this.realtime.online(eid, rows.map((u) => u._id));
    return rows.map((u) => ({ id: String(u._id), name: u.name, email: u.email, designation: u.designation ?? null, online: online.has(String(u._id)) }));
  }

  /** People of this enterprise who can be in a chat (not disabled), with names. */
  private async validPeople(eid: string, ids: string[]) {
    const uniq = [...new Set(ids)];
    const rows = await this.users.find({ _id: { $in: uniq.map(oid) }, enterpriseId: oid(eid), status: { $ne: 'disabled' } }).select('name').lean();
    if (rows.length !== uniq.length) throw new BadRequestException('Some of those people are not in your organisation');
    return rows;
  }

  // ---------------------------------------------------------------- conversations

  private async load(eid: string, actor: AuthUser, id: string) {
    const c = await this.convs.findOne({ _id: oid(id), enterpriseId: oid(eid) });
    if (!c) throw new NotFoundException('Conversation not found');
    if (!c.memberIds.some((m) => eq(m, actor.sub))) throw new ForbiddenException('You are not in this conversation');
    return c;
  }
  private isAdmin(c: ConvDoc, userId: string) {
    return c.members.some((m) => eq(m.userId, userId) && m.role === 'admin');
  }
  private requireGroupAdmin(c: ConvDoc, actor: AuthUser) {
    if (c.kind !== 'group') throw new BadRequestException('Only groups can be changed');
    if (!this.isAdmin(c, actor.sub)) throw new ForbiddenException('Only a group admin can do this');
  }

  async direct(eid: string, actor: AuthUser, userId: string) {
    if (eq(userId, actor.sub)) throw new BadRequestException('Pick someone other than yourself');
    await this.validPeople(eid, [userId]);
    const key = [actor.sub, userId].sort().join(':');
    const existing = await this.convs.findOne({ enterpriseId: oid(eid), directKey: key });
    if (existing) return this.view(eid, actor, existing);
    try {
      const c = await this.convs.create({ enterpriseId: oid(eid), kind: 'direct', directKey: key, createdBy: oid(actor.sub), memberIds: [oid(actor.sub), oid(userId)], members: [{ userId: oid(actor.sub) }, { userId: oid(userId) }] });
      return this.view(eid, actor, c);
    } catch (e: any) {
      if (e?.code !== 11000) throw e;
      return this.view(eid, actor, (await this.convs.findOne({ enterpriseId: oid(eid), directKey: key }))!); // both opened it at once
    }
  }

  async createGroup(eid: string, actor: AuthUser, dto: { name: string; description?: string; memberIds: string[] }) {
    const others = dto.memberIds.filter((m) => !eq(m, actor.sub));
    if (!others.length) throw new BadRequestException('Add at least one other person');
    const people = await this.validPeople(eid, others);
    const c = await this.convs.create({
      enterpriseId: oid(eid), kind: 'group', name: dto.name.trim(), description: dto.description?.trim() || undefined, createdBy: oid(actor.sub),
      memberIds: [oid(actor.sub), ...people.map((p) => p._id)], members: [{ userId: oid(actor.sub), role: 'admin' }, ...people.map((p) => ({ userId: p._id }))],
    });
    await this.system(c, `${actor.name} created the group "${c.name}"`);
    this.push(c, { type: 'chat.conversation', conversationId: String(c._id) });
    return this.view(eid, actor, (await this.convs.findById(c._id))!);
  }

  async updateGroup(eid: string, actor: AuthUser, id: string, dto: { name?: string; description?: string }) {
    const c = await this.load(eid, actor, id);
    this.requireGroupAdmin(c, actor);
    const renamed = dto.name !== undefined && dto.name.trim() !== c.name;
    if (dto.name !== undefined) c.name = dto.name.trim();
    if (dto.description !== undefined) c.description = dto.description.trim() || undefined;
    await c.save();
    if (renamed) await this.system(c, `${actor.name} renamed the group to "${c.name}"`);
    this.push(c, { type: 'chat.conversation', conversationId: String(c._id) });
    return this.view(eid, actor, c);
  }

  async addMembers(eid: string, actor: AuthUser, id: string, userIds: string[]) {
    const c = await this.load(eid, actor, id);
    this.requireGroupAdmin(c, actor);
    const fresh = [...new Set(userIds)].filter((u) => !c.memberIds.some((m) => eq(m, u)));
    if (!fresh.length) throw new BadRequestException('They are already in the group');
    const people = await this.validPeople(eid, fresh);
    // new members start "read" at the moment they join, so earlier history does not count as unread
    await this.convs.updateOne({ _id: c._id }, { $push: { members: { $each: people.map((p) => ({ userId: p._id, role: 'member', joinedAt: new Date(), lastReadAt: new Date(), unread: 0, muted: false })) } }, $addToSet: { memberIds: { $each: people.map((p) => p._id) } } });
    const now = (await this.convs.findById(c._id))!;
    await this.system(now, `${actor.name} added ${people.map((p) => p.name).join(', ')}`);
    this.push(now, { type: 'chat.conversation', conversationId: String(c._id) });
    return this.view(eid, actor, now);
  }

  /** An admin removes someone, or anyone leaves. The last admin leaving hands admin to the longest-standing member. */
  async removeMember(eid: string, actor: AuthUser, id: string, userId: string) {
    const c = await this.load(eid, actor, id);
    if (c.kind !== 'group') throw new BadRequestException('You cannot leave a direct chat');
    const self = eq(userId, actor.sub);
    if (!self) this.requireGroupAdmin(c, actor);
    if (!c.memberIds.some((m) => eq(m, userId))) throw new BadRequestException('They are not in the group');
    const [who] = await this.users.find({ _id: oid(userId) }).select('name').lean();
    c.members = c.members.filter((m) => !eq(m.userId, userId)) as any;
    c.memberIds = c.memberIds.filter((m) => !eq(m, userId)) as any;
    if (c.members.length && !c.members.some((m) => m.role === 'admin')) c.members[0].role = 'admin';
    await c.save();
    await this.system(c, self ? `${who?.name ?? 'Someone'} left the group` : `${actor.name} removed ${who?.name ?? 'someone'}`);
    this.push(c, { type: 'chat.conversation', conversationId: String(c._id) }, [userId]);
    return { ok: true };
  }

  async setRole(eid: string, actor: AuthUser, id: string, userId: string, role: 'admin' | 'member') {
    const c = await this.load(eid, actor, id);
    this.requireGroupAdmin(c, actor);
    const m = c.members.find((x) => eq(x.userId, userId));
    if (!m) throw new BadRequestException('They are not in the group');
    if (role === 'member' && m.role === 'admin' && c.members.filter((x) => x.role === 'admin').length === 1) throw new BadRequestException('A group needs at least one admin');
    m.role = role;
    await c.save();
    this.push(c, { type: 'chat.conversation', conversationId: String(c._id) });
    return this.view(eid, actor, c);
  }

  async mute(eid: string, actor: AuthUser, id: string, muted: boolean) {
    const c = await this.load(eid, actor, id);
    await this.convs.updateOne({ _id: c._id }, { $set: { 'members.$[m].muted': muted } }, { arrayFilters: [{ 'm.userId': oid(actor.sub) }] });
    return { muted };
  }

  async markRead(eid: string, actor: AuthUser, id: string) {
    const c = await this.load(eid, actor, id);
    const at = new Date();
    await this.convs.updateOne({ _id: c._id }, { $set: { 'members.$[m].lastReadAt': at, 'members.$[m].unread': 0 } }, { arrayFilters: [{ 'm.userId': oid(actor.sub) }] });
    // others see "Seen"; my other tabs clear their badge
    this.push(c, { type: 'chat.read', conversationId: String(c._id), userId: actor.sub, lastReadAt: at.toISOString() });
    return { ok: true };
  }

  /** The inbox: my conversations, newest activity first, with names, last message and unread count. */
  async list(eid: string, actor: AuthUser) {
    const rows = await this.convs.find({ enterpriseId: oid(eid), memberIds: oid(actor.sub) }).sort({ lastMessageAt: -1 }).limit(300).lean();
    const people = await this.names(rows.flatMap((c) => c.memberIds), eid);
    return rows
      .filter((c) => c.kind === 'group' || c.lastMessage) // a direct chat shows once something was said in it
      .map((c) => this.summary(c, actor, people));
  }

  async unread(eid: string, actor: AuthUser) {
    const rows = await this.convs.find({ enterpriseId: oid(eid), memberIds: oid(actor.sub), members: { $elemMatch: { userId: oid(actor.sub), unread: { $gt: 0 } } } }).select('members').lean();
    let total = 0, conversations = 0, muted = 0;
    for (const c of rows) {
      const m = c.members.find((x) => eq(x.userId, actor.sub))!;
      if (m.muted) { muted += m.unread; continue; }
      total += m.unread;
      conversations += 1;
    }
    return { total, conversations, muted };
  }

  async detail(eid: string, actor: AuthUser, id: string) {
    return this.view(eid, actor, await this.load(eid, actor, id));
  }

  private async names(ids: Array<Types.ObjectId | string>, eid?: string) {
    const rows = await this.users.find({ _id: { $in: [...new Set(ids.map(String))].map(oid) } }).select('name designation status').lean();
    const online = eid ? await this.realtime.online(eid, rows.map((u) => u._id)) : new Set<string>();
    return new Map(rows.map((u) => [String(u._id), { id: String(u._id), name: u.name, designation: u.designation ?? null, active: u.status !== 'disabled', online: online.has(String(u._id)) }]));
  }

  private summary(c: any, actor: AuthUser, people: Map<string, any>) {
    const me = c.members.find((m: any) => eq(m.userId, actor.sub));
    const other = c.kind === 'direct' ? people.get(String(c.memberIds.find((m: any) => !eq(m, actor.sub)))) ?? null : null;
    return {
      id: String(c._id), kind: c.kind, name: c.kind === 'group' ? c.name : other?.name ?? 'Former member', other, memberCount: c.memberIds.length,
      lastMessage: c.lastMessage ? { ...c.lastMessage, id: String(c.lastMessage.id), mine: !!c.lastMessage.senderId && eq(c.lastMessage.senderId, actor.sub) } : null,
      lastMessageAt: c.lastMessageAt, unread: me?.unread ?? 0, muted: !!me?.muted, admin: me?.role === 'admin',
    };
  }

  private async view(eid: string, actor: AuthUser, doc: any) {
    const c = typeof doc.toObject === 'function' ? doc.toObject() : doc;
    const people = await this.names(c.members.map((m: any) => m.userId), eid);
    return {
      ...this.summary(c, actor, people), description: c.description ?? null, createdAt: c.createdAt,
      members: c.members.map((m: any) => ({ ...(people.get(String(m.userId)) ?? { id: String(m.userId), name: 'Former member', designation: null, active: false, online: false }), role: m.role, joinedAt: m.joinedAt, lastReadAt: m.lastReadAt })),
    };
  }

  // ---------------------------------------------------------------- messages

  private out(m: any, actor: AuthUser) {
    const deleted = !!m.deletedAt;
    return {
      id: String(m._id), conversationId: String(m.conversationId), kind: m.kind, senderId: m.senderId ? String(m.senderId) : null, senderName: m.senderName ?? null,
      mine: !!m.senderId && eq(m.senderId, actor.sub), text: deleted ? '' : m.text, attachments: deleted ? [] : m.attachments ?? [],
      replyTo: deleted || !m.replyTo ? null : { ...m.replyTo, id: String(m.replyTo.id) }, mentions: (m.mentions ?? []).map(String),
      reactions: deleted ? [] : (m.reactions ?? []).filter((r: any) => r.userIds.length).map((r: any) => ({ emoji: r.emoji, count: r.userIds.length, mine: r.userIds.some((u: any) => eq(u, actor.sub)), userIds: r.userIds.map(String) })),
      createdAt: m.createdAt, editedAt: m.editedAt ?? null, deleted,
    };
  }

  /**
   * Latest page (no params), an older page (`before`), or a poll (`since`: everything created or changed after that
   * server time - new messages, edits, reactions, deletions). Always returns the members' read marks and the server time.
   */
  async messages(eid: string, actor: AuthUser, id: string, q: { before?: string; since?: string; limit?: number }) {
    const c = await this.load(eid, actor, id);
    const limit = Math.min(q.limit ?? 50, 100);
    const serverTime = new Date();
    let rows: any[];
    let hasMore = false;
    if (q.since) {
      rows = await this.msgs.find({ conversationId: c._id, updatedAt: { $gt: new Date(new Date(q.since).getTime() - OVERLAP_MS) } }).sort({ _id: 1 }).limit(500).lean();
    } else {
      const filter: any = { conversationId: c._id };
      if (q.before) filter._id = { $lt: oid(q.before) };
      rows = await this.msgs.find(filter).sort({ _id: -1 }).limit(limit + 1).lean();
      hasMore = rows.length > limit;
      rows = rows.slice(0, limit).reverse();
    }
    return { messages: rows.map((m) => this.out(m, actor)), hasMore, serverTime, reads: c.members.map((m) => ({ userId: String(m.userId), lastReadAt: m.lastReadAt })) };
  }

  async send(eid: string, actor: AuthUser, id: string, dto: { text?: string; attachments?: any[]; replyToId?: string; mentions?: string[] }) {
    const c = await this.load(eid, actor, id);
    const text = (dto.text ?? '').replace(/\s+$/, '');
    const attachments = dto.attachments ?? [];
    if (!text.trim() && !attachments.length) throw new BadRequestException('Write a message or attach a file');
    if (attachments.some((a) => !a.key.startsWith(`${eid}/`) || a.key.includes('..'))) throw new BadRequestException('Attachments must be uploaded to your organisation first');
    let replyTo = null;
    if (dto.replyToId) {
      const r = await this.msgs.findOne({ _id: oid(dto.replyToId), conversationId: c._id }).lean();
      if (!r) throw new BadRequestException('The message you replied to is not in this conversation');
      replyTo = { id: r._id, senderName: r.senderName, text: r.deletedAt ? 'Message deleted' : preview(r.text, r.attachments?.length ?? 0) };
    }
    const mentions = [...new Set(dto.mentions ?? [])].filter((u) => !eq(u, actor.sub) && c.memberIds.some((m) => eq(m, u)));
    const m = await this.msgs.create({ enterpriseId: c.enterpriseId, conversationId: c._id, senderId: oid(actor.sub), senderName: actor.name, kind: 'text', text, attachments, replyTo, mentions: mentions.map(oid) });
    await this.touch(c, m, actor.sub);
    this.push(c, { type: 'chat.message', conversationId: String(c._id), message: this.out(m.toObject(), actor) });
    // Web Push for browsers without the app open: everyone else who has not muted the chat or turned chat alerts off.
    // People mentioned get the mention notification instead (same tag, so one alert).
    const quiet = new Set(c.members.filter((x) => x.muted).map((x) => String(x.userId)));
    const to = c.memberIds.map(String).filter((u) => u !== actor.sub && !quiet.has(u) && !mentions.includes(u));
    if (to.length && this.webPush.enabled) {
      const on = await this.notifications.channelsFor(to, 'chat');
      this.webPush.send(eid, to.filter((u) => on(u).push), { title: c.kind === 'group' ? `${actor.name} in ${c.name}` : actor.name ?? 'New message', body: preview(text, attachments.length) || 'Sent a file', url: `/chat/${c._id}`, tag: `chat-${c._id}` });
    }
    // a mention reaches people even if they muted the conversation
    if (mentions.length) {
      await this.notifications.notify(eid, mentions, { type: 'chat.mention', title: `${actor.name} mentioned you${c.kind === 'group' ? ` in ${c.name}` : ''}`, body: preview(text, attachments.length), link: `/chat/${c._id}` });
    }
    return this.out(m.toObject(), actor);
  }

  /** New last message, one more unread for everyone else, and the sender has read up to now. */
  private async touch(c: ConvDoc, m: any, senderId: string | null) {
    const set: any = { lastMessage: { id: m._id, text: preview(m.text, m.attachments?.length ?? 0), senderId: m.senderId ?? null, senderName: m.senderName, at: m.createdAt }, lastMessageAt: m.createdAt };
    if (!senderId) {
      await this.convs.updateOne({ _id: c._id }, { $set: set });
      return;
    }
    await this.convs.updateOne(
      { _id: c._id },
      { $set: { ...set, 'members.$[s].lastReadAt': m.createdAt, 'members.$[s].unread': 0 }, $inc: { 'members.$[o].unread': 1 } },
      { arrayFilters: [{ 's.userId': oid(senderId) }, { 'o.userId': { $ne: oid(senderId) } }] },
    );
  }

  private async system(c: ConvDoc, text: string) {
    const m = await this.msgs.create({ enterpriseId: c.enterpriseId, conversationId: c._id, kind: 'system', text });
    await this.touch(c, m, null);
    this.push(c, { type: 'chat.message', conversationId: String(c._id), message: this.out(m.toObject(), { sub: '' } as AuthUser) });
  }

  private async own(eid: string, actor: AuthUser, messageId: string) {
    const m = await this.msgs.findOne({ _id: oid(messageId), enterpriseId: oid(eid) });
    if (!m) throw new NotFoundException('Message not found');
    const c = await this.load(eid, actor, String(m.conversationId));
    return { m, c };
  }

  /** An edited / deleted / reacted message goes out to everyone; the browser works out "mine" for itself. */
  private changed(c: { enterpriseId: Types.ObjectId; memberIds: Types.ObjectId[] }, m: any, actor: AuthUser) {
    const out = this.out(m.toObject(), actor);
    this.push(c, { type: 'chat.message', conversationId: String(m.conversationId), message: out });
    return out;
  }

  async edit(eid: string, actor: AuthUser, messageId: string, text: string) {
    const { m, c } = await this.own(eid, actor, messageId);
    if (!m.senderId || !eq(m.senderId, actor.sub)) throw new ForbiddenException('You can only edit your own messages');
    if (m.deletedAt) throw new BadRequestException('This message was deleted');
    m.text = text.replace(/\s+$/, '');
    m.editedAt = new Date();
    await m.save();
    if (c.lastMessage && eq(c.lastMessage.id, m._id)) await this.convs.updateOne({ _id: c._id }, { $set: { 'lastMessage.text': preview(m.text, m.attachments.length) } });
    return this.changed(c, m, actor);
  }

  /** The sender deletes their message; a group admin can remove anyone's. The message stays as "deleted". */
  async remove(eid: string, actor: AuthUser, messageId: string) {
    const { m, c } = await this.own(eid, actor, messageId);
    const mine = !!m.senderId && eq(m.senderId, actor.sub);
    if (!mine && !(c.kind === 'group' && this.isAdmin(c, actor.sub))) throw new ForbiddenException('You can only delete your own messages');
    if (m.kind === 'system') throw new BadRequestException('System messages cannot be deleted');
    m.deletedAt = new Date();
    m.text = '';
    m.attachments = [] as any;
    m.reactions = [] as any;
    await m.save();
    if (c.lastMessage && eq(c.lastMessage.id, m._id)) await this.convs.updateOne({ _id: c._id }, { $set: { 'lastMessage.text': 'Message deleted' } });
    return this.changed(c, m, actor);
  }

  async react(eid: string, actor: AuthUser, messageId: string, emoji: string) {
    const { m, c } = await this.own(eid, actor, messageId);
    if (m.deletedAt || m.kind === 'system') throw new BadRequestException('You cannot react to this message');
    const r = m.reactions.find((x) => x.emoji === emoji);
    if (!r) m.reactions.push({ emoji, userIds: [oid(actor.sub)] } as any);
    else if (r.userIds.some((u) => eq(u, actor.sub))) r.userIds = r.userIds.filter((u) => !eq(u, actor.sub)) as any;
    else r.userIds.push(oid(actor.sub));
    m.reactions = m.reactions.filter((x) => x.userIds.length) as any;
    m.markModified('reactions');
    await m.save();
    return this.changed(c, m, actor);
  }

  /** Messages in my conversations containing the text. */
  async search(eid: string, actor: AuthUser, q: string) {
    if (!q?.trim() || q.trim().length < 2) return [];
    const mine = await this.convs.find({ enterpriseId: oid(eid), memberIds: oid(actor.sub) }).lean();
    const byId = new Map(mine.map((c) => [String(c._id), c]));
    const rows = await this.msgs.find({ conversationId: { $in: mine.map((c) => c._id) }, kind: 'text', deletedAt: { $exists: false }, text: new RegExp(escapeRegex(q.trim()), 'i') }).sort({ _id: -1 }).limit(40).lean();
    const people = await this.names(mine.filter((c) => c.kind === 'direct').flatMap((c) => c.memberIds));
    return rows.map((m) => ({ ...this.out(m, actor), conversation: this.summary(byId.get(String(m.conversationId)), actor, people) }));
  }
}
