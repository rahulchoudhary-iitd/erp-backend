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
    private readonly mail: MailService,
    private readonly realtime: RealtimeService,
  ) {}

  async notify(eid: string | Types.ObjectId, userIds: Array<string | Types.ObjectId | null | undefined>, n: NotifyInput) {
    const ids = [...new Set(userIds.filter(Boolean).map(String))];
    if (!ids.length) return;
    await this.model.insertMany(
      ids.map((u) => ({ enterpriseId: oid(eid), userId: oid(u), type: n.type, title: n.title, body: n.body, link: n.link })),
    );
    // open tabs update the bell straight away (and may show the browser notification)
    this.realtime.toUsers(eid, ids, { type: 'notification', notification: { type: n.type, title: n.title, body: n.body ?? null, link: n.link ?? null } });
    if (n.email) {
      const people = await this.users.find({ _id: { $in: ids.map(oid) }, status: 'active' }).select('email').lean();
      const emails = people.map((p: any) => p.email);
      if (emails.length) void track(this.mail.send(emails, n.title, this.mail.layout(n.title, n.body ?? '')));
    }
  }

  /** Notify every active user whose role grants `permission` (system admin roles always qualify when the module is on). */
  async notifyPermission(eid: string | Types.ObjectId, permission: string, n: NotifyInput, exceptUserId?: string) {
    const roles = await this.roles.find({ enterpriseId: oid(eid), $or: [{ permissions: permission }, { isSystem: true }] }).select('_id').lean();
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
