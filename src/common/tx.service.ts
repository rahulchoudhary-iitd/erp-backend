import { Injectable, Logger } from '@nestjs/common';
import { InjectConnection } from '@nestjs/mongoose';
import { ClientSession, Connection } from 'mongoose';

/**
 * Runs `fn` inside a MongoDB transaction when the deployment supports it (replica set / sharded cluster) and
 * degrades to a plain call on a standalone mongod (local dev). Every service that moves stock or money goes
 * through this so behaviour is atomic in production.
 */
@Injectable()
export class TxService {
  private readonly log = new Logger('Tx');
  private supported: boolean | null = null;

  constructor(@InjectConnection() private readonly conn: Connection) {}

  async run<T>(fn: (session: ClientSession | undefined) => Promise<T>): Promise<T> {
    if (this.supported === false) return fn(undefined);
    const session = await this.conn.startSession();
    try {
      let result!: T;
      await session.withTransaction(async () => {
        result = await fn(session);
      });
      this.supported = true;
      return result;
    } catch (e: any) {
      if (this.supported === null && /replica set|Transaction numbers/i.test(String(e?.message))) {
        this.log.warn('Transactions unavailable (standalone MongoDB) - running without them. Use a replica set in production.');
        this.supported = false;
        return fn(undefined);
      }
      throw e;
    } finally {
      await session.endSession();
    }
  }
}
