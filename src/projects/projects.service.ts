import { PCT_EXPR, WEIGHT_EXPR, deliverablePct, projectPct, weightOf } from './progress';
import { ANY_MANAGE, LINE_KEYS, LineKey, canManageLine, canViewLine, defaultLine, lineEnabled, lineLabel, manageableLines, viewableLines } from './lines';
import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { ClientSession, Model, Types } from 'mongoose';
import { AuthUser } from '../common/decorators';
import { eq, oid, oidOrNull, oids } from '../common/db/objectid';
import { CounterService } from '../common/counter.service';
import { escapeRegex } from '../common/utils/pagination';
import { r4 } from '../common/utils/num';
import { AuditService } from '../audit/audit.service';
import { NotificationsService } from '../notifications/notifications.service';
import { UsersService } from '../org/users.service';
import { PlantsService } from '../inventory/plants.service';
import { Comment, Deliverable, Project, ReadMarker, StatusCategory, Workflow } from './projects.schemas';
import { ProductionOrder } from '../products/products.schemas';

export const DEFAULT_STATUSES = [
  { key: 'todo', name: 'To do', color: '#94a3b8', category: 'todo' },
  { key: 'in_progress', name: 'In progress', color: '#3b82f6', category: 'active' },
  { key: 'in_review', name: 'In review', color: '#a855f7', category: 'active' },
  { key: 'blocked', name: 'Blocked', color: '#ef4444', category: 'blocked' },
  { key: 'done', name: 'Done', color: '#10b981', category: 'done' },
  { key: 'not_required', name: 'Not required', color: '#64748b', category: 'cancelled' },
] as const;

const SATISFIED: StatusCategory[] = ['done', 'cancelled'];

@Injectable()
export class ProjectsService {
  constructor(
    @InjectModel(Project.name) private readonly projects: Model<Project>,
    @InjectModel(Deliverable.name) private readonly deliverables: Model<Deliverable>,
    @InjectModel(Workflow.name) private readonly workflows: Model<Workflow>,
    @InjectModel(Comment.name) private readonly comments: Model<Comment>,
    @InjectModel(ReadMarker.name) private readonly markers: Model<ReadMarker>,
    @InjectModel(ProductionOrder.name) private readonly productionOrders: Model<ProductionOrder>,
    private readonly counters: CounterService,
    private readonly users: UsersService,
    private readonly notifications: NotificationsService,
    private readonly audit: AuditService,
    private readonly plants: PlantsService,
  ) {}

  // ---------------------------------------------------------------- access

  private canSeeAll(actor: AuthUser) {
    return actor.permissions.has('projects.view_all');
  }

  /** Project ids the actor may see when they only hold `projects.view_assigned`. */
  private async assignedProjectIds(eid: string, userId: string): Promise<Types.ObjectId[]> {
    const own = await this.projects.find({ enterpriseId: oid(eid), $or: [{ ownerId: oid(userId) }, { memberIds: oid(userId) }] }).select('_id').lean();
    const viaWork = await this.deliverables.distinct('projectId', { enterpriseId: oid(eid), $or: [{ ownerId: oid(userId) }, { collaboratorIds: oid(userId) }] });
    return [...new Set([...own.map((p) => String(p._id)), ...viaWork.map(String)])].map(oid);
  }

  async assertProjectAccess(eid: string, actor: AuthUser, projectId: string): Promise<Project & { _id: Types.ObjectId }> {
    const p = await this.projects.findOne({ _id: oid(projectId), enterpriseId: oid(eid) });
    if (!p) throw new NotFoundException('Project not found');
    if (this.canSeeAll(actor)) return p as any;
    if (actor.permissions.has('projects.view_assigned') && (await this.assignedProjectIds(eid, actor.sub)).some((i) => eq(i, p._id))) return p as any;
    throw new ForbiddenException('You do not have access to this project');
  }

  // ---------------------------------------------------------------- workflows

  async workflowFor(eid: string, id?: Types.ObjectId | null) {
    const w = (id && (await this.workflows.findOne({ _id: id, enterpriseId: oid(eid) }))) || (await this.workflows.findOne({ enterpriseId: oid(eid), isDefault: true })) || (await this.workflows.findOne({ enterpriseId: oid(eid) }));
    if (!w) throw new BadRequestException('No workflow configured');
    return w;
  }

  listWorkflows(eid: string) {
    return this.workflows.find({ enterpriseId: oid(eid) }).sort({ isDefault: -1, name: 1 });
  }

  private validateWorkflow(statuses: Array<{ key: string; category: string }>) {
    const keys = statuses.map((s) => s.key);
    if (new Set(keys).size !== keys.length) throw new BadRequestException('Status keys must be unique');
    if (!statuses.some((s) => s.category === 'todo')) throw new BadRequestException('A workflow needs a starting ("todo") status');
    if (!statuses.some((s) => s.category === 'done')) throw new BadRequestException('A workflow needs a finishing ("done") status');
  }

  async saveWorkflow(eid: string, id: string | null, dto: { name: string; statuses: any[]; isDefault?: boolean }, actor: AuthUser) {
    this.validateWorkflow(dto.statuses);
    if (dto.isDefault) await this.workflows.updateMany({ enterpriseId: oid(eid) }, { isDefault: false });
    if (id) {
      const old = await this.workflows.findOne({ _id: oid(id), enterpriseId: oid(eid) });
      if (!old) throw new NotFoundException('Workflow not found');
      // refuse to drop a status that deliverables still use
      const keep = new Set(dto.statuses.map((s) => s.key));
      const removed = old.statuses.map((s) => s.key).filter((k) => !keep.has(k));
      if (removed.length) {
        const projectIds = await this.projects.find({ enterpriseId: oid(eid), $or: [{ workflowId: old._id }, ...(old.isDefault ? [{ workflowId: null }] : [])] }).distinct('_id');
        if (await this.deliverables.exists({ enterpriseId: oid(eid), projectId: { $in: projectIds }, status: { $in: removed } })) throw new BadRequestException(`Statuses ${removed.join(', ')} are still in use - move those deliverables first`);
      }
      Object.assign(old, { name: dto.name, statuses: dto.statuses, isDefault: dto.isDefault ?? old.isDefault });
      await old.save();
      // keep denormalised categories in sync
      for (const s of dto.statuses) {
        const projectIds = await this.projects.find({ enterpriseId: oid(eid), workflowId: old._id }).distinct('_id');
        await this.deliverables.updateMany({ enterpriseId: oid(eid), projectId: { $in: projectIds }, status: s.key }, { statusCategory: s.category });
      }
      this.audit.record(actor, 'workflow.updated', 'workflow', old._id);
      return old;
    }
    const first = !(await this.workflows.exists({ enterpriseId: oid(eid) }));
    const w = await this.workflows.create({ ...dto, enterpriseId: oid(eid), isDefault: dto.isDefault || first });
    this.audit.record(actor, 'workflow.created', 'workflow', w._id);
    return w;
  }

  async deleteWorkflow(eid: string, id: string) {
    const w = await this.workflows.findOne({ _id: oid(id), enterpriseId: oid(eid) });
    if (!w) throw new NotFoundException();
    if (w.isDefault) throw new BadRequestException('The default workflow cannot be deleted');
    if (await this.projects.exists({ enterpriseId: oid(eid), workflowId: w._id })) throw new BadRequestException('Projects still use this workflow');
    await w.deleteOne();
    return { ok: true };
  }

  // ---------------------------------------------------------------- projects

  async list(eid: string, actor: AuthUser, q: { q?: string; status?: string; mine?: boolean; includeHidden?: boolean }) {
    const filter: any = { enterpriseId: oid(eid) };
    if (!q.includeHidden) filter.isHidden = { $ne: true };
    if (q.status) filter.status = q.status;
    if (q.q) filter.$or = [{ name: new RegExp(escapeRegex(q.q), 'i') }, { code: new RegExp(escapeRegex(q.q), 'i') }, { 'customer.name': new RegExp(escapeRegex(q.q), 'i') }];
    if (!this.canSeeAll(actor) || q.mine) {
      const mine = await this.assignedProjectIds(eid, actor.sub);
      if (!this.canSeeAll(actor) && !actor.permissions.has('projects.view_assigned')) throw new ForbiddenException();
      filter._id = { $in: mine };
    }
    const items = await this.projects.find(filter).sort({ createdAt: -1 }).limit(500).lean();
    const match = { enterpriseId: oid(eid), projectId: { $in: items.map((i) => i._id) }, isHidden: { $ne: true } };
    const [stats, weighted] = await Promise.all([
      this.deliverables.aggregate([{ $match: match }, { $group: { _id: { p: '$projectId', c: '$statusCategory' }, n: { $sum: 1 } } }]),
      // progress: each deliverable's progress weighted by its weight, cancelled ones left out
      this.deliverables.aggregate([{ $match: { ...match, statusCategory: { $ne: 'cancelled' } } }, { $group: { _id: '$projectId', w: { $sum: WEIGHT_EXPR }, wp: { $sum: { $multiply: [WEIGHT_EXPR, PCT_EXPR] } } } }]),
    ]);
    const pctOf = new Map(weighted.map((x) => [String(x._id), x.w ? Math.round(x.wp / x.w) : 0]));
    const by = new Map<string, Record<string, number>>();
    for (const s of stats) by.set(String(s._id.p), { ...(by.get(String(s._id.p)) ?? {}), [s._id.c]: s.n });
    const owners = await this.users.refs(items.map((i) => i.ownerId));
    return items.map((p: any) => {
      const c = by.get(String(p._id)) ?? {};
      const total = Object.values(c).reduce((a, b) => a + b, 0);
      return { ...p, id: String(p._id), _id: undefined, owner: p.ownerId ? owners.get(String(p.ownerId)) ?? null : null, counts: c, total, progress: pctOf.get(String(p._id)) ?? 0 };
    });
  }

  async get(eid: string, actor: AuthUser, id: string) {
    const p = await this.assertProjectAccess(eid, actor, id);
    const [owners, wf] = await Promise.all([this.users.refs([p.ownerId, ...(p.memberIds ?? [])]), this.workflowFor(eid, p.workflowId)]);
    const ds = await this.deliverables.find({ enterpriseId: oid(eid), projectId: p._id, isHidden: { $ne: true } }).select('statusCategory progressDone progressTotal weight').lean();
    return { ...(p as any).toJSON(), owner: p.ownerId ? owners.get(String(p.ownerId)) ?? null : null, members: (p.memberIds ?? []).map((m) => owners.get(String(m))).filter(Boolean), workflow: wf, progress: projectPct(ds) };
  }

  async create(eid: string, actor: AuthUser, dto: any) {
    const wf = await this.workflowFor(eid, dto.workflowId ? oid(dto.workflowId) : null);
    const n = await this.counters.next(oid(eid), 'PROJECT');
    const budgets = dto.budgets ? { studio: dto.budgets.studio ?? 0, furniture: dto.budgets.furniture ?? 0, execution: dto.budgets.execution ?? 0 } : undefined;
    const p = await this.projects.create({
      ...dto,
      ...(budgets ? { budgets, budget: budgets.studio + budgets.furniture + budgets.execution } : {}),
      enterpriseId: oid(eid),
      code: dto.code || `PRJ-${String(n).padStart(4, '0')}`,
      workflowId: wf._id,
      ownerId: oidOrNull(dto.ownerId) ?? oid(actor.sub),
      memberIds: oids(dto.memberIds ?? []),
      departmentId: oidOrNull(dto.departmentId),
      createdBy: oid(actor.sub),
    });
    this.audit.record(actor, 'project.created', 'project', p._id, { name: p.name });
    return p;
  }

  async update(eid: string, actor: AuthUser, id: string, dto: any) {
    const p = await this.projects.findOne({ _id: oid(id), enterpriseId: oid(eid) });
    if (!p) throw new NotFoundException('Project not found');
    const { ownerId, memberIds, departmentId, workflowId, budgets, ...rest } = dto;
    Object.assign(p, Object.fromEntries(Object.entries(rest).filter(([, v]) => v !== undefined)));
    if (budgets) {
      const cur: any = (p.budgets as any)?.toObject?.() ?? p.budgets ?? {};
      const next = { studio: budgets.studio ?? cur.studio ?? 0, furniture: budgets.furniture ?? cur.furniture ?? 0, execution: budgets.execution ?? cur.execution ?? 0 };
      p.budgets = next as any;
      p.budget = next.studio + next.furniture + next.execution;
    }
    if (ownerId !== undefined) p.ownerId = oidOrNull(ownerId);
    if (memberIds) p.memberIds = oids(memberIds);
    if (departmentId !== undefined) p.departmentId = oidOrNull(departmentId);
    if (workflowId && !eq(workflowId, p.workflowId)) {
      if (await this.deliverables.exists({ projectId: p._id })) throw new BadRequestException('Change the workflow before adding deliverables, or recreate the project');
      p.workflowId = oid(workflowId);
    }
    await p.save();
    this.audit.record(actor, 'project.updated', 'project', p._id);
    return p;
  }

  // ---------------------------------------------------------------- deliverables

  private async decorate(eid: string, list: any[], wf: Workflow) {
    const byId = new Map(list.map((d) => [String(d._id), d]));
    const people = await this.users.refs(list.flatMap((d) => [d.ownerId, ...(d.collaboratorIds ?? [])]));
    const statusOf = new Map(wf.statuses.map((s) => [s.key, s]));
    // each deliverable's share of its project's progress: its weight over the weights of the project's live deliverables
    const pids = [...new Set(list.map((d) => String(d.projectId)))].map(oid);
    const weights = new Map((await this.deliverables.aggregate([{ $match: { enterpriseId: oid(eid), projectId: { $in: pids }, isHidden: { $ne: true }, statusCategory: { $ne: 'cancelled' } } }, { $group: { _id: '$projectId', w: { $sum: WEIGHT_EXPR } } }])).map((x) => [String(x._id), x.w as number]));
    return list.map((d) => {
      const blockedBy = (d.dependsOn ?? []).map(String).filter((x: string) => {
        const dep = byId.get(x);
        return dep && !SATISFIED.includes(dep.statusCategory);
      });
      const st = statusOf.get(d.status);
      return {
        ...d,
        id: String(d._id),
        _id: undefined,
        owner: d.ownerId ? people.get(String(d.ownerId)) ?? null : null,
        collaborators: (d.collaboratorIds ?? []).map((c: any) => people.get(String(c))).filter(Boolean),
        statusName: st?.name ?? d.status,
        statusColor: st?.color,
        blockedBy,
        isBlocked: blockedBy.length > 0 && !SATISFIED.includes(d.statusCategory),
        isOverdue: !!d.dueDate && !SATISFIED.includes(d.statusCategory) && d.dueDate < new Date().toISOString().slice(0, 10),
        weight: weightOf(d),
        progress: deliverablePct(d),
        share: d.statusCategory === 'cancelled' || !weights.get(String(d.projectId)) ? 0 : Math.round((weightOf(d) / weights.get(String(d.projectId))!) * 1000) / 10,
        readyToMarkDone: !SATISFIED.includes(d.statusCategory) && !!d.progressTotal && (d.progressDone ?? 0) >= d.progressTotal - 1e-9,
      };
    });
  }

  async listDeliverables(eid: string, actor: AuthUser, projectId: string, kind?: string) {
    const p = await this.assertProjectAccess(eid, actor, projectId);
    const wf = await this.workflowFor(eid, p.workflowId);
    const mineKinds = await this.assignedKinds(actor, p._id);
    const visible = this.visibleFilter(actor);
    const list = await this.deliverables.find({ enterpriseId: oid(eid), projectId: p._id, isHidden: { $ne: true }, ...(kind ? { kind } : {}), ...visible }).sort({ order: 1, createdAt: 1 }).lean();
    return { workflow: wf, deliverables: await this.decorate(eid, list, wf), lines: this.linesFor(actor, mineKinds) };
  }

  /** Lines in which this person owns or collaborates on something - those stay visible to them even without line access. */
  private async assignedKinds(actor: AuthUser, projectId?: Types.ObjectId): Promise<LineKey[]> {
    const me = oid(actor.sub);
    const kinds = await this.deliverables.distinct('kind', { ...(projectId ? { projectId } : {}), isHidden: { $ne: true }, $or: [{ ownerId: me }, { collaboratorIds: me }] });
    return kinds.filter((k: string) => LINE_KEYS.includes(k as LineKey)) as LineKey[];
  }

  /** Mongo filter for "deliverables this person may see": lines they can view, plus anything they own or collaborate on. */
  visibleFilter(actor: AuthUser) {
    const me = oid(actor.sub);
    return { $or: [{ kind: { $in: viewableLines(actor) } }, { ownerId: me }, { collaboratorIds: me }] };
  }

  /** Throws unless this person may open that deliverable (its line is visible to them, or it is theirs). */
  assertCanViewDeliverable(actor: AuthUser, d: { kind?: string; ownerId?: any; collaboratorIds?: any[] }) {
    const k = (d.kind ?? 'studio') as LineKey;
    if (canViewLine(actor, k)) return;
    if (eq(d.ownerId, actor.sub) || (d.collaboratorIds ?? []).some((c) => eq(c, actor.sub))) return;
    throw new ForbiddenException(`You do not have access to ${lineLabel(k)} deliverables`);
  }

  /** The business lines this person sees in this enterprise, and which of them they may manage. */
  linesFor(actor: AuthUser, alsoSeen: LineKey[] = []) {
    return LINE_KEYS.filter((k) => lineEnabled(actor, k) && (canViewLine(actor, k) || alsoSeen.includes(k))).map((k) => ({ key: k, label: lineLabel(k), canManage: canManageLine(actor, k) }));
  }

  /** Every deliverable across projects, filtered by line, project, owner, status... with per-line counts for the tabs. */
  async allDeliverables(eid: string, actor: AuthUser, q: { kind?: string; projectId?: string; ownerId?: string; statusCategory?: string; overdue?: string; blocked?: string; mine?: string; q?: string; page?: number; limit?: number }) {
    const base: any = { enterpriseId: oid(eid), isHidden: { $ne: true }, kind: { $in: LINE_KEYS.filter((k) => lineEnabled(actor, k)) }, $and: [this.visibleFilter(actor)] };
    if (!this.canSeeAll(actor)) base.projectId = { $in: await this.assignedProjectIds(eid, actor.sub) };
    if (q.projectId) base.projectId = oid(q.projectId);
    if (q.ownerId) base.ownerId = oid(q.ownerId);
    if (q.mine === 'true') base.$and.push({ $or: [{ ownerId: oid(actor.sub) }, { collaboratorIds: oid(actor.sub) }] });
    if (q.q) base.name = new RegExp(escapeRegex(q.q), 'i');
    const open = ['todo', 'active', 'blocked'];
    if (q.statusCategory) base.statusCategory = q.statusCategory === 'open' ? { $in: open } : q.statusCategory;
    if (q.overdue === 'true') Object.assign(base, { dueDate: { $lt: new Date().toISOString().slice(0, 10) }, statusCategory: { $in: open } });
    if (q.blocked === 'true') {
      const cand = await this.deliverables.find({ ...base, 'dependsOn.0': { $exists: true } }).select('dependsOn').limit(5000).lean();
      const depIds = [...new Set(cand.flatMap((c: any) => c.dependsOn.map(String)))];
      const deps = new Map((await this.deliverables.find({ _id: { $in: depIds.map(oid) } }).select('statusCategory').lean()).map((d: any) => [String(d._id), d.statusCategory]));
      base._id = { $in: cand.filter((c: any) => c.dependsOn.some((d: any) => !SATISFIED.includes(deps.get(String(d)) ?? 'done'))).map((c: any) => c._id) };
    }
    const filter = q.kind ? { ...base, kind: q.kind } : base;
    const page = q.page ?? 1;
    const limit = Math.min(q.limit ?? 50, 200);
    const [rows, total, counts] = await Promise.all([
      this.deliverables.find(filter).sort({ updatedAt: -1 }).skip((page - 1) * limit).limit(limit).lean(),
      this.deliverables.countDocuments(filter),
      this.deliverables.aggregate([{ $match: base }, { $group: { _id: '$kind', n: { $sum: 1 } } }]),
    ]);
    const deps = await this.deliverables.find({ _id: { $in: rows.flatMap((r: any) => r.dependsOn ?? []) } }).lean();
    const projects = await this.projects.find({ _id: { $in: rows.map((r: any) => r.projectId) } }).select('name code workflowId').lean();
    const pm = new Map(projects.map((p: any) => [String(p._id), p]));
    const out: any[] = [];
    for (const [wfId, group] of new Map<string, any[]>(rows.reduce((m: Map<string, any[]>, r: any) => { const k = String(pm.get(String(r.projectId))?.workflowId ?? ''); m.set(k, [...(m.get(k) ?? []), r]); return m; }, new Map())).entries()) {
      const wf = await this.workflowFor(eid, wfId ? oid(wfId) : null);
      const dec = await this.decorate(eid, [...group, ...deps.filter((d: any) => group.some((g: any) => (g.dependsOn ?? []).some((x: any) => eq(x, d._id))))], wf);
      out.push(...dec.filter((d: any) => group.some((g: any) => eq(g._id, d.id))));
    }
    const order = new Map(rows.map((r: any, i: number) => [String(r._id), i]));
    out.sort((a, b) => (order.get(a.id) ?? 0) - (order.get(b.id) ?? 0));
    return { items: out.map((d) => ({ ...d, project: { id: String(d.projectId), name: pm.get(String(d.projectId))?.name, code: pm.get(String(d.projectId))?.code } })), total, page, limit, counts: Object.fromEntries(LINE_KEYS.map((k) => [k, counts.find((c) => c._id === k)?.n ?? 0])), lines: this.linesFor(actor, await this.assignedKinds(actor)) };
  }

  async getDeliverable(eid: string, actor: AuthUser, id: string) {
    const d = await this.deliverables.findOne({ _id: oid(id), enterpriseId: oid(eid) }).lean();
    if (!d) throw new NotFoundException('Deliverable not found');
    this.assertCanViewDeliverable(actor, d as any);
    const p = await this.assertProjectAccess(eid, actor, String(d.projectId));
    const wf = await this.workflowFor(eid, p.workflowId);
    const siblings = await this.deliverables.find({ projectId: d.projectId, _id: { $in: d.dependsOn ?? [] } }).lean();
    const [dec] = await this.decorate(eid, [d, ...siblings], wf);
    return { ...dec, dependencies: (await this.decorate(eid, siblings, wf)).map((s) => ({ id: s.id, name: s.name, status: s.status, statusName: s.statusName, statusCategory: s.statusCategory })), project: { id: String(p._id), name: p.name, code: p.code }, workflow: wf };
  }

  private async assertDependenciesValid(eid: string, projectId: Types.ObjectId, selfId: Types.ObjectId | null, dependsOn: Types.ObjectId[]) {
    if (selfId && dependsOn.some((d) => eq(d, selfId))) throw new BadRequestException('A deliverable cannot depend on itself');
    if (!dependsOn.length) return;
    const all = await this.deliverables.find({ enterpriseId: oid(eid), projectId }).select('dependsOn').lean();
    const known = new Set(all.map((a) => String(a._id)));
    if (dependsOn.some((d) => !known.has(String(d)))) throw new BadRequestException('Dependencies must belong to the same project');
    if (!selfId) return;
    // cycle: can we reach selfId from any new dependency following dependsOn edges?
    const edges = new Map(all.map((a) => [String(a._id), (a.dependsOn ?? []).map(String)]));
    edges.set(String(selfId), dependsOn.map(String));
    const stack = [...dependsOn.map(String)];
    const seen = new Set<string>();
    while (stack.length) {
      const cur = stack.pop()!;
      if (cur === String(selfId)) throw new BadRequestException('That dependency would create a loop');
      if (seen.has(cur)) continue;
      seen.add(cur);
      stack.push(...(edges.get(cur) ?? []));
    }
  }

  /** Throws unless this person manages deliverables of that line (and the line exists in this enterprise). */
  assertCanManage(actor: AuthUser, kind: LineKey) {
    if (!lineEnabled(actor, kind)) throw new BadRequestException(`${lineLabel(kind)} deliverables are not enabled for your enterprise`);
    if (!canManageLine(actor, kind)) throw new ForbiddenException(`You do not have permission to manage ${lineLabel(kind)} deliverables`);
  }

  async createDeliverable(eid: string, actor: AuthUser, projectId: string, dto: any) {
    const p = await this.assertProjectAccess(eid, actor, projectId);
    // the line is the person's choice; if they manage only one, that is the default
    const mine = manageableLines(actor);
    const kind: LineKey = dto.kind ?? defaultLine(actor, mine);
    this.assertCanManage(actor, kind);
    const wf = await this.workflowFor(eid, p.workflowId);
    const initial = wf.statuses.find((s) => s.category === 'todo')!;
    const dependsOn = oids(dto.dependsOn ?? []);
    await this.assertDependenciesValid(eid, p._id, null, dependsOn);
    const last = await this.deliverables.findOne({ projectId: p._id }).sort({ order: -1 }).select('order').lean();
    if (dto.bomId && kind !== 'furniture') throw new BadRequestException('A bill of materials only applies to factory deliverables');
    // furniture is produced at a plant; its owner is the production in-charge there
    let plantId: Types.ObjectId | null = null;
    if (kind === 'furniture') {
      plantId = dto.plantId ? (await this.plants.plantOrFail(eid, dto.plantId))._id : await this.plants.onlyPlant(eid);
      if (!plantId) throw new BadRequestException('Choose the plant that produces this deliverable');
      if (dto.ownerId) await this.plants.assertEligible(eid, dto.ownerId, 'production_incharge', plantId);
    } else if (dto.plantId) throw new BadRequestException('Only factory deliverables have a plant');
    const d = await this.deliverables.create({
      ...dto,
      kind,
      enterpriseId: oid(eid),
      projectId: p._id,
      status: initial.key,
      statusCategory: initial.category,
      ownerId: oidOrNull(dto.ownerId),
      collaboratorIds: oids(dto.collaboratorIds ?? []),
      dependsOn,
      bomId: oidOrNull(dto.bomId),
      plantId,
      order: (last?.order ?? -1) + 1,
      createdBy: oid(actor.sub),
    });
    if (d.ownerId && !eq(d.ownerId, actor.sub)) await this.notifications.notify(eid, [d.ownerId], { type: 'deliverable.assigned', title: `You were assigned "${d.name}"`, body: p.name, link: `/projects/${p._id}?d=${d._id}` });
    return d;
  }

  async updateDeliverable(eid: string, actor: AuthUser, id: string, dto: any) {
    const d = await this.deliverables.findOne({ _id: oid(id), enterpriseId: oid(eid) });
    if (!d) throw new NotFoundException('Deliverable not found');
    const p = await this.assertProjectAccess(eid, actor, String(d.projectId));
    this.assertCanManage(actor, d.kind ?? 'studio');
    const { ownerId, collaboratorIds, dependsOn, bomId, plantId, kind: _kind, ...rest } = dto;
    if (bomId && (d.kind ?? 'studio') !== 'furniture') throw new BadRequestException('A bill of materials only applies to factory deliverables');
    if (plantId !== undefined) {
      if ((d.kind ?? 'studio') !== 'furniture') throw new BadRequestException('Only factory deliverables have a plant');
      d.plantId = (await this.plants.plantOrFail(eid, plantId))._id;
    }
    // a new production in-charge, or the same one at another plant, must be allowed there
    const nextOwner = ownerId !== undefined ? ownerId : plantId !== undefined && d.ownerId ? String(d.ownerId) : null;
    if ((d.kind ?? 'studio') === 'furniture' && nextOwner && !(ownerId !== undefined && eq(ownerId, d.ownerId) && plantId === undefined)) await this.plants.assertEligible(eid, nextOwner, 'production_incharge', d.plantId);
    if (dependsOn) {
      const deps = oids(dependsOn);
      await this.assertDependenciesValid(eid, d.projectId, d._id, deps);
      d.dependsOn = deps;
    }
    Object.assign(d, Object.fromEntries(Object.entries(rest).filter(([, v]) => v !== undefined)));
    if (bomId !== undefined) d.bomId = oidOrNull(bomId);
    const prevOwner = d.ownerId;
    if (ownerId !== undefined) d.ownerId = oidOrNull(ownerId);
    const prevCollabs = new Set(d.collaboratorIds.map(String));
    if (collaboratorIds) d.collaboratorIds = oids(collaboratorIds);
    await d.save();

    if (ownerId !== undefined && d.ownerId && !eq(d.ownerId, prevOwner) && !eq(d.ownerId, actor.sub)) {
      await this.notifications.notify(eid, [d.ownerId], { type: 'deliverable.assigned', title: `You were assigned "${d.name}"`, body: p.name, link: `/projects/${p._id}?d=${d._id}` });
    }
    if (collaboratorIds) {
      const now = new Set(d.collaboratorIds.map(String));
      const added = [...now].filter((x) => !prevCollabs.has(x));
      const removed = [...prevCollabs].filter((x) => !now.has(x));
      const names = await this.users.refs([...added, ...removed]);
      for (const a of added) await this.systemComment(eid, 'deliverable', d._id, actor, `${names.get(a)?.name ?? 'Someone'} was added as a collaborator`);
      for (const r of removed) await this.systemComment(eid, 'deliverable', d._id, actor, `${names.get(r)?.name ?? 'Someone'} was removed as a collaborator`);
      if (added.length) await this.notifications.notify(eid, added.filter((x) => x !== actor.sub), { type: 'deliverable.collaborator', title: `You were added to "${d.name}"`, body: p.name, link: `/projects/${p._id}?d=${d._id}` });
    }
    return d;
  }

  /** The manual "m of n" progress of a deliverable: its owner / collaborators (or a manager) keep it up; logged on the deliverable. */
  async setProgress(eid: string, actor: AuthUser, id: string, dto: { done?: number | null; total?: number | null; unit?: string }) {
    const d = await this.deliverables.findOne({ _id: oid(id), enterpriseId: oid(eid) });
    if (!d) throw new NotFoundException('Deliverable not found');
    await this.assertProjectAccess(eid, actor, String(d.projectId));
    const involved = eq(d.ownerId, actor.sub) || d.collaboratorIds.some((c) => eq(c, actor.sub));
    if (!canManageLine(actor, d.kind ?? 'studio') && !(actor.permissions.has('deliverables.update') && involved)) throw new ForbiddenException('Only the owner / collaborators (or a manager) can update the progress');
    const before = d.progressTotal ? `${d.progressDone ?? 0} of ${d.progressTotal}${d.progressUnit ? ` ${d.progressUnit}` : ''}` : 'by status';
    const clear = (dto.total === null || dto.total === undefined) && (dto.done === null || dto.done === undefined);
    if (clear) Object.assign(d, { progressDone: null, progressTotal: null, progressUnit: undefined });
    else {
      const total = dto.total ?? d.progressTotal;
      if (!total || total <= 0) throw new BadRequestException('Say out of how many (n) - it must be above 0');
      const done = dto.done ?? d.progressDone ?? 0;
      if (done < 0 || done > total + 1e-9) throw new BadRequestException(`Done (${done}) must be between 0 and ${total}`);
      Object.assign(d, { progressDone: done, progressTotal: total, progressUnit: dto.unit !== undefined ? dto.unit.trim() || undefined : d.progressUnit });
    }
    await d.save();
    const after = d.progressTotal ? `${d.progressDone} of ${d.progressTotal}${d.progressUnit ? ` ${d.progressUnit}` : ''} (${deliverablePct(d)}%)` : 'by status';
    if (before !== after) await this.systemComment(eid, 'deliverable', d._id, actor, `Progress: ${before} → ${after}`);
    return this.getDeliverable(eid, actor, id);
  }

  /** Relative weights of a project's deliverables in its progress - only those who manage the project set them. */
  async setWeights(eid: string, actor: AuthUser, projectId: string, weights: Array<{ deliverableId: string; weight: number }>) {
    const p = await this.assertProjectAccess(eid, actor, projectId);
    const ds = await this.deliverables.find({ enterpriseId: oid(eid), projectId: p._id, _id: { $in: weights.map((w) => oid(w.deliverableId)) } });
    if (ds.length !== new Set(weights.map((w) => w.deliverableId)).size) throw new BadRequestException('Every deliverable must belong to this project');
    for (const w of weights) {
      const d = ds.find((x) => eq(x._id, w.deliverableId))!;
      const was = weightOf(d), now = Math.round(w.weight * 100) / 100;
      if (Math.abs(was - now) < 1e-9) continue;
      d.weight = now;
      await d.save();
      await this.systemComment(eid, 'deliverable', d._id, actor, `Weight in the project's progress: ${was} → ${now}`);
    }
    this.audit.record(actor, 'project.weights', 'project', p._id, { count: weights.length });
    return this.listDeliverables(eid, actor, projectId);
  }

  async setStatus(eid: string, actor: AuthUser, id: string, statusKey: string, force = false) {
    const d = await this.deliverables.findOne({ _id: oid(id), enterpriseId: oid(eid) });
    if (!d) throw new NotFoundException('Deliverable not found');
    const p = await this.assertProjectAccess(eid, actor, String(d.projectId));
    const canManage = canManageLine(actor, d.kind ?? 'studio');
    const involved = eq(d.ownerId, actor.sub) || d.collaboratorIds.some((c) => eq(c, actor.sub));
    if (!canManage && !(actor.permissions.has('deliverables.update') && involved)) throw new ForbiddenException('Only the owner / collaborators (or a manager) can change the status');

    const wf = await this.workflowFor(eid, p.workflowId);
    const target = wf.statuses.find((s) => s.key === statusKey);
    if (!target) throw new BadRequestException('Unknown status');
    if (target.key === d.status) return d;

    if (['active', 'done'].includes(target.category) && !SATISFIED.includes(d.statusCategory)) {
      const deps = await this.deliverables.find({ _id: { $in: d.dependsOn } }).select('name statusCategory').lean();
      const open = deps.filter((x) => !SATISFIED.includes(x.statusCategory));
      if (open.length && !(force && canManage)) {
        throw new ConflictException({ message: `Waiting on: ${open.map((o) => o.name).join(', ')}`, code: 'BLOCKED_BY_DEPENDENCY', blockedBy: open.map((o) => ({ id: String(o._id), name: o.name })) });
      }
    }
    const from = wf.statuses.find((s) => s.key === d.status);
    const wasSatisfied = SATISFIED.includes(d.statusCategory);
    d.status = target.key;
    d.statusCategory = target.category;
    d.completedAt = target.category === 'done' ? new Date() : undefined;
    await d.save();
    await this.systemComment(eid, 'deliverable', d._id, actor, `Status changed: ${from?.name ?? d.status} → ${target.name}`);

    const notify = [d.ownerId, ...d.collaboratorIds].filter((x) => x && !eq(x, actor.sub));
    await this.notifications.notify(eid, notify, { type: 'deliverable.status', title: `"${d.name}" is now ${target.name}`, body: `${p.name} · by ${actor.name}`, link: `/projects/${p._id}?d=${d._id}` });

    // newly satisfied -> tell the owners of dependants that just became unblocked
    if (!wasSatisfied && SATISFIED.includes(target.category)) {
      const dependants = await this.deliverables.find({ enterpriseId: oid(eid), projectId: d.projectId, dependsOn: d._id }).lean();
      if (dependants.length) {
        const allDeps = await this.deliverables.find({ _id: { $in: [...new Set(dependants.flatMap((x) => x.dependsOn.map(String)))].map(oid) } }).select('statusCategory').lean();
        const cat = new Map(allDeps.map((x) => [String(x._id), x.statusCategory]));
        for (const dep of dependants) {
          if (SATISFIED.includes(dep.statusCategory)) continue;
          if (dep.dependsOn.every((x) => SATISFIED.includes(cat.get(String(x)) as StatusCategory))) {
            await this.notifications.notify(eid, [dep.ownerId, ...dep.collaboratorIds], { type: 'deliverable.unblocked', title: `"${dep.name}" is ready to start`, body: `"${d.name}" was completed`, link: `/projects/${p._id}?d=${dep._id}` });
          }
        }
      }
    }
    return d;
  }

  async reorder(eid: string, actor: AuthUser, projectId: string, ids: string[]) {
    const p = await this.assertProjectAccess(eid, actor, projectId);
    const kinds = new Set((await this.deliverables.find({ _id: { $in: ids.map(oid) }, projectId: p._id }).select('kind').lean()).map((d: any) => (d.kind ?? 'studio') as LineKey));
    kinds.forEach((k) => this.assertCanManage(actor, k));
    await this.deliverables.bulkWrite(ids.map((id, i) => ({ updateOne: { filter: { _id: oid(id), enterpriseId: oid(eid), projectId: p._id }, update: { order: i } } })));
    return { ok: true };
  }

  async removeDeliverable(eid: string, actor: AuthUser, id: string) {
    const d = await this.deliverables.findOne({ _id: oid(id), enterpriseId: oid(eid) });
    if (!d) throw new NotFoundException('Deliverable not found');
    await this.assertProjectAccess(eid, actor, String(d.projectId));
    this.assertCanManage(actor, d.kind ?? 'studio');
    if (d.materialCost > 0 || d.laborCost > 0 || d.trackedMinutes > 0) {
      d.isHidden = true; // has real cost / time history: archive instead of erasing the books
      await d.save();
      return { ok: true, archived: true };
    }
    await this.deliverables.updateMany({ projectId: d.projectId, dependsOn: d._id }, { $pull: { dependsOn: d._id } });
    await this.comments.deleteMany({ entityType: 'deliverable', entityId: d._id });
    await d.deleteOne();
    this.audit.record(actor, 'deliverable.deleted', 'deliverable', id, { name: d.name });
    return { ok: true };
  }

  // ---------------------------------------------------------------- discussion

  private async systemComment(eid: string, entityType: 'deliverable' | 'project', entityId: Types.ObjectId, actor: AuthUser, body: string, session?: ClientSession) {
    await this.comments.create([{ enterpriseId: oid(eid), entityType, entityId, authorId: oid(actor.sub), authorName: actor.name, body, system: true }], { session });
  }

  async listComments(eid: string, actor: AuthUser, deliverableId: string, after?: string) {
    const d = await this.deliverables.findOne({ _id: oid(deliverableId), enterpriseId: oid(eid) }).select('projectId kind ownerId collaboratorIds').lean();
    if (!d) throw new NotFoundException();
    this.assertCanViewDeliverable(actor, d as any);
    await this.assertProjectAccess(eid, actor, String(d.projectId));
    const filter: any = { enterpriseId: oid(eid), entityType: 'deliverable', entityId: d._id };
    if (after) filter.createdAt = { $gt: new Date(after) };
    return this.comments.find(filter).sort({ createdAt: 1 }).limit(500);
  }

  async addComment(eid: string, actor: AuthUser, deliverableId: string, body: string, attachments: any[] = []) {
    const d = await this.deliverables.findOne({ _id: oid(deliverableId), enterpriseId: oid(eid) });
    if (!d) throw new NotFoundException();
    this.assertCanViewDeliverable(actor, d as any);
    const p = await this.assertProjectAccess(eid, actor, String(d.projectId));
    if (!body?.trim() && !attachments.length) throw new BadRequestException('Write something or attach a file');
    const c = await this.comments.create({ enterpriseId: oid(eid), entityType: 'deliverable', entityId: d._id, authorId: oid(actor.sub), authorName: actor.name, body: body?.trim() ?? '', attachments, system: false });
    d.lastCommentAt = new Date();
    await d.save();
    await this.markers.updateOne({ userId: oid(actor.sub), entityId: d._id }, { enterpriseId: oid(eid), lastReadAt: new Date() }, { upsert: true });
    await this.notifications.notify(eid, [d.ownerId, ...d.collaboratorIds, p.ownerId].filter((x) => x && !eq(x, actor.sub)), { type: 'deliverable.comment', title: `${actor.name} commented on "${d.name}"`, body: (body ?? '').slice(0, 140), link: `/projects/${p._id}?d=${d._id}` });
    return c;
  }

  async markRead(eid: string, actor: AuthUser, deliverableId: string) {
    await this.markers.updateOne({ userId: oid(actor.sub), entityId: oid(deliverableId) }, { enterpriseId: oid(eid), lastReadAt: new Date() }, { upsert: true });
    return { ok: true };
  }

  /** deliverableId -> true when there are comments newer than the viewer's last read */
  async unread(eid: string, actor: AuthUser, projectId: string) {
    const p = await this.assertProjectAccess(eid, actor, projectId);
    const ds = await this.deliverables.find({ projectId: p._id, lastCommentAt: { $exists: true } }).select('lastCommentAt').lean();
    const marks = await this.markers.find({ userId: oid(actor.sub), entityId: { $in: ds.map((d) => d._id) } }).lean();
    const m = new Map(marks.map((x) => [String(x.entityId), x.lastReadAt]));
    const out: Record<string, boolean> = {};
    for (const d of ds) out[String(d._id)] = !m.get(String(d._id)) || m.get(String(d._id))! < d.lastCommentAt!;
    return out;
  }

  // ---------------------------------------------------------------- dashboards

  async myWork(eid: string, actor: AuthUser) {
    const items = await this.deliverables
      .find({ enterpriseId: oid(eid), isHidden: { $ne: true }, statusCategory: { $in: ['todo', 'active', 'blocked'] }, $or: [{ ownerId: oid(actor.sub) }, { collaboratorIds: oid(actor.sub) }] })
      .sort({ dueDate: 1 })
      .limit(100)
      .lean();
    const projects = await this.projects.find({ _id: { $in: items.map((i) => i.projectId) } }).select('name code workflowId').lean();
    const pm = new Map(projects.map((p) => [String(p._id), p]));
    return items.map((d: any) => ({ ...d, id: String(d._id), _id: undefined, project: { id: String(d.projectId), name: pm.get(String(d.projectId))?.name, code: pm.get(String(d.projectId))?.code } }));
  }

  // ---------------------------------------------------------------- cost booking (used by inventory / time / labour)

  /**
   * Adds material / labour cost (and minutes) to the work it was spent on: a deliverable, a production order (products,
   * same rules), or - material only - a project directly.
   */
  async bookCost(eid: string | Types.ObjectId, target: { deliverableId?: Types.ObjectId | string | null; projectId?: Types.ObjectId | string | null; productionOrderId?: Types.ObjectId | string | null }, delta: { material?: number; labor?: number; minutes?: number }, session?: ClientSession) {
    const inc: any = {};
    const total = (delta.material ?? 0) + (delta.labor ?? 0);
    if (target.productionOrderId) {
      if (delta.material) inc.materialCost = r4(delta.material);
      if (delta.labor) inc.laborCost = r4(delta.labor);
      if (total) inc.totalCost = r4(total);
      if (delta.minutes) inc.trackedMinutes = delta.minutes;
      if (Object.keys(inc).length) await this.productionOrders.updateOne({ _id: oid(target.productionOrderId), enterpriseId: oid(eid) }, { $inc: inc }, { session });
    } else if (target.deliverableId) {
      if (delta.material) inc.materialCost = r4(delta.material);
      if (delta.labor) inc.laborCost = r4(delta.labor);
      if (total) inc.totalCost = r4(total);
      if (delta.minutes) inc.trackedMinutes = delta.minutes;
      if (Object.keys(inc).length) await this.deliverables.updateOne({ _id: oid(target.deliverableId), enterpriseId: oid(eid) }, { $inc: inc }, { session });
    } else if (target.projectId && delta.material) {
      await this.projects.updateOne({ _id: oid(target.projectId), enterpriseId: oid(eid) }, { $inc: { directMaterialCost: r4(delta.material) } }, { session });
    }
  }

  /** Used by other modules to validate and label a work target. */
  /** deliverable id -> name, for screens that list documents tied to deliverables */
  async deliverableNames(ids: Array<Types.ObjectId | string>) {
    const rows = ids.length ? await this.deliverables.find({ _id: { $in: ids.map((i) => oid(String(i))) } }).select('name').lean() : [];
    return new Map(rows.map((d: any) => [String(d._id), d.name as string]));
  }

  async resolveTarget(eid: string, deliverableId?: string | null, projectId?: string | null) {
    if (deliverableId) {
      const d = await this.deliverables.findOne({ _id: oid(deliverableId), enterpriseId: oid(eid) }).lean();
      if (!d) throw new NotFoundException('Deliverable not found');
      const p = await this.projects.findById(d.projectId).select('name code').lean();
      return { deliverable: d, project: p, deliverableId: d._id, projectId: d.projectId };
    }
    if (projectId) {
      const p = await this.projects.findOne({ _id: oid(projectId), enterpriseId: oid(eid) }).lean();
      if (!p) throw new NotFoundException('Project not found');
      return { deliverable: null, project: p, deliverableId: null, projectId: p._id };
    }
    return { deliverable: null, project: null, deliverableId: null, projectId: null };
  }
}
