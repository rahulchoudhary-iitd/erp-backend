import { Body, Controller, Get, HttpCode, Param, Patch, Post, Put, Query } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { AuthUser, CurrentUser, Eid, Perm, Public, SuperAdminOnly } from '../common/decorators';
import { MODULES, permissionsOfModules, resolveModules } from './modules.catalog';
import { CreateEnterpriseDto, SetModulesDto, SetStatusDto, SetupSuperAdminDto, UpdateAdminDto, UpdateEnterpriseDto, UpdateOwnSettingsDto } from './platform.dto';
import { PlatformService } from './platform.service';

@ApiTags('platform')
@Controller()
export class PlatformController {
  constructor(private readonly svc: PlatformService) {}

  // ---- first run
  @Public() @Get('setup/status')
  status() {
    return this.svc.setupStatus();
  }

  @Public() @Post('setup/superadmin') @HttpCode(201)
  setup(@Body() dto: SetupSuperAdminDto) {
    return this.svc.setupSuperAdmin(dto);
  }

  // ---- module catalog (readable by any signed-in user; the UI renders the permission matrix from it)
  @Get('catalog/modules')
  modules() {
    return MODULES.map(({ nav, ...m }) => ({ ...m, navCount: nav.length }));
  }

  // ---- super admin: enterprises
  @SuperAdminOnly() @Get('platform/enterprises')
  list(@Query('q') q?: string) {
    return this.svc.listEnterprises(q);
  }

  @SuperAdminOnly() @Post('platform/enterprises')
  create(@Body() dto: CreateEnterpriseDto, @CurrentUser() u: AuthUser) {
    return this.svc.createEnterprise(dto, u);
  }

  @SuperAdminOnly() @Get('platform/enterprises/:id')
  get(@Param('id') id: string) {
    return this.svc.getEnterprise(id);
  }

  @SuperAdminOnly() @Patch('platform/enterprises/:id')
  update(@Param('id') id: string, @Body() dto: UpdateEnterpriseDto, @CurrentUser() u: AuthUser) {
    return this.svc.updateEnterprise(id, dto, u);
  }

  @SuperAdminOnly() @Put('platform/enterprises/:id/status')
  setStatus(@Param('id') id: string, @Body() dto: SetStatusDto, @CurrentUser() u: AuthUser) {
    return this.svc.setStatus(id, dto.status, u);
  }

  @SuperAdminOnly() @Put('platform/enterprises/:id/modules')
  setModules(@Param('id') id: string, @Body() dto: SetModulesDto, @CurrentUser() u: AuthUser) {
    return this.svc.setModules(id, dto.modules, u);
  }

  @SuperAdminOnly() @Patch('platform/enterprises/:id/admins/:userId')
  updateAdmin(@Param('id') id: string, @Param('userId') userId: string, @Body() dto: UpdateAdminDto, @CurrentUser() u: AuthUser) {
    return this.svc.updateAdmin(id, userId, dto, u);
  }

  @SuperAdminOnly() @Post('platform/enterprises/:id/admins/:userId/invite')
  invite(@Param('id') id: string, @Param('userId') userId: string) {
    return this.svc.resendAdminInvite(id, userId);
  }

  // ---- enterprise admin: own tenant
  @Get('enterprise')
  own(@Eid() eid: string) {
    return this.svc.getOwn(eid);
  }

  @Patch('enterprise') @Perm('settings.manage')
  updateOwn(@Eid() eid: string, @Body() dto: UpdateOwnSettingsDto, @CurrentUser() u: AuthUser) {
    return this.svc.updateOwn(eid, dto, u);
  }

  /** Permissions grouped by module, limited to what this enterprise has switched on. */
  @Get('catalog/permissions')
  permissions(@CurrentUser() u: AuthUser) {
    const keys = [...u.modules];
    return resolveModules(keys).map((k) => ({
      module: k,
      name: MODULES.find((m) => m.key === k)!.name,
      permissions: permissionsOfModules([k], keys),
    }));
  }
}
