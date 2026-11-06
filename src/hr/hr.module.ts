import { Module, OnModuleInit } from '@nestjs/common';
import { MongooseModule, InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { ProvisioningRegistry } from '../common/provisioning.registry';
import {
  AttendanceDeduction, AttendanceDeductionSchema, AttendancePolicy, AttendancePolicySchema, AttendancePolicyAssignment, AttendancePolicyAssignmentSchema, AttendanceDevice, AttendanceDeviceSchema, AttendanceSettings, AttendanceSettingsSchema, AttendanceSite, AttendanceSiteSchema,
  DeviceUser, DeviceUserSchema, ExtraWork, ExtraWorkSchema, Holiday, HolidaySchema, Punch, PunchSchema, Regularisation, RegularisationSchema, Shift, ShiftSchema, UnclaimedDevice, UnclaimedDeviceSchema,
} from './attendance/attendance.schemas';
import { AdmsController } from './attendance/adms.controller';
import { AttendanceController } from './attendance/attendance.controller';
import { AttendanceService } from './attendance/attendance.service';
import { WorkCalendarService } from './attendance/calendar.service';
import { DevicesService } from './attendance/devices.service';
import { IngestService } from './attendance/ingest.service';
import { AttendancePolicyService } from './attendance/policy.service';
import { ExtraWorkService } from './attendance/extra-work.service';
import { RegularisationService } from './attendance/regularisation.service';
import { DEFAULT_LEAVE_TYPES, LeaveService } from './leave/leave.service';
import { LeaveController } from './leave/leave.controller';
import { LeaveBalance, LeaveBalanceSchema, LeaveRequest, LeaveRequestSchema, LeaveType, LeaveTypeSchema } from './leave/leave.schemas';

@Module({
  imports: [
    MongooseModule.forFeature([
      { name: Shift.name, schema: ShiftSchema },
      { name: AttendanceDevice.name, schema: AttendanceDeviceSchema },
      { name: UnclaimedDevice.name, schema: UnclaimedDeviceSchema },
      { name: DeviceUser.name, schema: DeviceUserSchema },
      { name: Punch.name, schema: PunchSchema },
      { name: AttendanceSite.name, schema: AttendanceSiteSchema },
      { name: AttendanceSettings.name, schema: AttendanceSettingsSchema },
      { name: Regularisation.name, schema: RegularisationSchema },
      { name: ExtraWork.name, schema: ExtraWorkSchema },
      { name: AttendanceDeduction.name, schema: AttendanceDeductionSchema },
      { name: AttendancePolicy.name, schema: AttendancePolicySchema },
      { name: AttendancePolicyAssignment.name, schema: AttendancePolicyAssignmentSchema },
      { name: Holiday.name, schema: HolidaySchema },
      { name: LeaveType.name, schema: LeaveTypeSchema },
      { name: LeaveBalance.name, schema: LeaveBalanceSchema },
      { name: LeaveRequest.name, schema: LeaveRequestSchema },
    ]),
  ],
  controllers: [AttendanceController, AdmsController, LeaveController],
  providers: [WorkCalendarService, AttendanceService, AttendancePolicyService, IngestService, RegularisationService, ExtraWorkService, DevicesService, LeaveService],
  exports: [WorkCalendarService, AttendanceService, MongooseModule],
})
export class HrModule implements OnModuleInit {
  constructor(
    private readonly provisioning: ProvisioningRegistry,
    private readonly cal: WorkCalendarService,
    @InjectModel(LeaveType.name) private readonly leaveTypes: Model<LeaveType>,
    @InjectModel(AttendanceSettings.name) private readonly settings: Model<AttendanceSettings>,
    private readonly policies: AttendancePolicyService,
  ) {}

  onModuleInit() {
    this.provisioning.register('attendance', async (eid: Types.ObjectId) => {
      await this.cal.defaultShift(eid);
      await this.settings.updateOne({ enterpriseId: eid }, { $setOnInsert: { enterpriseId: eid } }, { upsert: true });
      await this.policies.ensureDefault(eid);
    });
    this.provisioning.register('leave', async (eid: Types.ObjectId) => {
      for (const t of DEFAULT_LEAVE_TYPES) await this.leaveTypes.updateOne({ enterpriseId: eid, code: t.code }, { $setOnInsert: { ...t, enterpriseId: eid } }, { upsert: true });
    });
  }
}
