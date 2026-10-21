import { Body, Controller, Delete, Get, Param, Patch, Post, Put, Query } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { AuthUser, CurrentUser, Eid, Perm } from '../common/decorators';
import { CreateUserDto, DepartmentDto, RoleDto, UpdateUserDto, UserQuery } from './org.dto';
import { DepartmentsService, RolesService } from './roles.service';
import { UsersService } from './users.service';

@ApiTags('people')
@Controller()
export class OrgController {
  constructor(
    private readonly users: UsersService,
    private readonly roles: RolesService,
    private readonly depts: DepartmentsService,
  ) {}

  // ---- users
  @Get('directory')
  directory(@Eid() eid: string, @Query('q') q?: string) {
    return this.users.directory(eid, q);
  }

  @Get('users') @Perm('users.view', 'users.manage')
  list(@Eid() eid: string, @Query() q: UserQuery) {
    return this.users.list(eid, q);
  }

  @Post('users') @Perm('users.manage')
  create(@Eid() eid: string, @Body() dto: CreateUserDto, @CurrentUser() u: AuthUser) {
    return this.users.create(eid, dto, u);
  }

  @Get('users/:id') @Perm('users.view', 'users.manage')
  get(@Eid() eid: string, @Param('id') id: string) {
    return this.users.get(eid, id);
  }

  @Patch('users/:id') @Perm('users.manage')
  update(@Eid() eid: string, @Param('id') id: string, @Body() dto: UpdateUserDto, @CurrentUser() u: AuthUser) {
    return this.users.update(eid, id, dto, u);
  }

  @Post('users/:id/invite') @Perm('users.manage')
  invite(@Eid() eid: string, @Param('id') id: string) {
    return this.users.resendInvite(eid, id);
  }

  // ---- roles
  @Get('roles') @Perm('roles.view', 'roles.manage', 'users.manage')
  roleList(@Eid() eid: string) {
    return this.roles.list(eid);
  }

  @Post('roles/starter') @Perm('roles.manage')
  roleStarter(@Eid() eid: string, @CurrentUser() u: AuthUser) {
    return this.roles.addStarterRoles(eid, u);
  }

  @Post('roles') @Perm('roles.manage')
  roleCreate(@Eid() eid: string, @Body() dto: RoleDto, @CurrentUser() u: AuthUser) {
    return this.roles.create(eid, dto, u);
  }

  @Put('roles/:id') @Perm('roles.manage')
  roleUpdate(@Eid() eid: string, @Param('id') id: string, @Body() dto: RoleDto, @CurrentUser() u: AuthUser) {
    return this.roles.update(eid, id, dto, u);
  }

  @Delete('roles/:id') @Perm('roles.manage')
  roleDelete(@Eid() eid: string, @Param('id') id: string, @CurrentUser() u: AuthUser) {
    return this.roles.remove(eid, id, u);
  }

  // ---- departments
  @Get('departments')
  deptList(@Eid() eid: string) {
    return this.depts.list(eid);
  }

  @Post('departments') @Perm('departments.manage')
  deptCreate(@Eid() eid: string, @Body() dto: DepartmentDto, @CurrentUser() u: AuthUser) {
    return this.depts.create(eid, dto, u);
  }

  @Put('departments/:id') @Perm('departments.manage')
  deptUpdate(@Eid() eid: string, @Param('id') id: string, @Body() dto: DepartmentDto, @CurrentUser() u: AuthUser) {
    return this.depts.update(eid, id, dto, u);
  }

  @Delete('departments/:id') @Perm('departments.manage')
  deptDelete(@Eid() eid: string, @Param('id') id: string, @CurrentUser() u: AuthUser) {
    return this.depts.remove(eid, id, u);
  }
}
