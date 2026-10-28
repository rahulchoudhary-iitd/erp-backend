import { ApiGatewayManagementApiClient, GoneException, PostToConnectionCommand } from '@aws-sdk/client-apigatewaymanagementapi';
import { Injectable, Logger } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { AuthContextService } from '../auth/auth-context.service';
import { track } from '../common/background';
import { oid } from '../common/db/objectid';
import { WsConnection } from './realtime.schemas';

export interface RealtimeEvent { type: string; [k: string]: unknown }
export interface Client { connectionId: string; userId: string; enterpriseId: string; name?: string }
/** Delivers one frame to one connection; returns false when the connection no longer exists. */
export type Transport = (connectionId: string, data: string) => Promise<boolean>;
type ClientHandler = (client: Client, body: any) => Promise<void>;

/** a connection that has not pinged for this long is treated as gone (browsers ping every few minutes) */
const STALE_MS = 15 * 60_000;
/** API Gateway closes every WebSocket after 2 hours, so a record never needs to live longer */
const MAX_AGE_MS = 2.5 * 3600_000;

/**
 * Real-time push to browsers over the API Gateway WebSocket API. API Gateway holds the connections; this service
 * records who is connected (Mongo, so every Lambda container sees the same list) and posts events to them through the
 * management endpoint. Without WS_ENDPOINT (local development, tests) pushing is a no-op and the web app keeps polling.
 */
@Injectable()
export class RealtimeService {
  private readonly log = new Logger('Realtime');
  private readonly handlers = new Map<string, ClientHandler>();
  private transport: Transport | null = null;
  readonly publicUrl = process.env.WS_PUBLIC_URL || '';

  constructor(
    @InjectModel(WsConnection.name) private readonly conns: Model<WsConnection>,
    private readonly jwt: JwtService,
    private readonly ctx: AuthContextService,
  ) {
    const endpoint = process.env.WS_ENDPOINT;
    if (endpoint) {
      const client = new ApiGatewayManagementApiClient({ endpoint });
      this.transport = async (connectionId, data) => {
        try {
          await client.send(new PostToConnectionCommand({ ConnectionId: connectionId, Data: Buffer.from(data) }));
          return true;
        } catch (e) {
          if (e instanceof GoneException || (e as any)?.$metadata?.httpStatusCode === 410) return false;
          throw e;
        }
      };
    }
  }

  /** Tests (and a future local socket server) plug in their own delivery. */
  setTransport(t: Transport | null) {
    this.transport = t;
  }
  get enabled() {
    return !!this.transport;
  }

  /** Feature modules handle browser messages by action ("typing", ...). */
  on(action: string, handler: ClientHandler) {
    this.handlers.set(action, handler);
  }

  // ---------------------------------------------------------------- connection lifecycle (called from lambda.ts)

  /** $connect: the browser passes its access token; only active users of an enterprise may connect. */
  async connect(connectionId: string, token?: string | null) {
    if (!token) return false;
    let payload: any;
    try {
      payload = await this.jwt.verifyAsync(token);
    } catch {
      return false;
    }
    if (payload.kind !== 'user' || !payload.eid) return false;
    const c = await this.ctx.load(payload.eid, payload.sub);
    if (!c) return false;
    const now = new Date();
    await this.conns.updateOne(
      { connectionId },
      { $set: { connectionId, userId: oid(payload.sub), enterpriseId: oid(c.eid), name: c.name, connectedAt: now, lastSeenAt: now, expireAt: new Date(now.getTime() + MAX_AGE_MS) } },
      { upsert: true },
    );
    return true;
  }

  async disconnect(connectionId: string) {
    await this.conns.deleteOne({ connectionId });
  }

  /** A frame from the browser: {"action":"ping"} keeps the connection marked live; other actions go to their handler. */
  async message(connectionId: string, raw?: string | null) {
    const c = await this.conns.findOneAndUpdate({ connectionId }, { $set: { lastSeenAt: new Date() } }, { new: true }).lean();
    if (!c) return;
    let body: any;
    try {
      body = JSON.parse(raw || '{}');
    } catch {
      return;
    }
    if (!body?.action || body.action === 'ping') return;
    const h = this.handlers.get(String(body.action));
    if (!h) return;
    await h({ connectionId, userId: String(c.userId), enterpriseId: String(c.enterpriseId), name: c.name }, body).catch((e) => this.log.warn(`${body.action} failed: ${e.message}`));
  }

  // ---------------------------------------------------------------- pushing

  /**
   * Send an event to every open connection of these people (all their tabs and devices). Runs in the background, so it
   * never fails or slows the request that caused it; lambda.ts waits for it before the container is frozen.
   */
  toUsers(eid: string | Types.ObjectId, userIds: Array<string | Types.ObjectId | null | undefined>, event: RealtimeEvent, opts: { exceptConnection?: string } = {}) {
    if (!this.transport) return;
    const ids = [...new Set(userIds.filter(Boolean).map(String))];
    if (!ids.length) return;
    track(this.deliver(eid, ids, event, opts.exceptConnection).catch((e) => this.log.warn(`push failed: ${e.message}`)));
  }

  private async deliver(eid: string | Types.ObjectId, userIds: string[], event: RealtimeEvent, except?: string) {
    const rows = await this.conns.find({ enterpriseId: oid(eid), userId: { $in: userIds.map(oid) }, lastSeenAt: { $gt: new Date(Date.now() - STALE_MS) } }).select('connectionId').lean();
    const data = JSON.stringify(event);
    const gone: string[] = [];
    await Promise.all(rows.filter((r) => r.connectionId !== except).map(async (r) => {
      const ok = await this.transport!(r.connectionId, data).catch((e) => {
        this.log.warn(`post to ${r.connectionId} failed: ${e.message}`);
        return true;
      });
      if (!ok) gone.push(r.connectionId);
    }));
    if (gone.length) await this.conns.deleteMany({ connectionId: { $in: gone } });
  }

  /** Which of these people have a live connection right now. */
  async online(eid: string | Types.ObjectId, userIds: Array<string | Types.ObjectId>): Promise<Set<string>> {
    if (!userIds.length) return new Set();
    const rows = await this.conns.find({ enterpriseId: oid(eid), userId: { $in: userIds.map((u) => oid(u)) }, lastSeenAt: { $gt: new Date(Date.now() - STALE_MS) } }).select('userId').lean();
    return new Set(rows.map((r) => String(r.userId)));
  }
}
