import { Injectable } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import { CacheService } from '../common/cache.service';
import { oid } from '../common/db/objectid';
import { Enterprise } from '../platform/enterprise.schema';
import { permissionsOfModules, resolveModules } from '../platform/modules.catalog';
import { Role, User } from '../org/org.schemas';

export interface UserContext {
  eid: string;
  roleId: string;
  name: string;
  email: string;
  permissions: string[];
  modules: string[];
  /** the system Admin role: every permission of the enabled modules */
  admin?: boolean;
}

/**
 * Resolves "what may this person do right now" = role permissions ∩ permissions of the modules the enterprise
 * has enabled. Cached briefly; any role / module / user change invalidates the enterprise's entries.
 */
@Injectable()
export class AuthContextService {
  constructor(
    @InjectModel(User.name) private readonly users: Model<User>,
    @InjectModel(Role.name) private readonly roles: Model<Role>,
    @InjectModel(Enterprise.name) private readonly enterprises: Model<Enterprise>,
    private readonly cache: CacheService,
  ) {}

  private key(eid: string, userId: string) {
    return `ctx:${eid}:${userId}`;
  }

  async load(eid: string, userId: string): Promise<UserContext | null> {
    const hit = await this.cache.get<UserContext | { none: true }>(this.key(eid, userId));
    if (hit) return 'none' in hit ? null : hit;

    const user = await this.users.findOne({ _id: oid(userId), enterpriseId: oid(eid) }).lean();
    const ent = await this.enterprises.findById(oid(eid)).lean();
    if (!user || user.status !== 'active' || !ent || ent.status !== 'active') {
      await this.cache.set(this.key(eid, userId), { none: true }, 20);
      return null;
    }
    const role = await this.roles.findById(user.roleId).lean();
    const modules = resolveModules(ent.enabledModules);
    const allowed = permissionsOfModules(modules).map((p) => p.key);
    const permissions = !role ? [] : role.isSystem ? allowed : role.permissions.filter((p) => allowed.includes(p));
    const ctx: UserContext = { eid, roleId: String(user.roleId), name: user.name, email: user.email, permissions, modules, admin: !!role?.isSystem };
    await this.cache.set(this.key(eid, userId), ctx, 60);
    return ctx;
  }

  invalidateEnterprise(eid: string) {
    return this.cache.delPrefix(`ctx:${eid}:`);
  }

  invalidateUser(eid: string, userId: string) {
    return this.cache.del(this.key(eid, userId));
  }
}
