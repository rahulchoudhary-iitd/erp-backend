import { Body, Controller, Get, Param, Post, Put, Query } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { AuthUser, CurrentUser, Eid, Perm, RequireModule } from '../../common/decorators';
import { AdjustBalanceDto, DecisionDto, LeaveRequestDto, LeaveTypeDto } from '../hr.dto';
import { LeaveService } from './leave.service';

@ApiTags('leave')
@RequireModule('leave')
@Controller('leave')
export class LeaveController {
  constructor(private readonly svc: LeaveService) {}

  @Get('types') @Perm('leave.self', 'leave.configure', 'leave.view_all')
  types(@Eid() eid: string, @Query('all') all?: string) {
    return this.svc.listTypes(eid, all === 'true');
  }

  @Post('types') @Perm('leave.configure')
  typeCreate(@Eid() eid: string, @CurrentUser() u: AuthUser, @Body() b: LeaveTypeDto) {
    return this.svc.saveType(eid, null, b as any, u);
  }

  @Put('types/:id') @Perm('leave.configure')
  typeUpdate(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string, @Body() b: LeaveTypeDto) {
    return this.svc.saveType(eid, id, b as any, u);
  }

  @Get('balances') @Perm('leave.self')
  myBalances(@Eid() eid: string, @CurrentUser() u: AuthUser, @Query('year') year?: string) {
    return this.svc.balancesFor(eid, u.sub, Number(year) || new Date().getFullYear());
  }

  @Get('balances/:userId') @Perm('leave.view_all', 'leave.adjust')
  balances(@Eid() eid: string, @Param('userId') userId: string, @Query('year') year?: string) {
    return this.svc.balancesFor(eid, userId, Number(year) || new Date().getFullYear());
  }

  @Post('balances/adjust') @Perm('leave.adjust')
  adjust(@Eid() eid: string, @CurrentUser() u: AuthUser, @Body() b: AdjustBalanceDto) {
    return this.svc.adjust(eid, u, b);
  }

  @Get('requests') @Perm('leave.self', 'leave.approve', 'leave.view_all')
  list(@Eid() eid: string, @CurrentUser() u: AuthUser, @Query('scope') scope: 'mine' | 'approvals' | 'team' | 'all' = 'mine', @Query('status') status?: string, @Query('year') year?: string) {
    return this.svc.list(eid, u, scope, status, year ? Number(year) : undefined);
  }

  @Get('requests/:id') @Perm('leave.self', 'leave.approve', 'leave.view_all')
  detail(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string) {
    return this.svc.detail(eid, u, id);
  }

  @Post('requests') @Perm('leave.self')
  request(@Eid() eid: string, @CurrentUser() u: AuthUser, @Body() b: LeaveRequestDto) {
    return this.svc.request(eid, u, b);
  }

  @Post('requests/:id/approve') @Perm('leave.self', 'leave.approve')
  approve(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string, @Body() b: DecisionDto) {
    return this.svc.decide(eid, u, id, true, b.note);
  }

  @Post('requests/:id/reject') @Perm('leave.self', 'leave.approve')
  reject(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string, @Body() b: DecisionDto) {
    return this.svc.decide(eid, u, id, false, b.note);
  }

  @Post('requests/:id/cancel') @Perm('leave.self')
  cancel(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string) {
    return this.svc.cancel(eid, u, id);
  }

  @Get('calendar') @Perm('leave.self', 'leave.view_all')
  calendar(@Eid() eid: string, @CurrentUser() u: AuthUser, @Query('from') from: string, @Query('to') to: string) {
    return this.svc.whoIsOut(eid, u, from, to);
  }
}
