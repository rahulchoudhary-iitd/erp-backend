import { Injectable } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import { AuthUser } from '../common/decorators';
import { oid } from '../common/db/objectid';
import { toZoned } from '../common/utils/dates';
import { r2 } from '../common/utils/num';
import { Invoice } from '../billing/billing.schemas';
import { AttendanceService } from '../hr/attendance/attendance.service';
import { Holiday } from '../hr/attendance/attendance.schemas';
import { WorkCalendarService } from '../hr/attendance/calendar.service';
import { LeaveRequest } from '../hr/leave/leave.schemas';
import { Regularisation } from '../hr/attendance/attendance.schemas';
import { InventoryItem, MaterialRequest, StockAdjustment, StockBalance, StockReturn } from '../inventory/inventory.schemas';
import { ExecRequest } from '../execution/execution.schemas';
import { ExecScopeService } from '../execution/scope.service';
import { LINES, billViewableLines, canManageLine, canViewLine } from '../projects/lines';
import { PurchaseOrder } from '../procurement/procurement.schemas';
import { Deliverable, Project } from '../projects/projects.schemas';
import { TimeEntry } from '../timetracking/time.schemas';
import { UsersService } from '../org/users.service';
import { ReportsService } from '../reports/reports.service';

@Injectable()
export class DashboardService {
  constructor(
    @InjectModel(Deliverable.name) private readonly deliverables: Model<Deliverable>,
    @InjectModel(Project.name) private readonly projects: Model<Project>,
    @InjectModel(LeaveRequest.name) private readonly leaves: Model<LeaveRequest>,
    @InjectModel(Regularisation.name) private readonly regs: Model<Regularisation>,
    @InjectModel(Holiday.name) private readonly holidays: Model<Holiday>,
    @InjectModel(MaterialRequest.name) private readonly requests: Model<MaterialRequest>,
    @InjectModel(StockReturn.name) private readonly returns: Model<StockReturn>,
    @InjectModel(StockAdjustment.name) private readonly adjustments: Model<StockAdjustment>,
    @InjectModel(StockBalance.name) private readonly balances: Model<StockBalance>,
    @InjectModel(InventoryItem.name) private readonly items: Model<InventoryItem>,
    @InjectModel(PurchaseOrder.name) private readonly pos: Model<PurchaseOrder>,
    @InjectModel(ExecRequest.name) private readonly execRequests: Model<ExecRequest>,
    @InjectModel(Invoice.name) private readonly invoices: Model<Invoice>,
    @InjectModel(TimeEntry.name) private readonly timers: Model<TimeEntry>,
    private readonly execScope: ExecScopeService,
    private readonly attendance: AttendanceService,
    private readonly cal: WorkCalendarService,
    private readonly users: UsersService,
    private readonly reports: ReportsService,
  ) {}

  async summary(eid: string, u: AuthUser) {
    const E = oid(eid);
    const has = (m: string) => u.modules.has(m);
    const can = (...p: string[]) => p.some((x) => u.permissions.has(x));
    const tz = await this.cal.timezone(eid);
    const today = toZoned(new Date(), tz).date;
    const out: Record<string, any> = { today };

    const jobs: Array<Promise<void>> = [];
    const add = (key: string, fn: () => Promise<any>) => jobs.push(fn().then((v) => void (out[key] = v)).catch(() => void (out[key] = null)));

    if (has('projects') && can('projects.view_all', 'projects.view_assigned', 'deliverables.update')) {
      add('myWork', async () => {
        const items = await this.deliverables.find({ enterpriseId: E, isHidden: { $ne: true }, statusCategory: { $in: ['todo', 'active', 'blocked'] }, $or: [{ ownerId: oid(u.sub) }, { collaboratorIds: oid(u.sub) }] }).sort({ dueDate: 1 }).limit(8).lean();
        const ps = new Map((await this.projects.find({ _id: { $in: items.map((i) => i.projectId) } }).select('name').lean()).map((p) => [String(p._id), p.name]));
        const total = await this.deliverables.countDocuments({ enterpriseId: E, isHidden: { $ne: true }, statusCategory: { $in: ['todo', 'active', 'blocked'] }, $or: [{ ownerId: oid(u.sub) }, { collaboratorIds: oid(u.sub) }] });
        return { total, overdue: items.filter((i) => i.dueDate && i.dueDate < today).length, items: items.map((i: any) => ({ id: String(i._id), name: i.name, projectId: String(i.projectId), project: ps.get(String(i.projectId)), status: i.status, dueDate: i.dueDate })) };
      });
      add('projects', async () => ({ active: await this.projects.countDocuments({ enterpriseId: E, status: 'active', isHidden: { $ne: true } }) }));
    }
    if (has('timetracking') && can('time.self')) add('timer', async () => {
      const t = await this.timers.findOne({ enterpriseId: E, userId: oid(u.sub), status: 'active' }).lean();
      return t ? { id: String(t._id), title: t.title, since: t.events[t.events.length - 1]?.time } : null;
    });

    if (has('attendance') && can('attendance.self')) add('myAttendance', async () => {
      const [y, m] = today.split('-').map(Number);
      const month = await this.attendance.myMonth(eid, u, u.sub, y, m);
      const d = month.days.find((x) => x.date === today)!;
      return { status: d.status, in: d.firstIn, out: d.lastOut, summary: month.summary };
    });
    if (has('attendance') && can('attendance.team', 'attendance.view_all')) add('teamAttendance', async () => {
      const b = await this.attendance.todayBoard(eid, u);
      return b.counts;
    });
    if (has('attendance') && can('attendance.self', 'holidays.manage')) add('holidays', async () => (await this.holidays.find({ enterpriseId: E, date: { $gte: today } }).sort({ date: 1 }).limit(3).lean()).map((h) => ({ date: h.date, name: h.name })));

    // work waiting for me
    const approvals: Record<string, number> = {};
    const aj: Array<Promise<void>> = [];
    const count = (key: string, fn: () => Promise<number>) => aj.push(fn().then((n) => void (approvals[key] = n)).catch(() => undefined));
    if (has('leave') && can('leave.approve')) count('leave', () => this.leaves.countDocuments({ enterpriseId: E, status: 'pending', userId: { $ne: oid(u.sub) }, $or: [{ approverId: oid(u.sub) }, { approverId: null }] }));
    if (has('attendance') && can('attendance.approve')) count('regularisation', () => this.regs.countDocuments({ enterpriseId: E, status: 'pending', userId: { $ne: oid(u.sub) }, $or: [{ approverId: oid(u.sub) }, { approverId: null }] }));
    if (has('inventory') && can('inventory.approve')) {
      count('materialRequests', () => this.requests.countDocuments({ enterpriseId: E, status: 'pending' }));
      count('returns', () => this.returns.countDocuments({ enterpriseId: E, status: 'pending' }));
    }
    if (has('inventory') && can('inventory.adjust_approve')) count('adjustments', () => this.adjustments.countDocuments({ enterpriseId: E, status: 'pending' }));
    if (has('procurement') && can('procurement.approve')) count('purchaseOrders', () => this.pos.countDocuments({ enterpriseId: E, status: 'pending_approval' }));
    if (has('inventory') && can('inventory.issue')) count('toFulfil', () => this.requests.countDocuments({ enterpriseId: E, status: 'approved', 'lines.status': { $in: ['approved', 'partially_provided', 'awaiting_purchase'] } }));
    await Promise.all(aj);
    out.approvals = approvals;

    if (has('inventory') && can('inventory.view')) add('stock', async () => {
      const items = await this.items.find({ enterpriseId: E, active: true, reorderLevel: { $ne: null } }).select('reorderLevel name').lean();
      const bal = await this.balances.aggregate([{ $match: { enterpriseId: E } }, { $group: { _id: '$itemId', qty: { $sum: '$qty' }, value: { $sum: { $multiply: ['$qty', '$avgCost'] } } } }]);
      const q = new Map(bal.map((b) => [String(b._id), b]));
      const low = items.filter((i) => (q.get(String(i._id))?.qty ?? 0) <= (i.reorderLevel ?? 0));
      return { value: r2(bal.reduce((a, b) => a + b.value, 0)), lowCount: low.length, low: low.slice(0, 5).map((i) => ({ id: String(i._id), name: i.name, qty: q.get(String(i._id))?.qty ?? 0, reorderLevel: i.reorderLevel })) };
    });
    if (has('procurement') && can('procurement.view')) add('openPurchaseOrders', () => this.pos.countDocuments({ enterpriseId: E, status: { $in: ['approved', 'partially_received'] } }));
    if (has('procurement') && can('procurement.view')) add('purchasingThisMonth', async () => {
      // orders raised this month that were approved (or beyond), net of cancelled ones and of what the vendor credited back
      const [y, m] = today.split('-').map(Number);
      const from = new Date(Date.UTC(y, m - 1, 1)), to = new Date(Date.UTC(y, m, 1));
      const [r] = await this.pos.aggregate([{ $match: { enterpriseId: E, createdAt: { $gte: from, $lt: to }, status: { $in: ['approved', 'partially_received', 'fully_received', 'closed'] } } }, { $group: { _id: null, amount: { $sum: { $subtract: ['$totalAmount', { $ifNull: ['$creditTotal', 0] }] } }, count: { $sum: 1 } } }]);
      return { amount: r2(r?.amount ?? 0), count: r?.count ?? 0 };
    });
    // what the factory did today (the same figures as Reports > Daily progress, so the same permission)
    if (has('costing') && can('reports.cost') && canViewLine(u, 'furniture')) add('factoryToday', async () => {
      const r = await this.reports.dailyProgress(eid, today);
      return { date: r.date, summary: r.summary, rows: r.rows.slice(0, 6).map((x) => ({ deliverableId: x.deliverableId, projectId: x.projectId, deliverable: x.deliverable, project: x.project, stage: x.stage, progressMoved: x.progressMoved, progressPoints: x.progressPoints, progressNow: x.progressNow, hours: x.hours })), more: Math.max(0, r.rows.length - 6) };
    });
    if (has('billing') && billViewableLines(u).length) add('receivables', async () => {
      const open = await this.invoices.find({ enterpriseId: E, kind: { $in: billViewableLines(u) }, status: { $in: ['issued', 'partially_paid'] } }).select('totalAmount paidAmount dueDate').lean();
      const due = open.reduce((a, i) => a + i.totalAmount - i.paidAmount, 0);
      const overdue = open.filter((i) => i.dueDate && i.dueDate < today).reduce((a, i) => a + i.totalAmount - i.paidAmount, 0);
      return { open: open.length, due: r2(due), overdue: r2(overdue) };
    });

    await Promise.all(jobs);
    // one block per business line: deliverable health plus that line's own queues
    if (has('projects') && can('projects.view_all', 'projects.view_assigned')) add('lines', async () => {
      const mine = oid(u.sub);
      const scope: any = { enterpriseId: E, isHidden: { $ne: true } };
      if (!can('projects.view_all')) {
        const ids = await this.projects.find({ enterpriseId: E, $or: [{ ownerId: mine }, { memberIds: mine }] }).distinct('_id');
        scope.projectId = { $in: ids };
      }
      const rows = await this.deliverables.aggregate([
        { $match: scope },
        { $group: { _id: { kind: '$kind', cat: '$statusCategory' }, n: { $sum: 1 }, overdue: { $sum: { $cond: [{ $and: [{ $ne: ['$statusCategory', 'done'] }, { $lt: ['$dueDate', today] }, { $ne: ['$dueDate', null] }] }, 1, 0] } } } },
      ]);
      const myOpen = await this.deliverables.aggregate([
        { $match: { ...scope, statusCategory: { $in: ['todo', 'active', 'blocked'] }, $or: [{ ownerId: mine }, { collaboratorIds: mine }] } },
        { $group: { _id: '$kind', n: { $sum: 1 } } },
      ]);
      const result: any[] = [];
      for (const L of LINES) {
        if (!canViewLine(u, L.key)) continue;
        const mineRows = rows.filter((r) => (r._id.kind ?? 'studio') === L.key);
        const c = (cat: string) => mineRows.filter((r) => r._id.cat === cat).reduce((a, r) => a + r.n, 0);
        const total = mineRows.reduce((a, r) => a + r.n, 0);
        const block: any = {
          key: L.key, canManage: canManageLine(u, L.key), total,
          todo: c('todo'), active: c('active'), blocked: c('blocked'), done: c('done'),
          overdue: mineRows.reduce((a, r) => a + r.overdue, 0),
          mine: myOpen.find((m) => (m._id ?? 'studio') === L.key)?.n ?? 0,
        };
        if (L.key === 'furniture' && can('inventory.view', 'inventory.approve', 'inventory.issue')) {
          block.pendingApproval = out.approvals?.materialRequests ?? null;
          block.toFulfil = out.approvals?.toFulfil ?? null;
          block.lowStock = out.stock?.lowCount ?? null;
        }
        if (L.key === 'execution') {
          // request lines waiting for this person: level 1 on the sites they manage, level 2 on the sites they procure for (all, with the blanket permission)
          const sc = await this.execScope.scope(eid, u);
          const waiting: any[] = [];
          if (sc.managed.length) waiting.push({ projectId: { $in: sc.managed }, 'lines.status': 'created' });
          if (can('execution.approve_procurement')) waiting.push({ 'lines.status': 'pm_approved' });
          else if (sc.procured.length) waiting.push({ projectId: { $in: sc.procured }, 'lines.status': 'pm_approved' });
          if (waiting.length) block.requestsToDecide = await this.execRequests.countDocuments({ enterpriseId: E, $or: waiting });
        }
        result.push(block);
      }
      return result;
    });
    await Promise.all(jobs);
    return out;
  }
}
