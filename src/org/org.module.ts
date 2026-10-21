import { Global, Module } from '@nestjs/common';
import { OrgController } from './org.controller';
import { DepartmentsService, RolesService } from './roles.service';
import { UsersService } from './users.service';

@Global()
@Module({ controllers: [OrgController], providers: [UsersService, RolesService, DepartmentsService], exports: [UsersService, RolesService, DepartmentsService] })
export class OrgModule {}
