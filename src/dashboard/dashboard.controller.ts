import { Controller, Get } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { AuthUser, CurrentUser, Eid } from '../common/decorators';
import { DashboardService } from './dashboard.service';

@ApiTags('dashboard')
@Controller('dashboard')
export class DashboardController {
  constructor(private readonly svc: DashboardService) {}

  /** One round trip that adapts to the caller's modules and permissions - widgets they cannot use are simply absent. */
  @Get()
  summary(@Eid() eid: string, @CurrentUser() u: AuthUser) {
    return this.svc.summary(eid, u);
  }
}
