import { Injectable, Logger } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import webpush from 'web-push';
import { track } from '../common/background';
import { oid } from '../common/db/objectid';
import { PushSubscription } from './prefs.schema';

export interface PushPayload {
  title: string;
  body?: string;
  /** in-app route opened by a click */
  url?: string;
  /** notifications with the same tag replace each other (grouping happens in the service worker) */
  tag: string;
  /** shown when several arrive together, e.g. "3 new Site execution notifications" */
  group?: string;
}
type Sender = (sub: { endpoint: string; keys: { p256dh: string; auth: string } }, payload: string) => Promise<'ok' | 'gone'>;

/**
 * Web Push: the browser's own push service (Google, Mozilla, Apple) shows notifications even when no tab of the app
 * is open. Needs VAPID keys (VAPID_PUBLIC_KEY / VAPID_PRIVATE_KEY); without them it is off and only open tabs alert.
 */
@Injectable()
export class WebPushService {
  private readonly log = new Logger('WebPush');
  readonly publicKey = process.env.VAPID_PUBLIC_KEY || '';
  private sender: Sender | null = null;

  constructor(@InjectModel(PushSubscription.name) private readonly subs: Model<PushSubscription>) {
    const priv = process.env.VAPID_PRIVATE_KEY;
    if (this.publicKey && priv) {
      webpush.setVapidDetails(process.env.VAPID_SUBJECT || 'mailto:spineinfratech0@gmail.com', this.publicKey, priv);
      this.sender = async (sub, payload) => {
        try {
          await webpush.sendNotification(sub, payload, { TTL: 6 * 3600, urgency: 'high' });
          return 'ok';
        } catch (e: any) {
          if (e?.statusCode === 404 || e?.statusCode === 410) return 'gone';
          throw e;
        }
      };
    }
  }

  /** tests plug in their own delivery */
  setSender(s: Sender | null) {
    this.sender = s;
  }
  get enabled() {
    return !!this.sender;
  }

  async subscribe(eid: string, userId: string, sub: { endpoint: string; keys: { p256dh: string; auth: string } }, userAgent?: string) {
    // the same browser signing in as someone else takes the subscription over
    await this.subs.updateOne({ endpoint: sub.endpoint }, { $set: { enterpriseId: oid(eid), userId: oid(userId), keys: sub.keys, userAgent } }, { upsert: true });
    return { ok: true };
  }
  async unsubscribe(userId: string, endpoint: string) {
    await this.subs.deleteOne({ endpoint, userId: oid(userId) });
    return { ok: true };
  }

  /** Background: never delays or fails the request that caused it. Dead subscriptions are removed. */
  send(eid: string | Types.ObjectId, userIds: Array<string | Types.ObjectId>, payload: PushPayload) {
    if (!this.sender || !userIds.length) return;
    track(this.deliver(eid, userIds.map(String), payload).catch((e) => this.log.warn(`push failed: ${e.message}`)));
  }

  private async deliver(eid: string | Types.ObjectId, userIds: string[], payload: PushPayload) {
    const rows = await this.subs.find({ enterpriseId: oid(eid), userId: { $in: userIds.map(oid) } }).lean();
    const data = JSON.stringify(payload);
    const gone: string[] = [];
    await Promise.all(rows.map(async (r) => {
      const res = await this.sender!({ endpoint: r.endpoint, keys: r.keys }, data).catch((e) => { this.log.warn(`push to ${new URL(r.endpoint).host} failed: ${e.message}`); return 'ok' as const; });
      if (res === 'gone') gone.push(r.endpoint);
    }));
    if (gone.length) await this.subs.deleteMany({ endpoint: { $in: gone } });
    if (rows.length) await this.subs.updateMany({ _id: { $in: rows.map((r) => r._id) }, endpoint: { $nin: gone } }, { $set: { lastSentAt: new Date() } });
  }
}
