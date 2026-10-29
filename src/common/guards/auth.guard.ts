import { CanActivate, ExecutionContext, ForbiddenException, Injectable, UnauthorizedException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { JwtService } from '@nestjs/jwt';
import { AuthContextService } from '../../auth/auth-context.service';
import { AuthUser, IS_PUBLIC, PERMS_ANY, REQUIRE_MODULE, SUPER_ONLY } from '../decorators';
import { ALL_MODULE_KEYS } from '../../platform/modules.catalog';

/**
 * One global guard doing authentication + authorisation in a fixed order:
 *   token -> tenant context -> super-admin-only -> module switch -> permission.
 * Routes opt out with @Public(); everything else is closed by default.
 */
@Injectable()
export class AuthGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly jwt: JwtService,
    private readonly ctxSvc: AuthContextService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const handler = context.getHandler();
    const cls = context.getClass();
    if (this.reflector.getAllAndOverride<boolean>(IS_PUBLIC, [handler, cls])) return true;

    const req = context.switchToHttp().getRequest();
    const header: string | undefined = req.headers['authorization'];
    const token = header?.startsWith('Bearer ') ? header.slice(7) : (req.query?.access_token as string | undefined);
    if (!token) throw new UnauthorizedException('Missing bearer token');

    let payload: any;
    try {
      payload = await this.jwt.verifyAsync(token);
    } catch {
      throw new UnauthorizedException('Invalid or expired token');
    }

    let user: AuthUser;
    if (payload.kind === 'superadmin') {
      user = { sub: payload.sub, kind: 'superadmin', name: payload.name, email: payload.email, permissions: new Set(), modules: new Set(ALL_MODULE_KEYS) };
    } else {
      const c = await this.ctxSvc.load(payload.eid, payload.sub);
      if (!c) throw new UnauthorizedException('Account is disabled or no longer exists');
      user = { sub: payload.sub, kind: 'user', eid: c.eid, roleId: c.roleId, name: c.name, email: c.email, permissions: new Set(c.permissions), modules: new Set(c.modules), admin: !!c.admin };
    }
    req.user = user;

    if (this.reflector.getAllAndOverride<boolean>(SUPER_ONLY, [handler, cls]) && user.kind !== 'superadmin') {
      throw new ForbiddenException('Platform administrators only');
    }
    if (user.kind === 'superadmin') {
      // Super admins manage the platform; tenant data routes are reachable only through explicit @SuperAdminOnly endpoints.
      const needsTenant = !this.reflector.getAllAndOverride<boolean>(SUPER_ONLY, [handler, cls]);
      if (needsTenant && this.reflector.getAllAndOverride<string[]>(PERMS_ANY, [handler, cls])) {
        throw new ForbiddenException('Sign in as an enterprise user to use this feature');
      }
      return true;
    }

    const mod = this.reflector.getAllAndOverride<string>(REQUIRE_MODULE, [handler, cls]);
    if (mod && !user.modules.has(mod)) throw new ForbiddenException(`The "${mod}" module is not enabled for your enterprise`);

    const need = this.reflector.getAllAndOverride<string[]>(PERMS_ANY, [handler, cls]);
    if (need?.length && !need.some((p) => user.permissions.has(p))) {
      throw new ForbiddenException(`Missing permission: ${need.join(' or ')}`);
    }
    return true;
  }
}
