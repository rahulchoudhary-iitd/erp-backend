import { BadRequestException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { ClientSession, Model, Types } from 'mongoose';
import { AuditService } from '../audit/audit.service';
import { CounterService } from '../common/counter.service';
import { AuthUser } from '../common/decorators';
import { eq, oid } from '../common/db/objectid';
import { historyEntry } from '../common/history';
import { TxService } from '../common/tx.service';
import { r2, r4 } from '../common/utils/num';
import { NotificationsService } from '../notifications/notifications.service';
import { UsersService } from '../org/users.service';
import { ExecCatalogService } from './catalog.service';
import { ExecCostService } from './cost.service';
import { P, notSelf, seesCosts, strip } from './exec-access';
import { ExecLoan, ExecSite } from './execution.schemas';
import { ExecScopeService } from './scope.service';

/** Still out on a loan (not returned, not made permanent). */
export const loanOutstanding = (l: Pick<ExecLoan, 'qty' | 'returnedQty' | 'permanentQty'>) => r4(l.qty - l.returnedQty - l.permanentQty);

/**
 * Loans between sites. Quantity and cost move to the borrower when the loan is delivered (at the lender's average cost
 * that day) and both sides show it as loaned; returns move both back at that same unit cost, in as many parts as needed;
 * the rest can be made permanent with the lending site's project manager and procurement both approving.
 */
@Injectable()
export class ExecLoansService {
  constructor(
    @InjectModel(ExecLoan.name) readonly loans: Model<ExecLoan>,
    @InjectModel(ExecSite.name) private readonly sites: Model<ExecSite>,
    private readonly scope: ExecScopeService,
    private readonly catalog: ExecCatalogService,
    private readonly cost: ExecCostService,
    private readonly counters: CounterService,
    private readonly tx: TxService,
    private readonly notifications: NotificationsService,
    private readonly users: UsersService,
    private readonly audit: AuditService,
  ) {}

  /** A loaned transfer was delivered: start (or add to) its loan. */
  async record(eid: string, actor: AuthUser, d: { fulfilmentId: Types.ObjectId; requestId: Types.ObjectId; requestNumber: number; fromProjectId: Types.ObjectId; fromName?: string; toProjectId: Types.ObjectId; toName?: string; itemId: Types.ObjectId; itemName: string; unit: string; qty: number; amount: number }, session?: ClientSession) {
    const cur = await this.loans.findOne({ enterpriseId: oid(eid), fulfilmentId: d.fulfilmentId }).session(session ?? null);
    if (cur) {
      const value = cur.qty * cur.unitCost + d.amount;
      cur.qty = r4(cur.qty + d.qty);
      cur.unitCost = r4(cur.qty > 0 ? value / cur.qty : 0);
      cur.status = 'open';
      cur.history.push(historyEntry(actor, 'delivered', `${d.qty} ${d.unit} more delivered on loan`));
      await cur.save({ session: session ?? undefined });
      return cur;
    }
    const number = await this.counters.next(oid(eid), 'EXEC_LOAN', session);
    const [loan] = await this.loans.create(
      [{
        enterpriseId: oid(eid), number, fromProjectId: d.fromProjectId, fromName: d.fromName, toProjectId: d.toProjectId, toName: d.toName, itemId: d.itemId, itemName: d.itemName, unit: d.unit,
        qty: r4(d.qty), unitCost: r4(d.qty > 0 ? d.amount / d.qty : 0), requestId: d.requestId, requestNumber: d.requestNumber, fulfilmentId: d.fulfilmentId,
        history: [historyEntry(actor, 'delivered', `${d.qty} ${d.unit} ${d.itemName} lent by ${d.fromName} to ${d.toName} - to be returned in the same quantity`)],
      }],
      { session },
    );
    return loan;
  }

  private async load(eid: string, id: string, session?: ClientSession) {
    const l = await this.loans.findOne({ _id: oid(id), enterpriseId: oid(eid) }).session(session ?? null);
    if (!l) throw new NotFoundException('Loan not found');
    return l;
  }
  private site(eid: string, projectId: Types.ObjectId) {
    return this.sites.findOne({ enterpriseId: oid(eid), projectId }).lean();
  }

  /** The borrowing site sends (part of) the loan back. */
  async sendBack(eid: string, actor: AuthUser, id: string, qty: number, note?: string) {
    const l = await this.load(eid, id);
    const to = await this.site(eid, l.toProjectId);
    if (!to?.supervisorId || !eq(to.supervisorId, actor.sub)) throw new ForbiddenException('Only the supervisor of the borrowing site can send a loan back');
    const free = r4(loanOutstanding(l) - l.returningQty - (l.permanentRequest?.qty ?? 0));
    if (!(qty > 0) || qty > free + 1e-9) throw new BadRequestException(`At most ${free} ${l.unit} can be sent back`);
    l.returningQty = r4(l.returningQty + qty);
    l.history.push(historyEntry(actor, 'sent_back', `${qty} ${l.unit} sent back to ${l.fromName}`, note));
    await l.save();
    const from = await this.site(eid, l.fromProjectId);
    await this.notifications.notify(eid, [from?.supervisorId], { type: 'execution.loan_returning', title: `${qty} ${l.unit} ${l.itemName} coming back from ${l.toName}`, body: `Loan #${l.number} - confirm when it arrives`, link: `/execution/loans?open=${l._id}` });
    return l;
  }

  /** The lending site confirms what came back: quantity and cost move back at the loan's unit cost. */
  async receiveBack(eid: string, actor: AuthUser, id: string, qty: number) {
    return this.tx.run(async (session) => {
      const l = await this.load(eid, id, session);
      const from = await this.site(eid, l.fromProjectId);
      if (!from?.supervisorId || !eq(from.supervisorId, actor.sub)) throw new ForbiddenException('Only the supervisor of the lending site can receive a loan back');
      if (!(qty > 0) || qty > l.returningQty + 1e-9) throw new BadRequestException(`Only ${l.returningQty} ${l.unit} is on its way back`);
      const amount = r2(qty * l.unitCost);
      const ref = { actor, refType: 'exec_loan', refId: l._id, refNumber: l.number };
      await this.catalog.addSiteStock(eid, l.toProjectId, l.itemId, -qty, session, { ...ref, type: 'loan_returned_out', counterparty: l.fromName }, l.unitCost);
      await this.catalog.addSiteStock(eid, l.fromProjectId, l.itemId, qty, session, { ...ref, type: 'loan_returned_in', counterparty: l.toName }, l.unitCost);
      await this.cost.book(eid, { projectId: l.toProjectId, category: 'material', source: 'loan_return_out', itemId: l.itemId, description: l.itemName, qty: -qty, unitCost: l.unitCost, amount: -amount, refType: 'exec_loan', refId: l._id, refNumber: l.number, counterparty: l.fromName }, actor, session);
      await this.cost.book(eid, { projectId: l.fromProjectId, category: 'material', source: 'loan_return_in', itemId: l.itemId, description: l.itemName, qty, unitCost: l.unitCost, amount, refType: 'exec_loan', refId: l._id, refNumber: l.number, counterparty: l.toName }, actor, session);
      l.returningQty = r4(l.returningQty - qty);
      l.returnedQty = r4(l.returnedQty + qty);
      if (loanOutstanding(l) <= 1e-9) l.status = 'closed';
      l.history.push(historyEntry(actor, 'returned', `${qty} ${l.unit} received back${l.status === 'closed' ? ' - loan settled' : ` (${loanOutstanding(l)} still out)`}`));
      await l.save({ session: session ?? undefined });
      this.audit.record(actor, 'execution.loan_returned', 'exec_loan', l._id, { number: l.number, qty });
      return l;
    });
  }

  /** Ask to keep (part of) what is still out for good. Borrowing site's people or procurement can ask. */
  async requestPermanent(eid: string, actor: AuthUser, id: string, qty: number, reason?: string) {
    const l = await this.load(eid, id);
    const to = await this.site(eid, l.toProjectId);
    const mine = !!to && (eq(to.supervisorId ?? '', actor.sub) || eq(to.managerId ?? '', actor.sub) || eq(to.procurementManagerId ?? '', actor.sub));
    if (!mine && !(await this.scope.isProcurementOf(eid, actor, l.toProjectId))) throw new ForbiddenException('Only the borrowing site or procurement can ask for this');
    if (l.permanentRequest) throw new BadRequestException('A request to make this loan permanent is already waiting');
    const free = r4(loanOutstanding(l) - l.returningQty);
    if (!(qty > 0) || qty > free + 1e-9) throw new BadRequestException(`At most ${free} ${l.unit} can be made permanent`);
    l.permanentRequest = { qty: r4(qty), requestedBy: oid(actor.sub), requestedAt: new Date(), reason };
    l.history.push(historyEntry(actor, 'permanent_requested', `Asked to keep ${qty} ${l.unit} for good`, reason));
    await l.save();
    const from = await this.site(eid, l.fromProjectId);
    await this.notifications.notify(eid, [from?.managerId], { type: 'execution.loan_permanent', title: `${l.toName} wants to keep ${qty} ${l.unit} ${l.itemName}`, body: `Loan #${l.number}`, link: `/execution/loans?open=${l._id}` });
    await this.scope.notifyProcurement(eid, l.toProjectId, { type: 'execution.loan_permanent', title: `${l.toName} wants to keep ${qty} ${l.unit} ${l.itemName}`, body: `Loan #${l.number}`, link: `/execution/loans?open=${l._id}` }, actor.sub);
    return l;
  }

  /** Lending site's project manager and procurement both approve (in any order, two different people); either can refuse. */
  async decidePermanent(eid: string, actor: AuthUser, id: string, as: 'provider' | 'procurement', approve: boolean, note?: string) {
    const l = await this.load(eid, id);
    const req = l.permanentRequest;
    if (!req) throw new BadRequestException('Nothing is waiting to be made permanent');
    notSelf(actor, req.requestedBy, 'request');
    if (as === 'provider') {
      const from = await this.site(eid, l.fromProjectId);
      if (!['execution.approve_pm', 'execution.project_manager'].some((x) => actor.permissions.has(x)) || !from?.managerId || !eq(from.managerId, actor.sub)) throw new ForbiddenException('Only the project manager of the lending site can approve this');
      if (req.procurementApprovedBy && eq(req.procurementApprovedBy, actor.sub)) throw new ForbiddenException('The two approvals must come from different people');
    } else {
      if (!(await this.scope.isProcurementOf(eid, actor, l.toProjectId))) throw new ForbiddenException(`Only the procurement manager of ${l.toName} can approve this`);
      if (req.providerApprovedBy && eq(req.providerApprovedBy, actor.sub)) throw new ForbiddenException('The two approvals must come from different people');
    }
    if (!approve) {
      l.permanentRequest = null;
      l.history.push(historyEntry(actor, 'permanent_rejected', `Not made permanent - stays on loan`, note));
      await l.save();
      await this.notifications.notify(eid, [req.requestedBy], { type: 'execution.loan_permanent_rejected', title: `Loan #${l.number} stays a loan`, body: note, link: `/execution/loans?open=${l._id}` });
      return l;
    }
    const next = { ...req, ...(as === 'provider' ? { providerApprovedBy: oid(actor.sub), providerApprovedAt: new Date() } : { procurementApprovedBy: oid(actor.sub), procurementApprovedAt: new Date() }) };
    if (next.providerApprovedBy && next.procurementApprovedBy) {
      // cost already sits with the borrower at the loan's unit cost, so nothing moves - the quantity just stops being "loaned"
      l.permanentQty = r4(l.permanentQty + next.qty);
      l.permanentRequest = null;
      if (loanOutstanding(l) <= 1e-9 && l.returningQty <= 1e-9) l.status = 'closed';
      l.history.push(historyEntry(actor, 'made_permanent', `${next.qty} ${l.unit} made permanent - it stays with ${l.toName} at ${l.unitCost} each`, note));
      await this.notifications.notify(eid, [req.requestedBy], { type: 'execution.loan_permanent_done', title: `${next.qty} ${l.unit} ${l.itemName} is now permanent`, body: `Loan #${l.number}`, link: `/execution/loans?open=${l._id}` });
    } else {
      l.permanentRequest = next as any;
      l.history.push(historyEntry(actor, 'permanent_approved', `${as === 'provider' ? 'Lending site' : 'Procurement'} approved making ${next.qty} ${l.unit} permanent - waiting for ${as === 'provider' ? 'procurement' : 'the lending site'}`, note));
    }
    await l.save();
    this.audit.record(actor, 'execution.loan_permanent_decided', 'exec_loan', l._id, { number: l.number, as, approve });
    return l;
  }

  async list(eid: string, actor: AuthUser, q: { projectId?: string; status?: string }) {
    const filter: any = { enterpriseId: oid(eid) };
    if (q.status) filter.status = q.status;
    if (q.projectId) filter.$or = [{ fromProjectId: oid(q.projectId) }, { toProjectId: oid(q.projectId) }];
    const sc = await this.scope.scope(eid, actor);
    if (!sc.all) {
      const mine = sc.projects;
      filter.$and = [{ $or: [{ fromProjectId: { $in: mine } }, { toProjectId: { $in: mine } }] }];
    }
    const rows = await this.loans.find(filter).sort({ createdAt: -1 }).limit(500).lean();
    // what this person may do with each loan, so the screen offers only that
    const flags = new Map<string, { sendBack: boolean; receiveBack: boolean; ask: boolean; decideAsLender: boolean; decideAsProcurement: boolean }>();
    const pmPerm = ['execution.approve_pm', 'execution.project_manager'].some((x) => actor.permissions.has(x));
    for (const l of rows as any[]) {
      const to = sc.supervised.some((p) => eq(p, l.toProjectId)), toMgr = sc.managed.some((p) => eq(p, l.toProjectId)), toProc = await this.scope.isProcurementOf(eid, actor, l.toProjectId);
      const from = sc.supervised.some((p) => eq(p, l.fromProjectId)), fromMgr = sc.managed.some((p) => eq(p, l.fromProjectId));
      const req = l.permanentRequest;
      flags.set(String(l._id), {
        sendBack: to, receiveBack: from,
        ask: !req && (to || toMgr || toProc),
        decideAsLender: !!req && !req.providerApprovedBy && pmPerm && fromMgr && !eq(req.requestedBy, actor.sub) && !(req.procurementApprovedBy && eq(req.procurementApprovedBy, actor.sub)),
        decideAsProcurement: !!req && !req.procurementApprovedBy && toProc && !eq(req.requestedBy, actor.sub) && !(req.providerApprovedBy && eq(req.providerApprovedBy, actor.sub)),
      });
    }
    const people = await this.users.refs(rows.flatMap((r) => [r.permanentRequest?.requestedBy, r.permanentRequest?.providerApprovedBy, r.permanentRequest?.procurementApprovedBy]));
    const nm = (x: any) => (x ? people.get(String(x))?.name ?? null : null);
    return rows.map((r: any) => {
      const outstanding = loanOutstanding(r);
      const row = {
        ...r, id: String(r._id), _id: undefined, outstanding, outstandingValue: r2(outstanding * r.unitCost),
        permanentRequest: r.permanentRequest ? { ...r.permanentRequest, requestedByName: nm(r.permanentRequest.requestedBy), providerApprovedByName: nm(r.permanentRequest.providerApprovedBy), procurementApprovedByName: nm(r.permanentRequest.procurementApprovedBy) } : null,
      };
      return seesCosts(actor) ? row : strip(row, ['unitCost', 'outstandingValue']);
    }).map((row: any) => ({ ...row, can: flags.get(String(row.id)) }));
  }
}
