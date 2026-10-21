import { Injectable } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import { oid } from '../common/db/objectid';
import { Table } from '../reports/reports.service';
import { ExecFulfilment, ExecPurchase } from './execution.schemas';

@Injectable()
export class ExecReportsService {
  constructor(
    @InjectModel(ExecPurchase.name) private readonly purchases: Model<ExecPurchase>,
    @InjectModel(ExecFulfilment.name) private readonly fulfilments: Model<ExecFulfilment>,
  ) {}

  /** Purchases decided or received within a date range. */
  async purchaseReport(eid: string, from?: string, to?: string): Promise<Table> {
    const match: any = { enterpriseId: oid(eid) };
    if (from || to) match.createdAt = { ...(from ? { $gte: new Date(from) } : {}), ...(to ? { $lte: new Date(`${to}T23:59:59.999Z`) } : {}) };
    const rows = await this.purchases.find(match).sort({ createdAt: 1 }).lean();
    const day = (d?: Date) => (d ? new Date(d).toISOString().slice(0, 10) : '');
    return {
      title: 'Execution purchases',
      columns: ['Date', 'Purchase #', 'Type', 'Item', 'Qty', 'Unit', 'Project', 'Vendor', 'Status', 'Received on'],
      rows: rows.map((p: any) => [day(p.createdAt), p.number, p.type === 'store' ? 'Store' : 'Site', p.itemName, p.qty, p.unit, p.projectName ?? '', p.vendorName ?? '', p.status, day(p.receivedAt)]),
    };
  }

  /** Everything promised to sites and not yet received, by project and channel. */
  async pendingReport(eid: string): Promise<Table> {
    const rows = await this.fulfilments.find({ enterpriseId: oid(eid), status: { $in: ['created', 'dispatched'] } }).sort({ projectName: 1, requestNumber: 1 }).lean();
    const channel = (f: any) => (f.kind === 'store' ? 'Store' : f.kind === 'site' ? `Site: ${f.fromSiteName}` : f.kind === 'local' ? 'Local purchase' : 'Vendor purchase');
    return {
      title: 'Pending inventory',
      columns: ['Project', 'Request #', 'Item', 'Unit', 'Ordered', 'Received', 'Pending', 'Channel', 'Status'],
      rows: rows.map((f: any) => [f.projectName ?? '', f.requestNumber, f.itemName, f.unit, f.qty, f.received, Math.round((f.qty - f.received) * 10000) / 10000, channel(f), f.status]),
    };
  }
}
