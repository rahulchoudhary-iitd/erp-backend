import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { track } from '../common/background';
import { AuthUser } from '../common/decorators';
import { eq, oid, oidOrNull } from '../common/db/objectid';
import { escapeRegex, sortSpec, defined } from '../common/utils/pagination';
import { AuditService } from '../audit/audit.service';
import { AuthContextService } from '../auth/auth-context.service';
import { AuthService } from '../auth/auth.service';
import { Enterprise, SuperAdmin } from '../platform/enterprise.schema';
import { CreateUserDto, UpdateUserDto, UserQuery } from './org.dto';
import { Department, Role, User } from './org.schemas';

export const USER_BIOMETRIC_CHANGED = 'user.biometric_changed';

@Injectable()
export class UsersService {
  constructor(
    @InjectModel(User.name) private readonly users: Model<User>,
    @InjectModel(Role.name) private readonly roles: Model<Role>,
    @InjectModel(Department.name) private readonly depts: Model<Department>,
    @InjectModel(Enterprise.name) private readonly enterprises: Model<Enterprise>,
    @InjectModel(SuperAdmin.name) private readonly supers: Model<SuperAdmin>,
    private readonly auth: AuthService,
    private readonly ctx: AuthContextService,
    private readonly audit: AuditService,
    private readonly events: EventEmitter2,
  ) {}

  async list(eid: string, q: UserQuery) {
    const filter: any = { enterpriseId: oid(eid) };
    if (q.departmentId) filter.departmentId = oid(q.departmentId);
    if (q.roleId) filter.roleId = oid(q.roleId);
    if (q.managerId) filter.managerId = oid(q.managerId);
    if (q.status) filter.status = q.status;
    if (q.q) {
      const re = new RegExp(escapeRegex(q.q), 'i');
      filter.$or = [{ name: re }, { email: re }, { employeeCode: re }, { designation: re }];
    }
    const page = q.page ?? 1;
    const limit = q.limit ?? 25;
    const [items, total] = await Promise.all([
      this.users.find(filter).sort(sortSpec(q.sort, ['name', 'createdAt', 'email', 'status'], { name: 1 })).skip((page - 1) * limit).limit(limit),
      this.users.countDocuments(filter),
    ]);
    return { items, total, page, limit };
  }

  /** Minimal people directory for pickers - available to every signed-in user. */
  async directory(eid: string, q?: string) {
    const filter: any = { enterpriseId: oid(eid), status: 'active' };
    if (q) filter.name = new RegExp(escapeRegex(q), 'i');
    const people = await this.users.find(filter).select('name email designation departmentId managerId').sort({ name: 1 }).limit(500).lean();
    return people.map((p: any) => ({ id: String(p._id), name: p.name, email: p.email, designation: p.designation, departmentId: p.departmentId ? String(p.departmentId) : null, managerId: p.managerId ? String(p.managerId) : null }));
  }

  async get(eid: string, id: string) {
    const u = await this.users.findOne({ _id: oid(id), enterpriseId: oid(eid) });
    if (!u) throw new NotFoundException('User not found');
    return u;
  }

  private async assertRefs(eid: string, dto: { roleId?: string; departmentId?: string | null; managerId?: string | null }, selfId?: string) {
    if (dto.roleId && !(await this.roles.exists({ _id: oid(dto.roleId), enterpriseId: oid(eid) }))) throw new BadRequestException('Unknown role');
    if (dto.departmentId && !(await this.depts.exists({ _id: oid(dto.departmentId), enterpriseId: oid(eid) }))) throw new BadRequestException('Unknown department');
    if (dto.managerId) {
      if (selfId && eq(dto.managerId, selfId)) throw new BadRequestException('A person cannot report to themselves');
      if (!(await this.users.exists({ _id: oid(dto.managerId), enterpriseId: oid(eid) }))) throw new BadRequestException('Unknown manager');
      if (selfId) {
        // refuse reporting cycles: walk up from the proposed manager
        let cur: Types.ObjectId | null | undefined = oid(dto.managerId);
        for (let i = 0; cur && i < 50; i++) {
          if (eq(cur, selfId)) throw new BadRequestException('That would create a reporting loop');
          const m: any = await this.users.findById(cur).select('managerId').lean();
          cur = m?.managerId;
        }
      }
    }
  }

  async create(eid: string, dto: CreateUserDto, actor: AuthUser) {
    await this.assertRefs(eid, dto);
    const email = dto.email.trim().toLowerCase();
    if ((await this.users.exists({ email })) || (await this.supers.exists({ email }))) throw new ConflictException('A user with this e-mail already exists');
    const { sendInvite, roleId, departmentId, managerId, shiftId, plantIds, allPlants, ...rest } = dto;
    if (plantIds?.length) await this.assertPlants(eid, plantIds);
    const user = await this.users.create({
      ...rest,
      plantIds: (plantIds ?? []).map(oid),
      allPlants: allPlants ?? !plantIds?.length,
      email,
      enterpriseId: oid(eid),
      roleId: oid(roleId),
      departmentId: oidOrNull(departmentId),
      managerId: oidOrNull(managerId),
      shiftId: oidOrNull(shiftId),
      status: 'invited',
    });
    let setPasswordUrl: string | undefined;
    const ent = await this.enterprises.findById(oid(eid)).lean();
    if (sendInvite !== false) setPasswordUrl = (await this.auth.sendInvite({ _id: user._id, email, name: user.name }, ent?.name ?? 'your workspace')).url;
    this.audit.record(actor, 'user.created', 'user', user._id, { email });
    if (user.biometricId) void track(this.events.emitAsync(USER_BIOMETRIC_CHANGED, { eid, userId: String(user._id), biometricId: user.biometricId }));
    return { user, setPasswordUrl };
  }

  async update(eid: string, id: string, dto: UpdateUserDto, actor: AuthUser) {
    const user = await this.get(eid, id);
    await this.assertRefs(eid, dto, id);
    if (dto.status === 'disabled' && eq(id, actor.sub)) throw new BadRequestException('You cannot disable your own account');
    if (dto.roleId || dto.status === 'disabled') await this.assertNotLastAdmin(eid, user, dto);

    const prevBio = user.biometricId;
    const { roleId, departmentId, managerId, shiftId, biometricId, exitDate, status, plantIds, allPlants, ...flat } = dto;
    Object.assign(user, defined(flat));
    if (plantIds !== undefined || allPlants !== undefined) {
      const nextAll = allPlants ?? user.allPlants !== false;
      const nextIds = plantIds !== undefined ? plantIds : (user.plantIds ?? []).map(String);
      if (plantIds?.length) await this.assertPlants(eid, plantIds);
      if (!nextAll) await this.assertNoRolesLeftBehind(eid, user._id, nextIds);
      user.allPlants = nextAll;
      user.plantIds = nextIds.map(oid) as any;
    }
    if (roleId) user.roleId = oid(roleId);
    if (departmentId !== undefined) user.departmentId = oidOrNull(departmentId);
    if (managerId !== undefined) user.managerId = oidOrNull(managerId);
    if (shiftId !== undefined) user.shiftId = oidOrNull(shiftId);
    if (biometricId !== undefined) user.biometricId = biometricId || undefined;
    if (exitDate !== undefined) user.exitDate = exitDate || undefined;
    if (status) user.status = status === 'active' && !(await this.hasPassword(user._id)) ? 'invited' : status;
    await user.save();
    await this.ctx.invalidateUser(eid, id);
    this.audit.record(actor, 'user.updated', 'user', user._id, { fields: Object.keys(dto) });
    if (biometricId !== undefined && biometricId !== prevBio) void track(this.events.emitAsync(USER_BIOMETRIC_CHANGED, { eid, userId: id, biometricId: user.biometricId }));
    return user;
  }

  private async assertPlants(eid: string, ids: string[]) {
    const n = await this.users.db.collection('plants').countDocuments({ enterpriseId: oid(eid), _id: { $in: ids.map(oid) } });
    if (n !== new Set(ids).size) throw new BadRequestException('Unknown plant');
  }

  /** Taking a plant away from someone who heads it, buys for it or runs one of its stores would leave the role orphaned. */
  private async assertNoRolesLeftBehind(eid: string, userId: Types.ObjectId, keep: string[]) {
    const db = this.users.db;
    const keepIds = keep.map(oid);
    const plant = await db.collection('plants').findOne({ enterpriseId: oid(eid), _id: { $nin: keepIds }, $or: [{ headId: userId }, { purchaseManagerId: userId }] });
    if (plant) throw new BadRequestException(`They are the ${eq(plant.headId, userId) ? 'plant head' : 'purchase manager'} of ${plant.name} - assign someone else there before removing the plant`);
    const store = await db.collection('stock_locations').findOne({ enterpriseId: oid(eid), managerId: userId, plantId: { $nin: keepIds } });
    if (store) throw new BadRequestException(`They are the store manager of ${store.name} - assign someone else there before removing its plant`);
  }

  private async hasPassword(id: Types.ObjectId) {
    const u = await this.users.findById(id).select('+passwordHash').lean();
    return !!u?.passwordHash;
  }

  private async assertNotLastAdmin(eid: string, user: User & { _id: Types.ObjectId }, dto: UpdateUserDto) {
    const sysRole = await this.roles.findOne({ enterpriseId: oid(eid), isSystem: true }).lean();
    if (!sysRole || !eq(user.roleId, sysRole._id)) return;
    const leaving = (dto.roleId && !eq(dto.roleId, sysRole._id)) || dto.status === 'disabled';
    if (!leaving) return;
    const others = await this.users.countDocuments({ enterpriseId: oid(eid), roleId: sysRole._id, status: { $ne: 'disabled' }, _id: { $ne: user._id } });
    if (others === 0) throw new BadRequestException('At least one active administrator is required');
  }

  async resendInvite(eid: string, id: string) {
    const user = await this.get(eid, id);
    const ent = await this.enterprises.findById(oid(eid)).lean();
    return this.auth.sendInvite({ _id: user._id, email: user.email, name: user.name }, ent?.name ?? 'your workspace');
  }

  /** id -> {id,name} for display; unknown ids are skipped. */
  async refs(ids: Array<Types.ObjectId | string | null | undefined>): Promise<Map<string, { id: string; name: string }>> {
    const uniq = [...new Set(ids.filter(Boolean).map(String))];
    if (!uniq.length) return new Map();
    const rows = await this.users.find({ _id: { $in: uniq.map(oid) } }).select('name').lean();
    return new Map(rows.map((r) => [String(r._id), { id: String(r._id), name: r.name }]));
  }

  /**
   * The person `userId` reports to, who has to act on their leave and regularisation requests. Throws a clear error when
   * nobody is set (or that person can no longer sign in), instead of letting the request land with nobody.
   */
  async requireManager(eid: string, userId: string, what: string) {
    const me = await this.users.findOne({ _id: oid(userId), enterpriseId: oid(eid) }).select('managerId').lean();
    if (!me?.managerId) throw new BadRequestException(`You cannot raise ${what} yet: nobody is set as the person you report to. Ask HR or an administrator to set your "Reports to".`);
    const m = await this.users.findOne({ _id: me.managerId, enterpriseId: oid(eid) }).select('name status').lean();
    if (!m || m.status === 'disabled') throw new BadRequestException(`You cannot raise ${what} yet: the person you report to${m ? ` (${m.name})` : ''} is no longer active. Ask HR or an administrator to update your "Reports to".`);
    return { id: m._id, name: m.name };
  }

  /** Whether this person exists in the enterprise and can still sign in. */
  async isActive(eid: string, userId: Types.ObjectId | string) {
    return !!(await this.users.exists({ _id: oid(userId), enterpriseId: oid(eid), status: { $ne: 'disabled' } }));
  }

  /** Everyone below `userId` in the reporting tree (direct reports first). */
  async reportIds(eid: string, userId: string, indirect = true): Promise<string[]> {
    const everyone = await this.users.find({ enterpriseId: oid(eid), managerId: { $ne: null } }).select('managerId').lean();
    const byManager = new Map<string, string[]>();
    for (const u of everyone) {
      const k = String(u.managerId);
      byManager.set(k, [...(byManager.get(k) ?? []), String(u._id)]);
    }
    const out: string[] = [];
    let frontier = byManager.get(userId) ?? [];
    const seen = new Set<string>([userId]);
    while (frontier.length) {
      const next: string[] = [];
      for (const id of frontier) {
        if (seen.has(id)) continue;
        seen.add(id);
        out.push(id);
        if (indirect) next.push(...(byManager.get(id) ?? []));
      }
      frontier = next;
    }
    return out;
  }
}
