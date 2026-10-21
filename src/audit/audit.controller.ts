import { Controller, Get, Query } from '@nestjs/common';
import { IsOptional, IsString } from 'class-validator';
import { ApiTags } from '@nestjs/swagger';
import { Eid, Perm } from '../common/decorators';
import { PageQuery } from '../common/utils/pagination';
import { AuditService } from './audit.service';

class AuditQuery extends PageQuery {
  @IsOptional() @IsString() entityType?: string;
  @IsOptional() @IsString() entityId?: string;
  @IsOptional() @IsString() actorId?: string;
}

@ApiTags('audit')
@Controller('audit')
export class AuditController {
  constructor(private readonly svc: AuditService) {}

  @Get()
  @Perm('audit.view')
  list(@Eid() eid: string, @Query() q: AuditQuery) {
    return this.svc.list(eid, q);
  }
}
