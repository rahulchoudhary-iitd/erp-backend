import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Types } from 'mongoose';
import { baseOptions } from '../common/db/schema-utils';

@Schema({ _id: false })
export class EnterpriseSettings {
  @Prop({ default: 'Asia/Kolkata' }) timezone: string;
  @Prop({ default: 'INR' }) currency: string;
  @Prop({ default: 'en-IN' }) locale: string;
  @Prop({ default: 'PO' }) poPrefix: string;
  @Prop({ default: 'INV' }) invoicePrefix: string;
  /** Hours / days used to convert monthly salaries into hourly cost */
  @Prop({ default: 8 }) standardHoursPerDay: number;
  @Prop({ default: 26 }) standardDaysPerMonth: number;
  @Prop({ default: 18 }) defaultTaxPercent: number;
  /** Purchase orders above this value need approval (0 = every PO needs approval) */
  @Prop({ default: 0 }) poApprovalThreshold: number;
  /** Default terms and conditions printed on purchase orders (can be changed per order) */
  @Prop() poTerms?: string;
  /** Home state code (GST) used to suggest intra/inter-state tax treatment */
  @Prop() gstStateCode?: string;
}

@Schema({ _id: false })
export class Branding {
  @Prop() logoUrl?: string;
  @Prop({ default: '#4f46e5' }) primaryColor: string;
}

@Schema({ collection: 'enterprises', ...baseOptions })
export class Enterprise {
  @Prop({ required: true, trim: true }) name: string;
  @Prop({ required: true, unique: true, lowercase: true, trim: true }) slug: string;
  @Prop() legalName?: string;
  @Prop() addressLine1?: string;
  @Prop() addressLine2?: string;
  @Prop() city?: string;
  @Prop() state?: string;
  @Prop() pincode?: string;
  @Prop({ default: 'India' }) country: string;
  @Prop() gstNumber?: string;
  @Prop() registrationNumber?: string;
  @Prop() contactEmail?: string;
  @Prop() contactPhone?: string;
  @Prop({ enum: ['active', 'suspended'], default: 'active' }) status: 'active' | 'suspended';
  @Prop({ type: [String], default: [] }) enabledModules: string[];
  @Prop({ type: EnterpriseSettings, default: () => ({}) }) settings: EnterpriseSettings;
  @Prop({ type: Branding, default: () => ({}) }) branding: Branding;
  @Prop({ type: Types.ObjectId }) createdBy?: Types.ObjectId;
}
export const EnterpriseSchema = SchemaFactory.createForClass(Enterprise);

@Schema({ collection: 'super_admins', ...baseOptions })
export class SuperAdmin {
  @Prop({ required: true, unique: true, lowercase: true, trim: true }) email: string;
  @Prop({ required: true }) name: string;
  @Prop({ required: true }) passwordHash: string;
  @Prop() lastLoginAt?: Date;
  @Prop({ select: false }) setPasswordTokenHash?: string;
  @Prop({ select: false }) setPasswordTokenExpiresAt?: Date;
}
export const SuperAdminSchema = SchemaFactory.createForClass(SuperAdmin);
SuperAdminSchema.index({ setPasswordTokenHash: 1 }, { sparse: true });
