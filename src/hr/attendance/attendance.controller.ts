import { Body, Controller, Delete, Get, Param, Patch, Post, Put, Query, Res } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import type { Response } from 'express';
import { AuthUser, CurrentUser, Eid, Perm, RequireModule } from '../../common/decorators';
import { toZoned } from '../../common/utils/dates';
import {
  AttendanceSettingsDto, CheckInDto, PolicyDto, PolicyPeopleDto, DecisionDto, DeductionDto, DeviceDto, ExtraWorkDto, HolidaysDto, HolidayDto, ImportPunchesDto, ManualPunchDto, MapPinDto, MonthQuery, RegularisationDto, ShiftDto, SiteDto, UpdateDeviceDto,
} from '../hr.dto';
import { AttendanceService } from './attendance.service';
import { WorkCalendarService } from './calendar.service';
import { DevicesService } from './devices.service';
import { IngestService } from './ingest.service';
import { AttendancePolicyService } from './policy.service';
import { ExtraWorkService } from './extra-work.service';
import { RegularisationService } from './regularisation.service';

const ANY = ['attendance.self', 'attendance.team', 'attendance.view_all'];

@ApiTags('attendance')
@RequireModule('attendance')
@Controller()
export class AttendanceController {
  constructor(
    private readonly svc: AttendanceService,
    private readonly ingest: IngestService,
    private readonly regs: RegularisationService,
    private readonly extra: ExtraWorkService,
    private readonly devices: DevicesService,
    private readonly cal: WorkCalendarService,
    private readonly policies: AttendancePolicyService,
  ) {}

  // ---------------------------------------------------------------- views
  @Get('attendance/me') @Perm(...ANY)
  async me(@Eid() eid: string, @CurrentUser() u: AuthUser, @Query() q: MonthQuery) {
    return this.svc.myMonth(eid, u, u.sub, q.year, q.month);
  }

  @Get('attendance/users/:id') @Perm(...ANY)
  user(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string, @Query() q: MonthQuery) {
    return this.svc.myMonth(eid, u, id, q.year, q.month);
  }

  @Get('attendance/team') @Perm('attendance.team', 'attendance.view_all')
  team(@Eid() eid: string, @CurrentUser() u: AuthUser, @Query() q: MonthQuery) {
    return this.svc.teamMonth(eid, u, q.year, q.month, q.departmentId, q.q);
  }

  @Get('attendance/today') @Perm('attendance.team', 'attendance.view_all')
  today(@Eid() eid: string, @CurrentUser() u: AuthUser, @Query('departmentId') d?: string) {
    return this.svc.todayBoard(eid, u, d);
  }

  @Get('attendance/export') @Perm('attendance.export')
  async export(@Eid() eid: string, @CurrentUser() u: AuthUser, @Query() q: MonthQuery, @Res() res: Response) {
    const f = await this.svc.exportMonth(eid, u, q.year, q.month, q.format ?? 'xlsx', q.departmentId);
    res.setHeader('Content-Type', f.contentType);
    res.setHeader('Content-Disposition', `attachment; filename="${f.filename}"`);
    res.send(f.buffer);
  }

  // ---------------------------------------------------------------- punches
  @Post('attendance/check-in') @Perm('attendance.checkin')
  async checkIn(@Eid() eid: string, @CurrentUser() u: AuthUser, @Body() b: CheckInDto) {
    const p = await this.ingest.checkIn(eid, u.sub, b);
    const tz = await this.cal.timezone(eid);
    return { ok: true, at: p.at, local: toZoned(p.at, tz), geo: p.geo };
  }

  @Get('attendance/punches') @Perm(...ANY)
  punches(@Eid() eid: string, @CurrentUser() u: AuthUser, @Query('userId') userId: string, @Query('date') date: string) {
    return this.svc.punchesOf(eid, u, userId || u.sub, date);
  }

  @Post('attendance/punches') @Perm('attendance.adjust')
  addPunch(@Eid() eid: string, @CurrentUser() u: AuthUser, @Body() b: ManualPunchDto) {
    return this.svc.addManualPunch(eid, u, b);
  }

  @Delete('attendance/punches/:id') @Perm('attendance.adjust')
  deletePunch(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string) {
    return this.svc.deletePunch(eid, u, id);
  }

  @Post('attendance/import') @Perm('attendance.adjust')
  import(@Eid() eid: string, @CurrentUser() u: AuthUser, @Body() b: ImportPunchesDto) {
    return this.ingest.importPunches(eid, u, b.rows);
  }

  @Get('attendance/unmapped-pins') @Perm('attendance.adjust', 'attendance.configure')
  unmapped(@Eid() eid: string) {
    return this.ingest.unmappedPins(eid);
  }

  @Post('attendance/map-pin') @Perm('attendance.adjust', 'attendance.configure')
  mapPin(@Eid() eid: string, @CurrentUser() u: AuthUser, @Body() b: MapPinDto) {
    return this.ingest.mapPin(eid, u, b.pin, b.userId);
  }

  // ---------------------------------------------------------------- manual deductions
  @Get('attendance/deductions') @Perm('attendance.adjust', 'attendance.view_all')
  deductions(@Eid() eid: string, @Query() q: MonthQuery, @Query('userId') userId?: string) {
    return this.svc.listDeductions(eid, q.year, q.month, userId);
  }

  @Post('attendance/deductions') @Perm('attendance.adjust')
  setDeduction(@Eid() eid: string, @CurrentUser() u: AuthUser, @Body() b: DeductionDto) {
    return this.svc.setDeduction(eid, u, b);
  }

  @Delete('attendance/deductions/:id') @Perm('attendance.adjust')
  removeDeduction(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string) {
    return this.svc.removeDeduction(eid, u, id);
  }

  // ---------------------------------------------------------------- regularisation
  @Get('attendance/regularisations') @Perm('attendance.self', 'attendance.approve', 'attendance.view_all')
  regList(@Eid() eid: string, @CurrentUser() u: AuthUser, @Query('scope') scope: 'mine' | 'approvals' | 'all' = 'mine', @Query('status') status?: string) {
    return this.regs.list(eid, u, scope, status);
  }

  @Get('attendance/regularisations/:id') @Perm('attendance.self', 'attendance.approve', 'attendance.view_all')
  regDetail(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string) {
    return this.regs.detail(eid, u, id);
  }

  @Post('attendance/regularisations') @Perm('attendance.self')
  regCreate(@Eid() eid: string, @CurrentUser() u: AuthUser, @Body() b: RegularisationDto) {
    return this.regs.create(eid, u, b);
  }

  @Post('attendance/regularisations/:id/approve') @Perm('attendance.self', 'attendance.approve')
  regApprove(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string, @Body() b: DecisionDto) {
    return this.regs.decide(eid, u, id, true, b.note);
  }

  @Post('attendance/regularisations/:id/reject') @Perm('attendance.self', 'attendance.approve')
  regReject(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string, @Body() b: DecisionDto) {
    return this.regs.decide(eid, u, id, false, b.note);
  }

  @Post('attendance/regularisations/:id/cancel') @Perm('attendance.self')
  regCancel(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string) {
    return this.regs.cancel(eid, u, id);
  }

  // ---------------------------------------------------------------- extra working hours
  @Get('attendance/extra-work') @Perm('attendance.self', 'attendance.approve', 'attendance.view_all')
  extraList(@Eid() eid: string, @CurrentUser() u: AuthUser, @Query('scope') scope: 'mine' | 'approvals' | 'all' = 'mine', @Query('status') status?: string) {
    return this.extra.list(eid, u, scope, status);
  }

  @Post('attendance/extra-work') @Perm('attendance.self')
  extraCreate(@Eid() eid: string, @CurrentUser() u: AuthUser, @Body() b: ExtraWorkDto) {
    return this.extra.create(eid, u, b);
  }

  @Post('attendance/extra-work/:id/approve') @Perm('attendance.self', 'attendance.approve')
  extraApprove(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string, @Body() b: DecisionDto) {
    return this.extra.decide(eid, u, id, true, b.note);
  }

  @Post('attendance/extra-work/:id/reject') @Perm('attendance.self', 'attendance.approve')
  extraReject(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string, @Body() b: DecisionDto) {
    return this.extra.decide(eid, u, id, false, b.note);
  }

  @Post('attendance/extra-work/:id/cancel') @Perm('attendance.self')
  extraCancel(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string) {
    return this.extra.cancel(eid, u, id);
  }

  // ---------------------------------------------------------------- configuration
  @Get('attendance/shifts') @Perm(...ANY, 'attendance.configure')
  shifts(@Eid() eid: string) {
    return this.cal.listShifts(eid);
  }

  @Post('attendance/shifts') @Perm('attendance.configure')
  shiftCreate(@Eid() eid: string, @CurrentUser() u: AuthUser, @Body() b: ShiftDto) {
    return this.cal.createShift(eid, b, u);
  }

  @Put('attendance/shifts/:id') @Perm('attendance.configure')
  shiftUpdate(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string, @Body() b: ShiftDto) {
    return this.cal.updateShift(eid, id, b, u);
  }

  @Delete('attendance/shifts/:id') @Perm('attendance.configure')
  shiftDelete(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string) {
    return this.cal.deleteShift(eid, id, u);
  }

  @Get('attendance/devices') @Perm('attendance.configure')
  deviceList(@Eid() eid: string) {
    return this.devices.list(eid);
  }

  @Get('attendance/devices/unclaimed') @Perm('attendance.configure')
  unclaimed() {
    return this.devices.unclaimedList();
  }

  @Post('attendance/devices') @Perm('attendance.configure')
  deviceCreate(@Eid() eid: string, @CurrentUser() u: AuthUser, @Body() b: DeviceDto) {
    return this.devices.create(eid, b, u);
  }

  @Patch('attendance/devices/:id') @Perm('attendance.configure')
  deviceUpdate(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string, @Body() b: UpdateDeviceDto) {
    return this.devices.update(eid, id, b, u);
  }

  @Delete('attendance/devices/:id') @Perm('attendance.configure')
  deviceDelete(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string) {
    return this.devices.remove(eid, id, u);
  }

  @Get('attendance/sites') @Perm('attendance.configure', 'attendance.checkin')
  sites(@Eid() eid: string) {
    return this.devices.listSites(eid);
  }

  @Post('attendance/sites') @Perm('attendance.configure')
  siteCreate(@Eid() eid: string, @Body() b: SiteDto) {
    return this.devices.createSite(eid, b);
  }

  @Put('attendance/sites/:id') @Perm('attendance.configure')
  siteUpdate(@Eid() eid: string, @Param('id') id: string, @Body() b: SiteDto) {
    return this.devices.updateSite(eid, id, b);
  }

  @Delete('attendance/sites/:id') @Perm('attendance.configure')
  siteDelete(@Eid() eid: string, @Param('id') id: string) {
    return this.devices.removeSite(eid, id);
  }

  @Get('attendance/settings') @Perm('attendance.configure', 'attendance.checkin')
  settings(@Eid() eid: string) {
    return this.devices.getSettings(eid);
  }

  @Put('attendance/settings') @Perm('attendance.configure')
  settingsUpdate(@Eid() eid: string, @CurrentUser() u: AuthUser, @Body() b: AttendanceSettingsDto) {
    return this.devices.updateSettings(eid, b, u);
  }

  // ---------------------------------------------------------------- how people may mark attendance
  @Get('attendance/my-methods') @Perm('attendance.self', 'attendance.checkin')
  myMethods(@Eid() eid: string, @CurrentUser() u: AuthUser) {
    return this.policies.myMethods(eid, u.sub);
  }

  @Get('attendance/policies') @Perm('attendance.configure')
  policyList(@Eid() eid: string) {
    return this.policies.list(eid);
  }

  @Get('attendance/policies/machines') @Perm('attendance.configure')
  policyMachines(@Eid() eid: string) {
    return this.policies.machines(eid);
  }

  @Post('attendance/policies') @Perm('attendance.configure')
  policyCreate(@Eid() eid: string, @CurrentUser() u: AuthUser, @Body() b: PolicyDto) {
    return this.policies.create(eid, b, u);
  }

  @Put('attendance/policies/:id') @Perm('attendance.configure')
  policyUpdate(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string, @Body() b: PolicyDto) {
    return this.policies.update(eid, id, b, u);
  }

  @Post('attendance/policies/:id/default') @Perm('attendance.configure')
  policyDefault(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string) {
    return this.policies.makeDefault(eid, id, u);
  }

  @Put('attendance/policies/:id/people') @Perm('attendance.configure')
  policyPeople(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string, @Body() b: PolicyPeopleDto) {
    return this.policies.setPeople(eid, id, b.userIds, u);
  }

  @Delete('attendance/policies/:id') @Perm('attendance.configure')
  policyDelete(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string) {
    return this.policies.remove(eid, id, u);
  }

  // ---------------------------------------------------------------- holidays
  @Get('holidays') @Perm('attendance.self', 'attendance.team', 'attendance.view_all', 'holidays.manage')
  holidays(@Eid() eid: string, @Query('year') year?: string, @Query('departmentId') dept?: string) {
    return this.cal.listHolidays(eid, Number(year) || new Date().getFullYear(), dept);
  }

  @Post('holidays') @Perm('holidays.manage')
  holidayCreate(@Eid() eid: string, @CurrentUser() u: AuthUser, @Body() b: HolidaysDto) {
    return this.cal.upsertHolidays(eid, b.items, u);
  }

  @Put('holidays/:id') @Perm('holidays.manage')
  holidayUpdate(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string, @Body() b: HolidayDto) {
    return this.cal.updateHoliday(eid, id, b, u);
  }

  @Delete('holidays/:id') @Perm('holidays.manage')
  holidayDelete(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string) {
    return this.cal.deleteHoliday(eid, id, u);
  }
}
