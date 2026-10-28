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

  async subscribe(eid: string, userId: string, sub: { endpoint: string; keys: { p256dh: string; auth: string } }, userAgent?: string, replaces?: string) {
    // the same browser signing in as someone else takes the subscription over
    await this.subs.updateOne({ endpoint: sub.endpoint }, { $set: { enterpriseId: oid(eid), userId: oid(userId), keys: sub.keys, userAgent } }, { upsert: true });
    // this browser's previous registration is dead once it has a new one
    if (replaces && replaces !== sub.endpoint) await this.subs.deleteOne({ endpoint: replaces, enterpriseId: oid(eid) });
    return { ok: true };
  }

  /** Push straight to one of my browsers and report what its push service answered (Notification settings' test). */
  async test(eid: string, userId: string, endpoint: string, delaySeconds = 0) {
    const s = await this.subs.findOne({ endpoint, userId: oid(userId), enterpriseId: oid(eid) }).lean();
    if (!s) return { result: 'not_registered' as const, message: 'This browser is not registered for push - turn alerts off and on again' };
    if (!this.sender) return { result: 'off' as const, message: 'Push is not set up on the server' };
    if (delaySeconds) await new Promise((r) => setTimeout(r, delaySeconds * 1000));
    try {
      const res = await this.sender({ endpoint: s.endpoint, keys: s.keys }, JSON.stringify({ title: 'Test notification', body: 'Alerts reach this browser, even with the app closed.', url: '/?push-test=1', tag: 'push-test' }));
      if (res === 'gone') {
        await this.subs.deleteOne({ endpoint });
        return { result: 'gone' as const, message: 'The browser no longer accepts this registration - reload the page to register again' };
      }
      await this.subs.updateOne({ _id: s._id }, { $set: { lastSentAt: new Date() } });
      return { result: 'sent' as const, message: `Accepted by ${new URL(s.endpoint).host}` };
    } catch (e: any) {
      return { result: 'error' as const, message: e?.message ?? String(e) };
    }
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
