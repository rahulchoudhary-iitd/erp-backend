import { BadRequestException, ForbiddenException, Injectable } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { AuthContextService } from '../auth/auth-context.service';
import { AuthUser } from '../common/decorators';
import { eq, oid } from '../common/db/objectid';
import { NotificationsService } from '../notifications/notifications.service';
import { User } from '../org/org.schemas';
import { P } from './exec-access';
import { ExecSite, ExecStore, supervises } from './execution.schemas';

/**
 * The people a site or store can be given. A person is eligible for a role when their role carries the matching
 * "Can be a ..." permission (the older blanket permission of the same job also counts, so existing setups keep working).
 */
export const EXEC_ROLE = {
  supervisor: { label: 'site supervisor', perms: ['execution.site_supervisor', 'execution.request'] },
  project_manager: { label: 'project manager', perms: ['execution.project_manager', 'execution.approve_pm'] },
  procurement_manager: { label: 'procurement manager', perms: ['execution.procurement_manager', 'execution.approve_procurement'] },
  store_manager: { label: 'store manager', perms: ['execution.store_manager', 'execution.store'] },
} as const;
export type ExecRole = keyof typeof EXEC_ROLE;

const has = (a: AuthUser, ...ps: string[]) => ps.some((p) => a.permissions.has(p));

/** Where a person works: the sites they supervise, manage or procure for, and the stores they run. */
export interface ExecScope {
  /** sees everything (view-all, or one of the blanket jobs) - no narrowing */
  all: boolean;
  supervised: Types.ObjectId[];
  managed: Types.ObjectId[];
  procured: Types.ObjectId[];
  /** every site they have a part in */
  projects: Types.ObjectId[];
  stores: Types.ObjectId[];
}

/**
 * Who may act on, and who sees, each site and store. Acting is by assignment (supervisor / project manager /
 * procurement manager of the site, manager of the store) or by a blanket permission; seeing follows the same lines,
 * widened to the related documents a person needs in order to understand their own work.
 */
@Injectable()
export class ExecScopeService {
  constructor(
    @InjectModel(ExecSite.name) private readonly sites: Model<ExecSite>,
    @InjectModel(ExecStore.name) private readonly stores: Model<ExecStore>,
    @InjectModel(User.name) private readonly users: Model<User>,
    private readonly ctx: AuthContextService,
    private readonly notifications: NotificationsService,
  ) {}

  /** Sees every site, request and store without being assigned to any. */
  seesAll(a: AuthUser) {
    return has(a, P.viewAll, P.approveProcurement, P.store);
  }

  /** Sees every site in lists: the blanket jobs, or a job that spans sites (BOQs, work orders, costs, assigning, items). */
  seesAllSites(a: AuthUser) {
    return this.seesAll(a) || has(a, P.boqPrepare, P.boqApprove, P.viewCosts, P.woCreate, P.woApprove, P.configure, 'execution.assign', 'execution.catalog', 'execution.allocate');
  }

  async scope(eid: string, a: AuthUser): Promise<ExecScope> {
    const uid = oid(a.sub);
    const rows = await this.sites.find({ enterpriseId: oid(eid), $or: [{ supervisorIds: uid }, { managerId: uid }, { procurementManagerId: uid }] }).select('projectId supervisorIds managerId procurementManagerId').lean();
    const supervised = rows.filter((s) => supervises(s, a.sub)).map((s) => s.projectId);
    const managed = rows.filter((s) => eq(s.managerId ?? '', a.sub)).map((s) => s.projectId);
    const procured = has(a, ...EXEC_ROLE.procurement_manager.perms) ? rows.filter((s) => eq(s.procurementManagerId ?? '', a.sub)).map((s) => s.projectId) : [];
    const stores = has(a, ...EXEC_ROLE.store_manager.perms) ? (await this.stores.find({ enterpriseId: oid(eid), managerId: uid }).select('_id').lean()).map((s) => s._id) : [];
    const seen = new Set<string>();
    const projects = [...supervised, ...managed, ...procured].filter((p) => !seen.has(String(p)) && !!seen.add(String(p)));
    return { all: this.seesAll(a), supervised, managed, procured, projects, stores };
  }

  // ---------------------------------------------------------------- acting

  /** Level 2 of a site: its procurement manager, or someone holding the blanket procurement permission. */
  async isProcurementOf(eid: string, a: AuthUser, projectId: Types.ObjectId | string) {
    if (a.permissions.has(P.approveProcurement)) return true;
    if (!has(a, ...EXEC_ROLE.procurement_manager.perms)) return false;
    const s = await this.sites.findOne({ enterpriseId: oid(eid), projectId: oid(projectId) }).select('procurementManagerId').lean();
    return !!s?.procurementManagerId && eq(s.procurementManagerId, a.sub);
  }
  async assertProcurementOf(eid: string, a: AuthUser, projectId: Types.ObjectId | string, projectName: string | undefined, what: string) {
    if (await this.isProcurementOf(eid, a, projectId)) return;
    throw new ForbiddenException(`Only the procurement manager of ${projectName ?? 'this site'} can ${what}`);
  }

  /** Someone who procures for at least one site (or for all), e.g. to approve a store PO. */
  isProcurementManager(a: AuthUser) {
    return has(a, ...EXEC_ROLE.procurement_manager.perms);
  }

  /** The store's manager, or someone holding the blanket store permission. */
  async managesStore(eid: string, a: AuthUser, storeId: Types.ObjectId | string | null | undefined) {
    if (a.permissions.has(P.store)) return true;
    if (!storeId || !has(a, ...EXEC_ROLE.store_manager.perms)) return false;
    return !!(await this.stores.exists({ _id: oid(storeId), enterpriseId: oid(eid), managerId: oid(a.sub) }));
  }
  /**
   * May this person change the quantities in a store (opening stock, adjustment)? Only the store's manager - and the Admin,
   * who holds every permission. A store with no manager yet cannot be changed by anyone else until one is set.
   * Returns why not, or null.
   */
  async stockChangeDenied(eid: string, a: AuthUser, storeId: Types.ObjectId | string): Promise<string | null> {
    const s = await this.stores.findOne({ _id: oid(storeId), enterpriseId: oid(eid) }).select('name managerId').lean();
    if (!s) return 'Unknown store';
    if (a.admin) return null;
    if (!s.managerId) return `${s.name} has no store manager yet - set one before any stock can be entered or adjusted`;
    return eq(s.managerId, a.sub) && has(a, ...EXEC_ROLE.store_manager.perms) ? null : `Only the store manager of ${s.name} can change its stock`;
  }
  async assertManagesStore(eid: string, a: AuthUser, storeId: Types.ObjectId | string | null | undefined, what: string) {
    if (await this.managesStore(eid, a, storeId)) return;
    const s = storeId ? await this.stores.findById(storeId).select('name').lean() : null;
    throw new ForbiddenException(`Only the store manager of ${s?.name ?? 'this store'} can ${what}`);
  }

  // ---------------------------------------------------------------- stores

  async storeOrFail(eid: string, id: Types.ObjectId | string, needOpen = true) {
    const s = await this.stores.findOne({ _id: oid(id), enterpriseId: oid(eid) }).lean();
    if (!s) throw new BadRequestException('Unknown store');
    if (needOpen && !s.active) throw new BadRequestException(`${s.name} is closed`);
    return s;
  }
  /** The store that receives anything arriving without a store named: the default store, else the first open one. */
  async defaultStore(eid: string) {
    const s = (await this.stores.findOne({ enterpriseId: oid(eid), active: true, isDefault: true }).lean()) ?? (await this.stores.findOne({ enterpriseId: oid(eid), active: true }).sort({ createdAt: 1 }).lean());
    if (s) return s;
    const made = await this.stores.create({ enterpriseId: oid(eid), name: 'Central store', code: 'MAIN', isDefault: true, active: true });
    return made.toObject();
  }
  /** The store to use: the one named (must be open), else the default store. */
  async storeFor(eid: string, storeId?: string | Types.ObjectId | null) {
    return storeId ? this.storeOrFail(eid, storeId) : this.defaultStore(eid);
  }

  // ---------------------------------------------------------------- eligibility

  /** Can this person be given the role: active, and carrying the matching "Can be ..." permission. */
  async assertEligible(eid: string, userId: string, role: ExecRole) {
    const u = await this.users.findOne({ _id: oid(userId), enterpriseId: oid(eid) }).select('name status').lean();
    const c = u && u.status !== 'disabled' ? await this.ctx.load(eid, userId) : null;
    if (!u || !c) throw new BadRequestException('That person is not active in your organisation');
    const r = EXEC_ROLE[role];
    if (!r.perms.some((p) => c.permissions.includes(p))) throw new BadRequestException(`${u.name} cannot be a ${r.label}: their role does not have the "Can be a ${r.label}" permission`);
    return u;
  }

  /** People who can be put in the role (for pickers). */
  async eligible(eid: string, role: ExecRole) {
    const people = await this.users.find({ enterpriseId: oid(eid), status: { $ne: 'disabled' } }).select('name designation').sort({ name: 1 }).lean();
    const out: Array<{ id: string; name: string; designation: string | null }> = [];
    for (const p of people) {
      const c = await this.ctx.load(eid, String(p._id));
      if (c && EXEC_ROLE[role].perms.some((x) => c.permissions.includes(x))) out.push({ id: String(p._id), name: p.name, designation: p.designation ?? null });
    }
    return out;
  }

  // ---------------------------------------------------------------- telling the right people

  /** The site's procurement manager; sites without one fall back to whoever holds the blanket procurement permission. */
  async notifyProcurement(eid: string, projectId: Types.ObjectId | string, n: Parameters<NotificationsService['notify']>[2], exceptUserId?: string, fallback: string[] = [P.approveProcurement]) {
    const s = await this.sites.findOne({ enterpriseId: oid(eid), projectId: oid(projectId) }).select('procurementManagerId').lean();
    if (s?.procurementManagerId) {
      if (String(s.procurementManagerId) !== exceptUserId) await this.notifications.notify(eid, [s.procurementManagerId], n);
      return;
    }
    await this.notifications.notifyPermission(eid, fallback, n, exceptUserId);
  }
  /** The store's manager; a store without one falls back to whoever holds the blanket store permission. */
  async notifyStore(eid: string, storeId: Types.ObjectId | string | null | undefined, n: Parameters<NotificationsService['notify']>[2], exceptUserId?: string) {
    const s = storeId ? await this.stores.findOne({ _id: oid(storeId), enterpriseId: oid(eid) }).select('managerId').lean() : null;
    if (s?.managerId) {
      if (String(s.managerId) !== exceptUserId) await this.notifications.notify(eid, [s.managerId], n);
      return;
    }
    await this.notifications.notifyPermission(eid, P.store, n, exceptUserId);
  }
}
