import { BadRequestException, ConflictException, ForbiddenException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import * as bcrypt from 'bcryptjs';
import { Model } from 'mongoose';
import { Env, ENV } from '../config/env';
import { AuthUser } from '../common/decorators';
import { oid } from '../common/db/objectid';
import { ProvisioningRegistry } from '../common/provisioning.registry';
import { escapeRegex, defined } from '../common/utils/pagination';
import { AuditService } from '../audit/audit.service';
import { AuthContextService } from '../auth/auth-context.service';
import { AuthService } from '../auth/auth.service';
import { cleanBranding } from './branding.util';
import { starterRolePlan } from '../org/role-templates';
import { Role, User } from '../org/org.schemas';
import { Enterprise, SuperAdmin } from './enterprise.schema';
import { CreateEnterpriseDto, SetupSuperAdminDto, UpdateAdminDto, UpdateEnterpriseDto, UpdateOwnSettingsDto } from './platform.dto';
import { MODULES, permissionsOfModules, resolveModules } from './modules.catalog';

const slugify = (s: string) =>
  s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'enterprise';

@Injectable()
export class PlatformService {
  constructor(
    @Inject(ENV) private readonly env: Env,
    @InjectModel(Enterprise.name) private readonly enterprises: Model<Enterprise>,
    @InjectModel(SuperAdmin.name) private readonly supers: Model<SuperAdmin>,
    @InjectModel(User.name) private readonly users: Model<User>,
    @InjectModel(Role.name) private readonly roles: Model<Role>,
    private readonly auth: AuthService,
    private readonly ctx: AuthContextService,
    private readonly provisioning: ProvisioningRegistry,
    private readonly audit: AuditService,
  ) {}

  // ---------------------------------------------------------------- first-run bootstrap

  async setupStatus() {
    return { needsSetup: (await this.supers.countDocuments()) === 0, setupTokenRequired: this.env.isProd || !!this.env.setupToken };
  }

  async setupSuperAdmin(dto: SetupSuperAdminDto) {
    if ((await this.supers.countDocuments()) > 0) throw new ForbiddenException('Setup has already been completed');
    if ((this.env.isProd || this.env.setupToken) && dto.setupToken !== this.env.setupToken) {
      throw new ForbiddenException('Invalid setup token');
    }
    return this.createSuperAdmin(dto.name, dto.email, dto.password);
  }

  async createSuperAdmin(name: string, email: string, password: string) {
    email = email.trim().toLowerCase();
    if (await this.users.exists({ email })) throw new ConflictException('E-mail already belongs to an enterprise user');
    const sa = await this.supers.create({ name, email, passwordHash: await bcrypt.hash(password, 11) });
    return { id: String(sa._id), email: sa.email, name: sa.name };
  }

  // ---------------------------------------------------------------- enterprises

  async createEnterprise(dto: CreateEnterpriseDto, actor: AuthUser) {
    const adminEmail = dto.admin.email.trim().toLowerCase();
    if ((await this.users.exists({ email: adminEmail })) || (await this.supers.exists({ email: adminEmail }))) {
      throw new ConflictException('The admin e-mail is already in use');
    }
    const modules = resolveModules(dto.modules);
    let slug = dto.slug || slugify(dto.name);
    if (await this.enterprises.exists({ slug })) {
      if (dto.slug) throw new ConflictException('Slug already taken');
      slug = `${slug}-${Math.random().toString(36).slice(2, 6)}`;
    }
    const { admin, modules: _m, slug: _s, settings, ...rest } = dto;
    const ent = await this.enterprises.create({ ...rest, slug, enabledModules: modules, settings: { ...(settings ?? {}) }, createdBy: oid(actor.sub) });

    try {
      // Built-in administrator role: holds every permission of whatever modules are enabled, now and later.
      const adminRole = await this.roles.create({ enterpriseId: ent._id, name: 'Administrator', description: 'Full access to every enabled module', permissions: [], isSystem: true });
      const plan = starterRolePlan([], modules, { all: true });
      await this.roles.insertMany(plan.create.map((t) => ({ enterpriseId: ent._id, name: t.name, description: t.description, permissions: t.permissions, isSystem: false })));
      const user = await this.users.create({ enterpriseId: ent._id, email: adminEmail, name: admin.name, phone: admin.phone, roleId: adminRole._id, designation: 'Administrator', status: 'invited' });
      await this.provisioning.provision(ent._id, modules);
      const invite = await this.auth.sendInvite({ _id: user._id, email: user.email, name: user.name }, ent.name);
      this.audit.record(actor, 'enterprise.created', 'enterprise', ent._id, { name: ent.name, modules });
      return { enterprise: ent, admin: { id: String(user._id), email: user.email, name: user.name }, setPasswordUrl: invite.url };
    } catch (e) {
      // keep the platform consistent if seeding fails halfway
      await Promise.all([
        this.enterprises.deleteOne({ _id: ent._id }),
        this.roles.deleteMany({ enterpriseId: ent._id }),
        this.users.deleteMany({ enterpriseId: ent._id }),
      ]);
      throw e;
    }
  }

  async listEnterprises(q?: string) {
    const filter: any = q ? { $or: [{ name: new RegExp(escapeRegex(q), 'i') }, { slug: new RegExp(escapeRegex(q), 'i') }] } : {};
    const items = await this.enterprises.find(filter).sort({ createdAt: -1 }).lean();
    const counts = await this.users.aggregate([{ $match: { enterpriseId: { $in: items.map((i) => i._id) } } }, { $group: { _id: '$enterpriseId', n: { $sum: 1 }, active: { $sum: { $cond: [{ $eq: ['$status', 'active'] }, 1, 0] } } } }]);
    const byId = new Map(counts.map((c) => [String(c._id), c]));
    return items.map((e: any) => ({ ...e, id: String(e._id), _id: undefined, userCount: byId.get(String(e._id))?.n ?? 0, activeUserCount: byId.get(String(e._id))?.active ?? 0 }));
  }

  async getEnterprise(id: string) {
    const ent = await this.enterprises.findById(oid(id));
    if (!ent) throw new NotFoundException('Enterprise not found');
    const admins = await this.roles.find({ enterpriseId: ent._id, isSystem: true }).select('_id').lean();
    const adminUsers = await this.users.find({ enterpriseId: ent._id, roleId: { $in: admins.map((a) => a._id) } }).select('name email status lastLoginAt').lean();
    return { enterprise: ent, admins: adminUsers.map((u: any) => ({ ...u, id: String(u._id), _id: undefined })), userCount: await this.users.countDocuments({ enterpriseId: ent._id }) };
  }

  /** The superadmin edits an enterprise's profile; empty values clear a field (the name cannot be cleared). */
  async updateEnterprise(id: string, dto: UpdateEnterpriseDto, actor: AuthUser) {
    const ent = await this.enterprises.findById(oid(id));
    if (!ent) throw new NotFoundException('Enterprise not found');
    const changed: Record<string, { from: any; to: any }> = {};
    for (const [k, raw] of Object.entries(dto)) {
      if (raw === undefined) continue;
      let v: string | undefined = typeof raw === 'string' ? raw.trim() : raw;
      if (k === 'contactEmail' && v) v = v.toLowerCase();
      if (k === 'gstNumber' && v) v = v.toUpperCase();
      if (k === 'name' && !v) throw new BadRequestException('The enterprise needs a name');
      if (k === 'country' && !v) v = 'India';
      const before = (ent as any)[k] ?? undefined;
      const after = v || undefined;
      if (before === after) continue;
      changed[k] = { from: before ?? null, to: after ?? null };
      ent.set(k, after);
    }
    if (Object.keys(changed).length) {
      await ent.save();
      await this.ctx.invalidateEnterprise(id);
      this.audit.record(actor, 'enterprise.updated', 'enterprise', ent._id, { changed });
    }
    return ent;
  }

  async setStatus(id: string, status: 'active' | 'suspended', actor: AuthUser) {
    const ent = await this.enterprises.findByIdAndUpdate(oid(id), { status }, { new: true });
    if (!ent) throw new NotFoundException('Enterprise not found');
    await this.ctx.invalidateEnterprise(id);
    this.audit.record(actor, `enterprise.${status}`, 'enterprise', ent._id);
    return ent;
  }

  /** Switching a module on gives the starter roles built for it their permissions (and brings back roles that are only useful with it). */
  private async syncStarterRoles(enterpriseId: any, enabled: string[], justEnabled: string[]) {
    const existing = await this.roles.find({ enterpriseId }).select('name').lean();
    const plan = starterRolePlan(existing.map((r) => r.name), enabled, { justEnabled });
    if (plan.create.length) await this.roles.insertMany(plan.create.map((t) => ({ enterpriseId, name: t.name, description: t.description, permissions: t.permissions, isSystem: false })));
    for (const e of plan.extend) await this.roles.updateOne({ enterpriseId, name: e.name, isSystem: false }, { $addToSet: { permissions: { $each: e.add } } });
  }

  async setModules(id: string, requested: string[], actor: AuthUser) {
    const unknown = requested.filter((k) => !MODULES.some((m) => m.key === k));
    if (unknown.length) throw new BadRequestException(`Unknown modules: ${unknown.join(', ')}`);
    const ent = await this.enterprises.findById(oid(id));
    if (!ent) throw new NotFoundException('Enterprise not found');
    const next = resolveModules(requested);
    const added = next.filter((k) => !ent.enabledModules.includes(k));
    ent.enabledModules = next;
    await ent.save();
    if (added.length) {
      await this.provisioning.provision(ent._id, next, added);
      await this.syncStarterRoles(ent._id, next, added);
    }
    await this.ctx.invalidateEnterprise(id);
    this.audit.record(actor, 'enterprise.modules_changed', 'enterprise', ent._id, { enabled: next, added });
    return ent;
  }

  /**
   * Correct an enterprise administrator's name / e-mail (e.g. a typo at creation). A changed e-mail voids any
   * pending invitation link (it went to the old address) and, while they have not set a password yet, re-invites them.
   */
  async updateAdmin(enterpriseId: string, userId: string, dto: UpdateAdminDto, actor: AuthUser) {
    const ent = await this.enterprises.findById(oid(enterpriseId));
    const user = ent && (await this.users.findOne({ _id: oid(userId), enterpriseId: ent._id }));
    if (!ent || !user) throw new NotFoundException('Administrator not found');
    if (!(await this.roles.exists({ _id: user.roleId, enterpriseId: ent._id, isSystem: true }))) throw new BadRequestException('This person is not an administrator of the enterprise');
    const email = dto.email?.trim().toLowerCase();
    const emailChanged = !!email && email !== user.email;
    if (emailChanged && ((await this.users.exists({ email, _id: { $ne: user._id } })) || (await this.supers.exists({ email })))) throw new ConflictException('A user with this e-mail already exists');
    const before = { name: user.name, email: user.email };
    if (dto.name?.trim()) user.name = dto.name.trim();
    if (emailChanged) {
      user.email = email!;
      user.set({ setPasswordTokenHash: undefined, setPasswordTokenExpiresAt: undefined });
    }
    await user.save();
    await this.ctx.invalidateUser(String(ent._id), String(user._id));
    this.audit.record(actor, 'enterprise.admin_updated', 'user', user._id, { enterpriseId: String(ent._id), before, after: { name: user.name, email: user.email } });
    const invite = emailChanged && user.status === 'invited' ? await this.auth.sendInvite({ _id: user._id, email: user.email, name: user.name }, ent.name) : null;
    return { admin: { id: String(user._id), name: user.name, email: user.email, status: user.status }, inviteUrl: invite?.url ?? null };
  }

  async resendAdminInvite(enterpriseId: string, userId: string) {
    const user = await this.users.findOne({ _id: oid(userId), enterpriseId: oid(enterpriseId) });
    const ent = await this.enterprises.findById(oid(enterpriseId));
    if (!user || !ent) throw new NotFoundException();
    return this.auth.sendInvite({ _id: user._id, email: user.email, name: user.name }, ent.name);
  }

  // ---------------------------------------------------------------- an enterprise admin editing their own tenant

  async getOwn(eid: string) {
    const ent = await this.enterprises.findById(oid(eid));
    if (!ent) throw new NotFoundException();
    return this.withCleanBranding(ent);
  }

  private withCleanBranding(ent: any) {
    const o = ent.toJSON();
    return { ...o, branding: cleanBranding(o.branding) };
  }

  async updateOwn(eid: string, dto: UpdateOwnSettingsDto, actor: AuthUser) {
    const ent = await this.enterprises.findById(oid(eid));
    if (!ent) throw new NotFoundException();
    const { settings, branding, ...flat } = dto;
    Object.assign(ent, defined(flat));
    if (settings) ent.settings = { ...(ent.settings as any).toObject?.() ?? ent.settings, ...settings } as any;
    if (branding) ent.branding = { ...(ent.branding as any).toObject?.() ?? ent.branding, ...cleanBranding(branding) } as any;
    await ent.save();
    this.audit.record(actor, 'enterprise.settings_updated', 'enterprise', ent._id);
    return this.withCleanBranding(ent);
  }
}
