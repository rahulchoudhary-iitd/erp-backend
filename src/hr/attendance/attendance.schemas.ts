import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Types } from 'mongoose';
import { HistoryEntrySchema } from '../../common/history';
import { baseOptions } from '../../common/db/schema-utils';

@Schema({ _id: false })
export class WeeklyOffRule {
  /** 0 = Sunday ... 6 = Saturday */
  @Prop({ required: true }) weekday: number;
  /** Which occurrences in the month are off, e.g. [2, 4] = 2nd & 4th. Empty = every week. */
  @Prop({ type: [Number], default: [] }) weeks: number[];
}

@Schema({ _id: false })
export class DeductionSlab {
  /** Applies while shortfall < upToMinutes. null = no upper bound (catch-all). */
  @Prop({ type: Number, default: null }) upToMinutes: number | null;
  /** Fraction of a day treated as absent (0.25, 0.5, 1 ...) */
  @Prop({ required: true }) fraction: number;
  /** Slab may be forgiven using the monthly grace budget */
  @Prop({ default: false }) graceEligible: boolean;
}

/**
 * A work schedule: when the day starts/ends, which days are off, how strictly lateness is judged and how
 * shortfalls convert into absence. Everything the legacy system hard-coded is data here.
 */
@Schema({ collection: 'shifts', ...baseOptions })
export class Shift {
  @Prop({ type: Types.ObjectId, required: true, index: true }) enterpriseId: Types.ObjectId;
  @Prop({ required: true, trim: true }) name: string;
  @Prop({ required: true, match: /^\d{2}:\d{2}$/ }) startTime: string;
  @Prop({ required: true, match: /^\d{2}:\d{2}$/ }) endTime: string;
  @Prop({ type: [WeeklyOffRule], default: [{ weekday: 0, weeks: [] }] }) weeklyOffs: WeeklyOffRule[];
  /** Minutes after start still counted as on time */
  @Prop({ default: 5 }) lateToleranceMinutes: number;
  /** Minutes before end still counted as staying until the end */
  @Prop({ default: 5 }) earlyExitToleranceMinutes: number;
  /** Number of minor shortfalls forgiven per month */
  @Prop({ default: 3 }) graceBudgetPerMonth: number;
  @Prop({
    type: [DeductionSlab],
    default: [
      { upToMinutes: 30, fraction: 0.25, graceEligible: true },
      { upToMinutes: 60, fraction: 0.25, graceEligible: false },
      { upToMinutes: 300, fraction: 0.5, graceEligible: false },
      { upToMinutes: null, fraction: 1, graceEligible: false },
    ],
  })
  slabs: DeductionSlab[];
  /** What to do when only one punch exists on a working day */
  @Prop({ enum: ['absent', 'half', 'present'], default: 'absent' }) singlePunch: 'absent' | 'half' | 'present';
  /** Two punches closer than this are the same event (double swipe) */
  @Prop({ default: 5 }) minPunchGapMinutes: number;
  @Prop({ default: false }) isDefault: boolean;
}
export const ShiftSchema = SchemaFactory.createForClass(Shift);
ShiftSchema.index({ enterpriseId: 1, name: 1 }, { unique: true });

@Schema({ _id: false })
export class DeviceInfo {
  @Prop() firmware?: string;
  @Prop() userCount?: number;
  @Prop() fpCount?: number;
  @Prop() logCount?: number;
  @Prop() ip?: string;
}

@Schema({ collection: 'attendance_devices', ...baseOptions })
export class AttendanceDevice {
  @Prop({ type: Types.ObjectId, required: true, index: true }) enterpriseId: Types.ObjectId;
  /** Device serial number (the `SN` it sends). Globally unique: a device belongs to exactly one enterprise. */
  @Prop({ required: true, unique: true, trim: true }) serial: string;
  @Prop({ required: true }) name: string;
  @Prop() location?: string;
  @Prop({ default: 'eSSL' }) vendor: string;
  /** IANA zone the device clock is set to; defaults to the enterprise zone */
  @Prop() timezone?: string;
  @Prop({ enum: ['active', 'disabled'], default: 'active' }) status: 'active' | 'disabled';
  @Prop() lastSeenAt?: Date;
  @Prop() lastPunchAt?: Date;
  @Prop() attStamp?: string;
  @Prop({ type: DeviceInfo }) info?: DeviceInfo;
  @Prop({ default: 0 }) totalPunches: number;
}
export const AttendanceDeviceSchema = SchemaFactory.createForClass(AttendanceDevice);

/** Devices that called in but are not (yet) registered to an enterprise. Lets an admin claim them with one click. */
@Schema({ collection: 'unclaimed_devices', ...baseOptions })
export class UnclaimedDevice {
  @Prop({ required: true, unique: true }) serial: string;
  @Prop() ip?: string;
  @Prop() lastSeenAt: Date;
  @Prop({ default: 1 }) hits: number;
}
export const UnclaimedDeviceSchema = SchemaFactory.createForClass(UnclaimedDevice);
UnclaimedDeviceSchema.index({ lastSeenAt: 1 }, { expireAfterSeconds: 60 * 60 * 24 * 14 });

/** People enrolled on a device (PIN + name), reported by the device itself - makes PIN mapping a pick-list. */
@Schema({ collection: 'device_users', ...baseOptions })
export class DeviceUser {
  @Prop({ type: Types.ObjectId, required: true }) enterpriseId: Types.ObjectId;
  @Prop({ required: true }) serial: string;
  @Prop({ required: true }) pin: string;
  @Prop() name?: string;
}
export const DeviceUserSchema = SchemaFactory.createForClass(DeviceUser);
DeviceUserSchema.index({ enterpriseId: 1, serial: 1, pin: 1 }, { unique: true });

@Schema({ _id: false })
export class GeoPoint {
  @Prop() lat: number;
  @Prop() lng: number;
  @Prop() accuracy?: number;
  @Prop({ type: Types.ObjectId }) siteId?: Types.ObjectId;
  @Prop() siteName?: string;
  @Prop() distanceMeters?: number;
}

/** Raw, append-only punch log. Daily attendance is always derived from this + leave/holiday/regularisation data. */
@Schema({ collection: 'attendance_punches', ...baseOptions, timestamps: { createdAt: true, updatedAt: false } })
export class Punch {
  @Prop({ type: Types.ObjectId, required: true }) enterpriseId: Types.ObjectId;
  @Prop({ type: Types.ObjectId, default: null }) userId: Types.ObjectId | null;
  /** biometric PIN, kept so unmapped punches can be attributed later */
  @Prop() pin?: string;
  @Prop({ enum: ['device', 'mobile', 'manual', 'import'], required: true }) source: 'device' | 'mobile' | 'manual' | 'import';
  @Prop() deviceSerial?: string;
  @Prop({ required: true }) at: Date;
  /** Local calendar date / minute-of-day in the enterprise timezone at the time of the punch */
  @Prop({ required: true }) date: string;
  @Prop({ required: true }) minutes: number;
  @Prop({ default: 0 }) seconds: number;
  @Prop({ type: GeoPoint }) geo?: GeoPoint;
  @Prop() note?: string;
  /** set when the person's attendance policy does not allow this method; the punch is kept for the record but not counted */
  @Prop() rejected?: string;
  @Prop({ type: Types.ObjectId }) createdBy?: Types.ObjectId;
}
export const PunchSchema = SchemaFactory.createForClass(Punch);
PunchSchema.index({ enterpriseId: 1, userId: 1, date: 1 });
PunchSchema.index({ enterpriseId: 1, date: 1 });
PunchSchema.index({ enterpriseId: 1, pin: 1, userId: 1 });
PunchSchema.index({ enterpriseId: 1, deviceSerial: 1, pin: 1, at: 1 }, { unique: true, partialFilterExpression: { source: 'device' } });

@Schema({ collection: 'attendance_sites', ...baseOptions })
export class AttendanceSite {
  @Prop({ type: Types.ObjectId, required: true, index: true }) enterpriseId: Types.ObjectId;
  @Prop({ required: true }) name: string;
  @Prop({ required: true }) lat: number;
  @Prop({ required: true }) lng: number;
  @Prop({ default: 200 }) radiusMeters: number;
  @Prop({ default: true }) active: boolean;
}
export const AttendanceSiteSchema = SchemaFactory.createForClass(AttendanceSite);

@Schema({ collection: 'attendance_settings', ...baseOptions })
export class AttendanceSettings {
  @Prop({ type: Types.ObjectId, required: true, unique: true }) enterpriseId: Types.ObjectId;
  /** Mobile/browser check-ins must be inside one of the active sites */
  @Prop({ default: false }) requireGeofence: boolean;
  /** Check-ins without a location are rejected */
  @Prop({ default: false }) requireLocation: boolean;
  /** Lock edits to months older than N days (0 = never lock) */
  @Prop({ default: 0 }) lockAfterDays: number;
}
export const AttendanceSettingsSchema = SchemaFactory.createForClass(AttendanceSettings);

@Schema({ collection: 'attendance_regularisations', ...baseOptions })
export class Regularisation {
  @Prop({ type: Types.ObjectId, required: true, index: true }) enterpriseId: Types.ObjectId;
  @Prop({ type: Types.ObjectId, required: true, index: true }) userId: Types.ObjectId;
  @Prop({ required: true }) date: string;
  /** Which side(s) of the day are excused from lateness / early-exit grading */
  @Prop({ enum: ['in', 'out', 'both'], required: true }) type: 'in' | 'out' | 'both';
  @Prop() inTime?: string;
  @Prop() outTime?: string;
  @Prop({ required: true }) reason: string;
  @Prop({ enum: ['pending', 'approved', 'rejected', 'cancelled'], default: 'pending' }) status: 'pending' | 'approved' | 'rejected' | 'cancelled';
  /** The reporting manager at request time (anyone with attendance.approve may also decide) */
  @Prop({ type: Types.ObjectId, default: null }) approverId?: Types.ObjectId | null;
  @Prop({ type: Types.ObjectId }) decidedBy?: Types.ObjectId;
  @Prop() decidedAt?: Date;
  @Prop() decisionNote?: string;
  @Prop({ type: Types.ObjectId }) cancelledBy?: Types.ObjectId;
  @Prop() cancelledAt?: Date;
  @Prop({ type: [HistoryEntrySchema], default: [] }) history: any[];
}
export const RegularisationSchema = SchemaFactory.createForClass(Regularisation);
RegularisationSchema.index({ enterpriseId: 1, userId: 1, date: 1 });
RegularisationSchema.index({ enterpriseId: 1, status: 1, approverId: 1 });

/** Hours worked beyond the normal schedule, paid on top of the month once the manager approves */
@Schema({ collection: 'attendance_extra_work', ...baseOptions })
export class ExtraWork {
  @Prop({ type: Types.ObjectId, required: true, index: true }) enterpriseId: Types.ObjectId;
  @Prop({ type: Types.ObjectId, required: true, index: true }) userId: Types.ObjectId;
  @Prop({ required: true }) date: string;
  /** The extra window, same day (HH:MM). It may not overlap the shift, punches, regularised times or another extra entry */
  @Prop({ required: true }) startTime: string;
  @Prop({ required: true }) endTime: string;
  @Prop({ required: true }) hours: number;
  /** Length of the person's shift when asked; hours / (dayMinutes / 60) is the pay in days */
  @Prop({ required: true }) dayMinutes: number;
  @Prop({ required: true }) reason: string;
  @Prop({ enum: ['pending', 'approved', 'rejected', 'cancelled'], default: 'pending' }) status: 'pending' | 'approved' | 'rejected' | 'cancelled';
  @Prop({ type: Types.ObjectId, default: null }) approverId?: Types.ObjectId | null;
  @Prop({ type: Types.ObjectId }) decidedBy?: Types.ObjectId;
  @Prop() decidedAt?: Date;
  @Prop() decisionNote?: string;
  @Prop({ type: [HistoryEntrySchema], default: [] }) history: any[];
}
export const ExtraWorkSchema = SchemaFactory.createForClass(ExtraWork);
ExtraWorkSchema.index({ enterpriseId: 1, userId: 1, date: 1 });
ExtraWorkSchema.index({ enterpriseId: 1, status: 1, approverId: 1 });

@Schema({ collection: 'attendance_deductions', ...baseOptions })
export class AttendanceDeduction {
  @Prop({ type: Types.ObjectId, required: true, index: true }) enterpriseId: Types.ObjectId;
  @Prop({ type: Types.ObjectId, required: true }) userId: Types.ObjectId;
  @Prop({ required: true }) date: string;
  /** 0 < fraction <= 1 of a day */
  @Prop({ required: true }) fraction: number;
  @Prop({ required: true }) reason: string;
  @Prop({ type: Types.ObjectId }) createdBy?: Types.ObjectId;
}
export const AttendanceDeductionSchema = SchemaFactory.createForClass(AttendanceDeduction);
AttendanceDeductionSchema.index({ enterpriseId: 1, userId: 1, date: 1 }, { unique: true });

@Schema({ collection: 'holidays', ...baseOptions })
export class Holiday {
  @Prop({ type: Types.ObjectId, required: true, index: true }) enterpriseId: Types.ObjectId;
  @Prop({ required: true }) date: string;
  @Prop({ required: true }) name: string;
  @Prop({ enum: ['public', 'company', 'optional'], default: 'public' }) kind: 'public' | 'company' | 'optional';
  /** Empty = applies to everyone, otherwise only to people in these departments */
  @Prop({ type: [Types.ObjectId], default: [] }) departmentIds: Types.ObjectId[];
}
export const HolidaySchema = SchemaFactory.createForClass(Holiday);
HolidaySchema.index({ enterpriseId: 1, date: 1, name: 1 }, { unique: true });

/**
 * Which ways a person may mark attendance. One policy is the enterprise default; admins can give individuals another.
 *  - biometric:   punches from the biometric machines count (optionally only from certain machines)
 *  - siteCheckIn: check in from the app while standing inside an approved site (geofence)
 *  - remoteCheckIn: check in from the app from anywhere (work from home, field staff)
 * Punches entered by HR (manual / imported corrections) are always accepted.
 */
@Schema({ collection: 'attendance_policies', ...baseOptions })
export class AttendancePolicy {
  @Prop({ type: Types.ObjectId, required: true, index: true }) enterpriseId: Types.ObjectId;
  @Prop({ required: true, trim: true }) name: string;
  @Prop() description?: string;
  @Prop({ default: true }) biometric: boolean;
  @Prop({ type: [String], default: [] }) deviceSerials: string[];
  @Prop({ default: true }) siteCheckIn: boolean;
  /** empty = any active site */
  @Prop({ type: [Types.ObjectId], default: [] }) siteIds: Types.ObjectId[];
  @Prop({ default: true }) remoteCheckIn: boolean;
  /** app check-ins must carry the phone's location */
  @Prop({ default: false }) requireLocation: boolean;
  @Prop({ default: false }) isDefault: boolean;
}
export const AttendancePolicySchema = SchemaFactory.createForClass(AttendancePolicy);
AttendancePolicySchema.index({ enterpriseId: 1, name: 1 }, { unique: true });

@Schema({ collection: 'attendance_policy_assignments', ...baseOptions })
export class AttendancePolicyAssignment {
  @Prop({ type: Types.ObjectId, required: true }) enterpriseId: Types.ObjectId;
  @Prop({ type: Types.ObjectId, required: true }) userId: Types.ObjectId;
  @Prop({ type: Types.ObjectId, required: true, index: true }) policyId: Types.ObjectId;
}
export const AttendancePolicyAssignmentSchema = SchemaFactory.createForClass(AttendancePolicyAssignment);
AttendancePolicyAssignmentSchema.index({ enterpriseId: 1, userId: 1 }, { unique: true });
