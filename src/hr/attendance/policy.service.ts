import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { AuthUser } from '../../common/decorators';
import { oid } from '../../common/db/objectid';
import { AuditService } from '../../audit/audit.service';
import { User } from '../../org/org.schemas';
import { AttendanceDevice, AttendancePolicy, AttendancePolicyAssignment, AttendanceSettings, AttendanceSite } from './attendance.schemas';

export interface PolicyInput {
  name: string;
  description?: string;
  biometric?: boolean;
  deviceSerials?: string[];
  siteCheckIn?: boolean;
  siteIds?: string[];
  remoteCheckIn?: boolean;
  requireLocation?: boolean;
}

/** What a person is allowed to do, resolved from their assignment or the enterprise default. */
export interface EffectivePolicy {
  id: string;
  name: string;
  biometric: boolean;
  deviceSerials: string[];
  siteCheckIn: boolean;
  siteIds: string[];
  remoteCheckIn: boolean;
  requireLocation: boolean;
  isDefault: boolean;
}

const out = (p: any): EffectivePolicy => ({ id: String(p._id), name: p.name, biometric: !!p.biometric, deviceSerials: p.deviceSerials ?? [], siteCheckIn: !!p.siteCheckIn, siteIds: (p.siteIds ?? []).map(String), remoteCheckIn: !!p.remoteCheckIn, requireLocation: !!p.requireLocation, isDefault: !!p.isDefault });

@Injectable()
export class AttendancePolicyService {
  constructor(
    @InjectModel(AttendancePolicy.name) private readonly policies: Model<AttendancePolicy>,
    @InjectModel(AttendancePolicyAssignment.name) private readonly assignments: Model<AttendancePolicyAssignment>,
    @InjectModel(AttendanceSite.name) private readonly sites: Model<AttendanceSite>,
    @InjectModel(AttendanceDevice.name) private readonly devices: Model<AttendanceDevice>,
    @InjectModel(AttendanceSettings.name) private readonly legacy: Model<AttendanceSettings>,
    @InjectModel(User.name) private readonly users: Model<User>,
    private readonly audit: AuditService,
  ) {}

  /** Every enterprise has exactly one default policy; it starts permissive, as attendance always was. */
  async ensureDefault(eid: string | Types.ObjectId) {
    const e = oid(eid);
    const found = await this.policies.findOne({ enterpriseId: e, isDefault: true });
    if (found) return found;
    // enterprises that used the old "require geofence / location" switches keep exactly that behaviour
    const old = await this.legacy.findOne({ enterpriseId: e }).lean();
    try {
      return await this.policies.create({ enterpriseId: e, name: 'Everyone', description: 'Used for anyone without a policy of their own.', isDefault: true, biometric: true, siteCheckIn: true, remoteCheckIn: !old?.requireGeofence, requireLocation: !!old?.requireLocation });
    } catch {
      // another request created it first, or an admin already used the name
      return (await this.policies.findOne({ enterpriseId: e, isDefault: true })) ?? (await this.policies.findOneAndUpdate({ enterpriseId: e, name: 'Everyone' }, { isDefault: true }, { new: true }))!;
    }
  }

  async policyFor(eid: string, userId: string | Types.ObjectId): Promise<EffectivePolicy> {
    return (await this.policiesFor(eid, [userId])).get(String(userId))!;
  }

  /** Resolves many people at once (used when a batch of device punches arrives). */
  async policiesFor(eid: string, userIds: Array<string | Types.ObjectId>): Promise<Map<string, EffectivePolicy>> {
    const def = out(await this.ensureDefault(eid));
    const ids = [...new Set(userIds.map(String))];
    const asg = await this.assignments.find({ enterpriseId: oid(eid), userId: { $in: ids.map(oid) } }).lean();
    const pols = new Map((await this.policies.find({ _id: { $in: asg.map((a) => a.policyId) } }).lean()).map((p) => [String(p._id), out(p)]));
    const res = new Map<string, EffectivePolicy>();
    for (const id of ids) {
      const a = asg.find((x) => String(x.userId) === id);
      res.set(id, (a && pols.get(String(a.policyId))) || def);
    }
    return res;
  }

  // ---------------------------------------------------------------- admin

  async list(eid: string) {
    await this.ensureDefault(eid);
    const [pols, asg, sites] = await Promise.all([this.policies.find({ enterpriseId: oid(eid) }).sort({ isDefault: -1, name: 1 }).lean(), this.assignments.find({ enterpriseId: oid(eid) }).lean(), this.sites.find({ enterpriseId: oid(eid) }).select('name').lean()]);
    const siteName = new Map(sites.map((s) => [String(s._id), s.name]));
    const everyone = await this.users.countDocuments({ enterpriseId: oid(eid), status: { $ne: 'disabled' } });
    return pols.map((p: any) => {
      const userIds = asg.filter((a) => String(a.policyId) === String(p._id)).map((a) => String(a.userId));
      return { ...out(p), id: String(p._id), description: p.description, userIds, userCount: p.isDefault ? Math.max(0, everyone - asg.length) : userIds.length, siteNames: (p.siteIds ?? []).map((i: any) => siteName.get(String(i))).filter(Boolean) };
    });
  }

  private async clean(eid: string, dto: PolicyInput) {
    if (dto.siteIds?.length) {
      const n = await this.sites.countDocuments({ _id: { $in: dto.siteIds.map(oid) }, enterpriseId: oid(eid) });
      if (n !== new Set(dto.siteIds).size) throw new BadRequestException('Unknown site in the policy');
    }
    const data: any = { name: dto.name.trim(), description: dto.description, biometric: dto.biometric ?? true, siteCheckIn: dto.siteCheckIn ?? true, remoteCheckIn: dto.remoteCheckIn ?? false, requireLocation: dto.requireLocation ?? false, deviceSerials: [...new Set(dto.deviceSerials ?? [])], siteIds: [...new Set(dto.siteIds ?? [])].map(oid) };
    if (!data.biometric && !data.siteCheckIn && !data.remoteCheckIn) throw new BadRequestException('Allow at least one way to mark attendance');
    return data;
  }

  async create(eid: string, dto: PolicyInput, actor: AuthUser) {
    const data = await this.clean(eid, dto);
    try {
      const p = await this.policies.create({ ...data, enterpriseId: oid(eid) });
      this.audit.record(actor, 'attendance.policy_created', 'attendance_policy', p._id, { name: p.name });
      return p;
    } catch (e: any) {
      if (e.code === 11000) throw new ConflictException('A policy with this name already exists');
      throw e;
    }
  }

  async update(eid: string, id: string, dto: PolicyInput, actor: AuthUser) {
    const data = await this.clean(eid, dto);
    try {
      const p = await this.policies.findOneAndUpdate({ _id: oid(id), enterpriseId: oid(eid) }, data, { new: true });
      if (!p) throw new NotFoundException('Policy not found');
      this.audit.record(actor, 'attendance.policy_updated', 'attendance_policy', p._id, { name: p.name });
      return p;
    } catch (e: any) {
      if (e.code === 11000) throw new ConflictException('A policy with this name already exists');
      throw e;
    }
  }

  async makeDefault(eid: string, id: string, actor: AuthUser) {
    const p = await this.policies.findOne({ _id: oid(id), enterpriseId: oid(eid) });
    if (!p) throw new NotFoundException('Policy not found');
    await this.policies.updateMany({ enterpriseId: oid(eid), _id: { $ne: p._id } }, { isDefault: false });
    p.isDefault = true;
    await p.save();
    await this.assignments.deleteMany({ enterpriseId: oid(eid), policyId: p._id }); // the default is what unassigned people get
    this.audit.record(actor, 'attendance.policy_default', 'attendance_policy', p._id, { name: p.name });
    return p;
  }

  /** People who are not on the default policy are listed explicitly; deleting a policy sends them back to the default. */
  async remove(eid: string, id: string, actor: AuthUser) {
    const p = await this.policies.findOne({ _id: oid(id), enterpriseId: oid(eid) });
    if (!p) throw new NotFoundException('Policy not found');
    if (p.isDefault) throw new BadRequestException('Make another policy the default before deleting this one');
    const n = await this.assignments.deleteMany({ enterpriseId: oid(eid), policyId: p._id });
    await p.deleteOne();
    this.audit.record(actor, 'attendance.policy_deleted', 'attendance_policy', p._id, { name: p.name, movedToDefault: n.deletedCount });
    return { ok: true, movedToDefault: n.deletedCount };
  }

  /** Makes exactly these people follow this policy; anyone it used to cover who is not listed goes back to the default. */
  async setPeople(eid: string, id: string, userIds: string[], actor: AuthUser) {
    const p = await this.policies.findOne({ _id: oid(id), enterpriseId: oid(eid) });
    if (!p) throw new NotFoundException('Policy not found');
    if (p.isDefault) throw new BadRequestException('The default policy covers everyone who has no policy of their own');
    const ids = [...new Set(userIds)];
    if (ids.length && (await this.users.countDocuments({ _id: { $in: ids.map(oid) }, enterpriseId: oid(eid) })) !== ids.length) throw new BadRequestException('Unknown person in the list');
    await this.assignments.deleteMany({ enterpriseId: oid(eid), policyId: p._id, userId: { $nin: ids.map(oid) } });
    if (ids.length) await this.assignments.bulkWrite(ids.map((u) => ({ updateOne: { filter: { enterpriseId: oid(eid), userId: oid(u) }, update: { $set: { policyId: p._id } }, upsert: true } })), { ordered: false });
    this.audit.record(actor, 'attendance.policy_assigned', 'attendance_policy', p._id, { name: p.name, people: ids.length });
    return { ok: true, people: ids.length };
  }

  // ---------------------------------------------------------------- what the app shows a person

  async myMethods(eid: string, userId: string) {
    const p = await this.policyFor(eid, userId);
    const sites = p.siteIds.length ? await this.sites.find({ _id: { $in: p.siteIds.map(oid) }, active: true }).select('name radiusMeters').lean() : await this.sites.find({ enterpriseId: oid(eid), active: true }).select('name radiusMeters').lean();
    return { policy: { id: p.id, name: p.name }, biometric: p.biometric, siteCheckIn: p.siteCheckIn, remoteCheckIn: p.remoteCheckIn, requireLocation: p.requireLocation, canCheckInFromApp: p.siteCheckIn || p.remoteCheckIn, sites: sites.map((s: any) => ({ id: String(s._id), name: s.name, radiusMeters: s.radiusMeters })) };
  }

  /** Machines an admin can pick when restricting biometric punches. */
  machines(eid: string) {
    return this.devices.find({ enterpriseId: oid(eid) }).select('serial name').sort({ name: 1 }).lean();
  }
}
