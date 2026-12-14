import { Body, Controller, Delete, Get, Param, Patch, Post, Put, Query } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { AuthUser, CurrentUser, Eid, Perm, RequireModule } from '../common/decorators';
import { LabourService } from './labour.service';
import { LogDto, StartTimerDto, TimeMonthQuery, UpdateLogDto, UpdateWorkerDto, WorkerDto } from './time.dto';
import { TimeService } from './time.service';

@ApiTags('time')
@RequireModule('timetracking')
@Controller('time')
export class TimeController {
  constructor(private readonly svc: TimeService) {}

  @Get('mine') @Perm('time.self')
  mine(@Eid() eid: string, @CurrentUser() u: AuthUser, @Query('year') year?: string, @Query('month') month?: string) {
    return this.svc.mine(eid, u, Number(month) || undefined, Number(year) || undefined);
  }
  @Get('calendar') @Perm('time.self', 'time.team', 'time.view_all')
  calendar(@Eid() eid: string, @CurrentUser() u: AuthUser, @Query() q: TimeMonthQuery) {
    return this.svc.calendar(eid, q.userId && q.userId !== u.sub ? q.userId : u.sub, q.year, q.month);
  }
  @Get('team') @Perm('time.team', 'time.view_all')
  team(@Eid() eid: string, @CurrentUser() u: AuthUser, @Query() q: TimeMonthQuery) {
    return this.svc.team(eid, u, q.year, q.month, q.userId);
  }
  @Post('timers') @Perm('time.self')
  start(@Eid() eid: string, @CurrentUser() u: AuthUser, @Body() b: StartTimerDto) {
    return this.svc.start(eid, u, b);
  }
  @Post('timers/:id/hold') @Perm('time.self')
  hold(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string) {
    return this.svc.hold(eid, u, id);
  }
  @Post('timers/:id/resume') @Perm('time.self')
  resume(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string) {
    return this.svc.resume(eid, u, id);
  }
  @Post('timers/:id/complete') @Perm('time.self')
  complete(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string) {
    return this.svc.complete(eid, u, id);
  }
}

@ApiTags('labour')
@RequireModule('labour')
@Controller('labour')
export class LabourController {
  constructor(private readonly svc: LabourService) {}

  @Get('workers') @Perm('labour.view', 'labour.log')
  workers(@Eid() eid: string, @Query('q') q?: string, @Query('status') status?: string) {
    return this.svc.list(eid, { q, status });
  }
  @Post('workers') @Perm('labour.manage')
  create(@Eid() eid: string, @CurrentUser() u: AuthUser, @Body() b: WorkerDto) {
    return this.svc.create(eid, u, b);
  }
  @Get('workers/:id') @Perm('labour.view')
  profile(@Eid() eid: string, @Param('id') id: string) {
    return this.svc.profile(eid, id);
  }
  @Patch('workers/:id') @Perm('labour.manage')
  update(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string, @Body() b: UpdateWorkerDto) {
    return this.svc.update(eid, u, id, b);
  }
  @Get('logs') @Perm('labour.view', 'labour.log')
  logs(@Eid() eid: string, @Query('workerId') workerId?: string, @Query('deliverableId') deliverableId?: string, @Query('projectId') projectId?: string, @Query('from') from?: string, @Query('to') to?: string, @Query('page') page?: string, @Query('unassigned') unassigned?: string, @Query('productionOrderId') productionOrderId?: string) {
    return this.svc.listLogs(eid, { workerId, deliverableId, projectId, productionOrderId, from, to, page: Number(page) || 1, unassigned: unassigned === 'true' || unassigned === '1' });
  }
  @Post('logs') @Perm('labour.log')
  log(@Eid() eid: string, @CurrentUser() u: AuthUser, @Body() b: LogDto) {
    return this.svc.log(eid, u, b);
  }
  @Put('logs/:id') @Perm('labour.log')
  updateLog(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string, @Body() b: UpdateLogDto) {
    return this.svc.updateLog(eid, u, id, b);
  }
  @Delete('logs/:id') @Perm('labour.manage')
  removeLog(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string) {
    return this.svc.removeLog(eid, u, id);
  }
  @Get('deliverables/:id/by-stage') @Perm('labour.view', 'reports.cost')
  byStage(@Eid() eid: string, @Param('id') id: string) {
    return this.svc.costByStage(eid, id);
  }
}
