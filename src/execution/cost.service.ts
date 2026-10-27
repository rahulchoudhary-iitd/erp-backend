import { Injectable } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { ClientSession, Model, Types } from 'mongoose';
import { AuthUser } from '../common/decorators';
import { oid } from '../common/db/objectid';
import { r2, r4 } from '../common/utils/num';
import { BoqKind, ExecCostEntry } from './execution.schemas';

export interface CostLine {
  projectId: Types.ObjectId | string;
  category: BoqKind;
  source: string;
  itemId?: Types.ObjectId | null;
  description?: string;
  /** signed like the amount: + into the project, - out of it */
  qty?: number;
  unitCost?: number;
  /** signed: positive = cost to the project, negative = credit */
  amount: number;
  refType?: string;
  refId?: Types.ObjectId | string;
  refNumber?: number;
  counterparty?: string;
  note?: string;
}

/** The project cost ledger. Every booking is one append-only row; the project's real cost is their sum. */
@Injectable()
export class ExecCostService {
  constructor(@InjectModel(ExecCostEntry.name) readonly entries: Model<ExecCostEntry>) {}

  async book(eid: string | Types.ObjectId, line: CostLine, actor?: Pick<AuthUser, 'sub' | 'name'> | null, session?: ClientSession) {
    if (!line.amount && !line.qty) return;
    await this.entries.create(
      [{
        enterpriseId: oid(eid), projectId: oid(line.projectId), category: line.category, source: line.source, itemId: line.itemId ?? null, description: line.description,
        qty: r4(line.qty ?? 0), unitCost: r4(line.unitCost ?? 0), amount: r2(line.amount), refType: line.refType, refId: line.refId ? oid(line.refId) : undefined, refNumber: line.refNumber,
        counterparty: line.counterparty, note: line.note, by: actor?.sub ? oid(actor.sub) : undefined, byName: actor?.name,
      }],
      { session },
    );
  }

  /** Real cost of a project: total, by category and by source. */
  async actual(eid: string, projectId: string | Types.ObjectId) {
    const rows = await this.entries.aggregate([
      { $match: { enterpriseId: oid(eid), projectId: oid(projectId) } },
      { $group: { _id: { category: '$category', source: '$source' }, amount: { $sum: '$amount' } } },
    ]);
    const byCategory: Record<string, number> = {};
    const bySource: Record<string, number> = {};
    let total = 0;
    for (const r of rows) {
      byCategory[r._id.category] = r2((byCategory[r._id.category] ?? 0) + r.amount);
      bySource[r._id.source] = r2((bySource[r._id.source] ?? 0) + r.amount);
      total += r.amount;
    }
    return { total: r2(total), byCategory, bySource };
  }

  /** Real material cost and net quantity per item (for BOQ-line comparisons). */
  async byItem(eid: string, projectId: string | Types.ObjectId) {
    const rows = await this.entries.aggregate([
      { $match: { enterpriseId: oid(eid), projectId: oid(projectId), itemId: { $ne: null } } },
      { $group: { _id: '$itemId', amount: { $sum: '$amount' }, qty: { $sum: '$qty' } } },
    ]);
    return new Map(rows.map((r) => [String(r._id), { amount: r2(r.amount), qty: r4(r.qty) }]));
  }

  async list(eid: string, projectId: string, q: { page?: number; limit?: number; category?: string }) {
    const filter: any = { enterpriseId: oid(eid), projectId: oid(projectId) };
    if (q.category) filter.category = q.category;
    const page = q.page ?? 1, limit = Math.min(q.limit ?? 50, 200);
    const [rows, total] = await Promise.all([this.entries.find(filter).sort({ createdAt: -1, _id: -1 }).skip((page - 1) * limit).limit(limit).lean(), this.entries.countDocuments(filter)]);
    return { items: rows.map((r: any) => ({ ...r, id: String(r._id), _id: undefined })), total, page, limit };
  }
}
