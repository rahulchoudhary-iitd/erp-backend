import { createParamDecorator, ExecutionContext, ForbiddenException, SetMetadata } from '@nestjs/common';

export interface AuthUser {
  /** user id (or super admin id) */
  sub: string;
  kind: 'superadmin' | 'user';
  /** enterprise id - absent for super admins */
  eid?: string;
  roleId?: string;
  name?: string;
  email?: string;
  permissions: Set<string>;
  modules: Set<string>;
  /** holds the system Admin role (every permission of the enabled modules) */
  admin?: boolean;
}

export const IS_PUBLIC = 'isPublic';
export const Public = () => SetMetadata(IS_PUBLIC, true);

export const PERMS_ANY = 'permsAny';
/** Caller needs ANY of the listed permissions (super admins always pass). */
export const Perm = (...keys: string[]) => SetMetadata(PERMS_ANY, keys);

export const SUPER_ONLY = 'superOnly';
export const SuperAdminOnly = () => SetMetadata(SUPER_ONLY, true);

export const REQUIRE_MODULE = 'requireModule';
/** Route is only available when the caller's enterprise has this feature module switched on. */
export const RequireModule = (key: string) => SetMetadata(REQUIRE_MODULE, key);

export const CurrentUser = createParamDecorator((_: unknown, ctx: ExecutionContext): AuthUser => {
  return ctx.switchToHttp().getRequest().user;
});

/** Enterprise id of the caller as a string; throws for super admins (who must not touch tenant data implicitly). */
export const Eid = createParamDecorator((_: unknown, ctx: ExecutionContext): string => {
  const u: AuthUser = ctx.switchToHttp().getRequest().user;
  if (!u?.eid) throw new ForbiddenException('This endpoint requires an enterprise user');
  return u.eid;
});
