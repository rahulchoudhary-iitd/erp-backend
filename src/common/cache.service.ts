import { Inject, Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import Redis from 'ioredis';
import { Env, ENV } from '../config/env';

/**
 * Small cache + counter abstraction. Redis is OPTIONAL: when REDIS_URL is empty the same API is served from
 * process memory, which is correct for a single API instance. Run Redis when you scale to several instances so
 * permission-cache invalidation and rate limits are shared.
 */
@Injectable()
export class CacheService implements OnModuleDestroy {
  private readonly log = new Logger('Cache');
  private redis: Redis | null = null;
  private mem = new Map<string, { v: string; exp: number }>();

  constructor(@Inject(ENV) env: Env) {
    if (env.redisUrl) {
      this.redis = new Redis(env.redisUrl, { lazyConnect: false, maxRetriesPerRequest: 2 });
      this.redis.on('error', (e) => this.log.warn(`redis error: ${e.message}`));
    } else {
      this.log.log('REDIS_URL not set - using in-memory cache');
    }
  }

  get usingRedis() {
    return !!this.redis;
  }

  async get<T>(key: string): Promise<T | null> {
    try {
      if (this.redis) {
        const v = await this.redis.get(key);
        return v ? (JSON.parse(v) as T) : null;
      }
    } catch (e: any) {
      this.log.warn(`get failed: ${e.message}`);
      return null;
    }
    const hit = this.mem.get(key);
    if (!hit) return null;
    if (hit.exp < Date.now()) {
      this.mem.delete(key);
      return null;
    }
    return JSON.parse(hit.v) as T;
  }

  async set(key: string, value: unknown, ttlSeconds: number): Promise<void> {
    const v = JSON.stringify(value);
    try {
      if (this.redis) return void (await this.redis.set(key, v, 'EX', ttlSeconds));
    } catch (e: any) {
      this.log.warn(`set failed: ${e.message}`);
      return;
    }
    this.mem.set(key, { v, exp: Date.now() + ttlSeconds * 1000 });
    if (this.mem.size > 5000) this.sweep();
  }

  async del(...keys: string[]): Promise<void> {
    try {
      if (this.redis) return void (await this.redis.del(...keys));
    } catch (e: any) {
      this.log.warn(`del failed: ${e.message}`);
    }
    keys.forEach((k) => this.mem.delete(k));
  }

  async delPrefix(prefix: string): Promise<void> {
    if (this.redis) {
      try {
        const stream = this.redis.scanStream({ match: `${prefix}*`, count: 200 });
        for await (const keys of stream) if (keys.length) await this.redis.del(...keys);
      } catch (e: any) {
        this.log.warn(`delPrefix failed: ${e.message}`);
      }
      return;
    }
    for (const k of [...this.mem.keys()]) if (k.startsWith(prefix)) this.mem.delete(k);
  }

  /** Fixed-window counter used for rate limiting. Returns the new count. */
  async incr(key: string, windowSeconds: number): Promise<number> {
    try {
      if (this.redis) {
        const n = await this.redis.incr(key);
        if (n === 1) await this.redis.expire(key, windowSeconds);
        return n;
      }
    } catch (e: any) {
      this.log.warn(`incr failed: ${e.message}`);
      return 0;
    }
    const hit = this.mem.get(key);
    if (!hit || hit.exp < Date.now()) {
      this.mem.set(key, { v: '1', exp: Date.now() + windowSeconds * 1000 });
      return 1;
    }
    const n = Number(hit.v) + 1;
    hit.v = String(n);
    return n;
  }

  async wrap<T>(key: string, ttl: number, fn: () => Promise<T>): Promise<T> {
    const hit = await this.get<T>(key);
    if (hit !== null) return hit;
    const v = await fn();
    await this.set(key, v, ttl);
    return v;
  }

  private sweep() {
    const now = Date.now();
    for (const [k, v] of this.mem) if (v.exp < now) this.mem.delete(k);
  }

  async onModuleDestroy() {
    await this.redis?.quit().catch(() => undefined);
  }
}
