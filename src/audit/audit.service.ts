import { Injectable, Logger } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { track } from '../common/background';
import { AuthUser } from '../common/decorators';
import { oid } from '../common/db/objectid';
import { AuditLog } from './audit.schema';

@Injectable()
export class AuditService {
  private readonly log = new Logger('Audit');
  constructor(@InjectModel(AuditLog.name) private readonly model: Model<AuditLog>) {}

  /** Fire-and-forget: auditing must never fail the request. */
  record(actor: AuthUser | null, action: string, entityType: string, entityId?: string | Types.ObjectId, meta?: Record<string, unknown>) {
    track(
      this.model
        .create({
          enterpriseId: actor?.eid ? oid(actor.eid) : undefined,
          actorId: actor?.sub ? oid(actor.sub) : undefined,
          actorName: actor?.name,
          action,
          entityType,
          entityId: entityId ? String(entityId) : undefined,
          meta,
        })
        .catch((e) => this.log.warn(`audit write failed: ${e.message}`)),
    );
  }

  async list(eid: string, q: { entityType?: string; entityId?: string; actorId?: string; page?: number; limit?: number }) {
    const filter: any = { enterpriseId: oid(eid) };
    if (q.entityType) filter.entityType = q.entityType;
    if (q.entityId) filter.entityId = q.entityId;
    if (q.actorId) filter.actorId = oid(q.actorId);
    const page = q.page || 1;
    const limit = q.limit || 50;
    const [items, total] = await Promise.all([
      this.model.find(filter).sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit).lean(),
      this.model.countDocuments(filter),
    ]);
    return { items: items.map((i: any) => ({ ...i, id: String(i._id), _id: undefined })), total, page, limit };
  }
}
