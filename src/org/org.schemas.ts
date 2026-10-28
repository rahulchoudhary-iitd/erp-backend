import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Types } from 'mongoose';
import { baseOptions } from '../common/db/schema-utils';

@Schema({ collection: 'roles', ...baseOptions })
export class Role {
  @Prop({ type: Types.ObjectId, required: true, index: true }) enterpriseId: Types.ObjectId;
  @Prop({ required: true, trim: true }) name: string;
  @Prop() description?: string;
  @Prop({ type: [String], default: [] }) permissions: string[];
  /** The built-in administrator role: always holds every permission of the enabled modules and cannot be edited. */
  @Prop({ default: false }) isSystem: boolean;
}
export const RoleSchema = SchemaFactory.createForClass(Role);
RoleSchema.index({ enterpriseId: 1, name: 1 }, { unique: true });

@Schema({ collection: 'departments', ...baseOptions })
export class Department {
  @Prop({ type: Types.ObjectId, required: true, index: true }) enterpriseId: Types.ObjectId;
  @Prop({ required: true, trim: true }) name: string;
  @Prop() code?: string;
  @Prop({ type: Types.ObjectId, default: null }) headId?: Types.ObjectId | null;
  @Prop({ type: Types.ObjectId, default: null }) parentId?: Types.ObjectId | null;
}
export const DepartmentSchema = SchemaFactory.createForClass(Department);
DepartmentSchema.index({ enterpriseId: 1, name: 1 }, { unique: true });

@Schema({ collection: 'users', ...baseOptions })
export class User {
  @Prop({ type: Types.ObjectId, required: true, index: true }) enterpriseId: Types.ObjectId;
  /** Globally unique so a person signs in with just e-mail + password. */
  @Prop({ required: true, unique: true, lowercase: true, trim: true }) email: string;
  @Prop({ required: true, trim: true }) name: string;
  @Prop() employeeCode?: string;
  @Prop() phone?: string;
  @Prop() designation?: string;
  @Prop({ type: Types.ObjectId, required: true, index: true }) roleId: Types.ObjectId;
  @Prop({ type: Types.ObjectId, default: null, index: true }) departmentId?: Types.ObjectId | null;
  /** Reporting manager - drives leave / regularisation approval and "team" views */
  @Prop({ type: Types.ObjectId, default: null, index: true }) managerId?: Types.ObjectId | null;
  @Prop({ enum: ['invited', 'active', 'disabled'], default: 'invited' }) status: 'invited' | 'active' | 'disabled';
  @Prop({ select: false }) passwordHash?: string;
  @Prop({ select: false }) setPasswordTokenHash?: string;
  @Prop({ select: false }) setPasswordTokenExpiresAt?: Date;
  @Prop() lastLoginAt?: Date;
  @Prop() joiningDate?: string; // YYYY-MM-DD
  @Prop() exitDate?: string;
  /** Hourly cost used by time tracking (optional) */
  @Prop({ default: 0 }) hourlyRate: number;

  // ---- attendance wiring (all optional) ----
  /** PIN / user id enrolled on the biometric device */
  @Prop() biometricId?: string;
  @Prop({ type: Types.ObjectId, default: null }) shiftId?: Types.ObjectId | null;
  /** When false the person is not graded (e.g. consultants): punches are kept, no absences are computed */
  @Prop({ default: true }) attendanceTracked: boolean;

  // ---- furniture plants ----
  /** the plants this person works at (ignored when allPlants) */
  @Prop({ type: [Types.ObjectId], default: [] }) plantIds: Types.ObjectId[];
  /** every plant, including plants added later */
  @Prop({ default: true }) allPlants: boolean;
}
export const UserSchema = SchemaFactory.createForClass(User);
UserSchema.index({ enterpriseId: 1, employeeCode: 1 }, { unique: true, partialFilterExpression: { employeeCode: { $type: 'string' } } });
UserSchema.index({ enterpriseId: 1, biometricId: 1 }, { unique: true, partialFilterExpression: { biometricId: { $type: 'string' } } });
UserSchema.index({ enterpriseId: 1, name: 1 });
UserSchema.index({ setPasswordTokenHash: 1 }, { sparse: true });
