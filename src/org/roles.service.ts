import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import { AuthUser } from '../common/decorators';
import { oid } from '../common/db/objectid';
import { AuditService } from '../audit/audit.service';
import { AuthContextService } from '../auth/auth-context.service';
import { starterRolePlan } from './role-templates';
import { ALL_PERMISSION_KEYS } from '../platform/modules.catalog';
import { Department, Role, User } from './org.schemas';
import { DepartmentDto, RoleDto } from './org.dto';

@Injectable()
export class RolesService {
  constructor(
    @InjectModel(Role.name) private readonly roles: Model<Role>,
    @InjectModel(User.name) private readonly users: Model<User>,
    private readonly ctx: AuthContextService,
    private readonly audit: AuditService,
  ) {}

  async list(eid: string) {
    const roles = await this.roles.find({ enterpriseId: oid(eid) }).sort({ isSystem: -1, name: 1 }).lean();
    const counts = await this.users.aggregate([{ $match: { enterpriseId: oid(eid) } }, { $group: { _id: '$roleId', n: { $sum: 1 } } }]);
    const m = new Map(counts.map((c) => [String(c._id), c.n]));
    return roles.map((r: any) => ({ ...r, id: String(r._id), _id: undefined, userCount: m.get(String(r._id)) ?? 0 }));
  }

  private clean(perms: string[]) {
    const bad = perms.filter((p) => !ALL_PERMISSION_KEYS.has(p));
    if (bad.length) throw new BadRequestException(`Unknown permissions: ${bad.join(', ')}`);
    return [...new Set(perms)];
  }

  /** Adds every starter role this enterprise does not have yet (limited to its enabled modules). Existing roles are never touched. */
  async addStarterRoles(eid: string, actor: AuthUser) {
    const existing = await this.roles.find({ enterpriseId: oid(eid) }).select('name').lean();
    const plan = starterRolePlan(existing.map((r) => r.name), [...actor.modules], { all: true });
    if (plan.create.length) await this.roles.insertMany(plan.create.map((t) => ({ enterpriseId: oid(eid), name: t.name, description: t.description, permissions: t.permissions, isSystem: false })));
    this.audit.record(actor, 'role.starter_added', 'role', undefined, { created: plan.create.map((t) => t.name) });
    return { created: plan.create.map((t) => t.name) };
  }

  async create(eid: string, dto: RoleDto, actor: AuthUser) {
    if (await this.roles.exists({ enterpriseId: oid(eid), name: dto.name })) throw new ConflictException('A role with this name already exists');
    const r = await this.roles.create({ enterpriseId: oid(eid), name: dto.name, description: dto.description, permissions: this.clean(dto.permissions), isSystem: false });
    this.audit.record(actor, 'role.created', 'role', r._id, { name: r.name });
    return r;
  }

  async update(eid: string, id: string, dto: RoleDto, actor: AuthUser) {
    const r = await this.roles.findOne({ _id: oid(id), enterpriseId: oid(eid) });
    if (!r) throw new NotFoundException('Role not found');
    if (r.isSystem) throw new BadRequestException('The Administrator role is managed by the platform and cannot be edited');
    r.name = dto.name;
    r.description = dto.description;
    r.permissions = this.clean(dto.permissions);
    await r.save();
    await this.ctx.invalidateEnterprise(eid);
    this.audit.record(actor, 'role.updated', 'role', r._id, { permissions: r.permissions.length });
    return r;
  }

  async remove(eid: string, id: string, actor: AuthUser) {
    const r = await this.roles.findOne({ _id: oid(id), enterpriseId: oid(eid) });
    if (!r) throw new NotFoundException('Role not found');
    if (r.isSystem) throw new BadRequestException('The Administrator role cannot be deleted');
    if (await this.users.exists({ enterpriseId: oid(eid), roleId: r._id })) throw new BadRequestException('Reassign the users of this role first');
    await r.deleteOne();
    this.audit.record(actor, 'role.deleted', 'role', r._id, { name: r.name });
    return { ok: true };
  }
}

@Injectable()
export class DepartmentsService {
  constructor(
    @InjectModel(Department.name) private readonly depts: Model<Department>,
    @InjectModel(User.name) private readonly users: Model<User>,
    private readonly audit: AuditService,
  ) {}

  async list(eid: string) {
    const items = await this.depts.find({ enterpriseId: oid(eid) }).sort({ name: 1 }).lean();
    const counts = await this.users.aggregate([{ $match: { enterpriseId: oid(eid), status: { $ne: 'disabled' } } }, { $group: { _id: '$departmentId', n: { $sum: 1 } } }]);
    const m = new Map(counts.map((c) => [String(c._id), c.n]));
    return items.map((d: any) => ({ ...d, id: String(d._id), _id: undefined, memberCount: m.get(String(d._id)) ?? 0 }));
  }

  async create(eid: string, dto: DepartmentDto, actor: AuthUser) {
    const d = await this.depts.create({ enterpriseId: oid(eid), name: dto.name, code: dto.code, headId: dto.headId ? oid(dto.headId) : null, parentId: dto.parentId ? oid(dto.parentId) : null });
    this.audit.record(actor, 'department.created', 'department', d._id);
    return d;
  }

  async update(eid: string, id: string, dto: DepartmentDto, actor: AuthUser) {
    if (dto.parentId && dto.parentId === id) throw new BadRequestException('A department cannot be its own parent');
    const d = await this.depts.findOneAndUpdate(
      { _id: oid(id), enterpriseId: oid(eid) },
      { name: dto.name, code: dto.code, headId: dto.headId ? oid(dto.headId) : null, parentId: dto.parentId ? oid(dto.parentId) : null },
      { new: true },
    );
    if (!d) throw new NotFoundException('Department not found');
    this.audit.record(actor, 'department.updated', 'department', d._id);
    return d;
  }

  async remove(eid: string, id: string, actor: AuthUser) {
    if (await this.users.exists({ enterpriseId: oid(eid), departmentId: oid(id) })) throw new BadRequestException('Move the members out of this department first');
    if (await this.depts.exists({ enterpriseId: oid(eid), parentId: oid(id) })) throw new BadRequestException('Delete or move the sub-departments first');
    await this.depts.deleteOne({ _id: oid(id), enterpriseId: oid(eid) });
    this.audit.record(actor, 'department.deleted', 'department', id);
    return { ok: true };
  }
}
