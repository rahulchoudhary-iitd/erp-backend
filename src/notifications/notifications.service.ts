import { Injectable } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { track } from '../common/background';
import { oid } from '../common/db/objectid';
import { MailService } from '../common/mail.service';
import { Notification } from './notification.schema';
import { Role, User } from '../org/org.schemas';
import { MODULE_MAP } from '../platform/modules.catalog';
import { RealtimeService } from '../realtime/realtime.service';
import { CATEGORIES, categoryLabel, categoryOf } from './categories';
import { NotificationPrefs } from './prefs.schema';
import { WebPushService } from './push.service';

export interface NotifyInput {
  type: string;
  title: string;
  body?: string;
  link?: string;
  /** also send an e-mail copy */
  email?: boolean;
}

@Injectable()
export class NotificationsService {
  constructor(
    @InjectModel(Notification.name) private readonly model: Model<Notification>,
    @InjectModel(User.name) private readonly users: Model<User>,
    @InjectModel(Role.name) private readonly roles: Model<Role>,
    @InjectModel(NotificationPrefs.name) private readonly prefs: Model<NotificationPrefs>,
    private readonly mail: MailService,
    private readonly realtime: RealtimeService,
    private readonly push: WebPushService,
  ) {}

  // ---------------------------------------------------------------- preferences

  /** Per person and area, whether a channel is on (alerts default on; e-mail defaults to what the system sends). */
  async channelsFor(userIds: string[], category: string) {
    const rows = await this.prefs.find({ userId: { $in: userIds.map(oid) } }).select('userId channels').lean();
    const by = new Map(rows.map((r) => [String(r.userId), r.channels?.[category] ?? {}]));
    return (userId: string) => ({ push: by.get(userId)?.push !== false, email: by.get(userId)?.email !== false });
  }

  async getPrefs(eid: string, userId: string, modules: Set<string>) {
    const row = await this.prefs.findOne({ userId: oid(userId) }).lean();
    return {
      push: { available: this.push.enabled, publicKey: this.push.publicKey || null },
      categories: CATEGORIES.filter((c) => !c.module || modules.has(c.module)).map((c) => ({
        key: c.key, label: c.label, description: c.description,
        push: row?.channels?.[c.key]?.push !== false, email: row?.channels?.[c.key]?.email !== false,
      })),
    };
  }

  async savePrefs(eid: string, userId: string, modules: Set<string>, channels: Record<string, { push?: boolean; email?: boolean }>) {
    const allowed = new Set(CATEGORIES.map((c) => c.key));
    const set: Record<string, boolean> = {};
    for (const [k, v] of Object.entries(channels ?? {})) {
      if (!allowed.has(k)) continue;
      if (typeof v?.push === 'boolean') set[`channels.${k}.push`] = v.push;
      if (typeof v?.email === 'boolean') set[`channels.${k}.email`] = v.email;
    }
    await this.prefs.updateOne({ userId: oid(userId) }, { $set: { enterpriseId: oid(eid), ...set } }, { upsert: true });
    return this.getPrefs(eid, userId, modules);
  }

  async notify(eid: string | Types.ObjectId, userIds: Array<string | Types.ObjectId | null | undefined>, n: NotifyInput) {
    const ids = [...new Set(userIds.filter(Boolean).map(String))];
    if (!ids.length) return;
    await this.model.insertMany(
      ids.map((u) => ({ enterpriseId: oid(eid), userId: oid(u), type: n.type, title: n.title, body: n.body, link: n.link })),
    );
    const category = categoryOf(n.type);
    const on = await this.channelsFor(ids, category);
    const alerted = ids.filter((u) => on(u).push);
    const quiet = ids.filter((u) => !on(u).push);
    // open tabs update the bell straight away; "alert" says whether this person wants a desktop alert for the area
    const note = { type: n.type, title: n.title, body: n.body ?? null, link: n.link ?? null, category };
    this.realtime.toUsers(eid, alerted, { type: 'notification', alert: true, notification: note });
    this.realtime.toUsers(eid, quiet, { type: 'notification', alert: false, notification: note });
    // Web Push reaches browsers with no tab open; the service worker stays quiet while the app is in focus.
    // A mention shares its chat's tag, so it replaces the chat message alert instead of adding a second one.
    const chatLink = n.link?.match(/^\/chat\/([0-9a-f]{24})/)?.[1];
    this.push.send(eid, alerted, { title: n.title, body: n.body, url: n.link, tag: chatLink ? `chat-${chatLink}` : `notif-${category}`, group: chatLink ? undefined : categoryLabel(category) });
    const mailTo = ids.filter((u) => on(u).email);
    if (n.email && mailTo.length) {
      const people = await this.users.find({ _id: { $in: mailTo.map(oid) }, status: 'active' }).select('email').lean();
      const emails = people.map((p: any) => p.email);
      if (emails.length) void track(this.mail.send(emails, n.title, this.mail.layout(n.title, n.body ?? '')));
    }
  }

  /** Notify every active user whose role grants `permission` (system admin roles always qualify when the module is on). */
  async notifyPermission(eid: string | Types.ObjectId, permission: string | string[], n: NotifyInput, exceptUserId?: string) {
    const roles = await this.roles.find({ enterpriseId: oid(eid), $or: [{ permissions: { $in: [permission].flat() } }, { isSystem: true }] }).select('_id').lean();
    const people = await this.users
      .find({ enterpriseId: oid(eid), status: 'active', roleId: { $in: roles.map((r) => r._id) } })
      .select('_id')
      .lean();
    await this.notify(eid, people.map((p) => p._id).filter((id) => String(id) !== exceptUserId), n);
  }

  async list(userId: string, opts: { unreadOnly?: boolean; page?: number; limit?: number }) {
    const filter: any = { userId: oid(userId) };
    if (opts.unreadOnly) filter.readAt = null;
    const page = opts.page || 1;
    const limit = opts.limit || 30;
    const [items, total, unread] = await Promise.all([
      this.model.find(filter).sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit),
      this.model.countDocuments(filter),
      this.model.countDocuments({ userId: oid(userId), readAt: null }),
    ]);
    return { items, total, unread, page, limit };
  }

  async unreadCount(userId: string) {
    return { unread: await this.model.countDocuments({ userId: oid(userId), readAt: null }) };
  }

  async markRead(userId: string, id: string) {
    await this.model.updateOne({ _id: oid(id), userId: oid(userId), readAt: null }, { readAt: new Date() });
    return this.unreadCount(userId);
  }

  async markAllRead(userId: string) {
    await this.model.updateMany({ userId: oid(userId), readAt: null }, { readAt: new Date() });
    return { unread: 0 };
  }
}

export const moduleName = (k: string) => MODULE_MAP.get(k)?.name ?? k;
