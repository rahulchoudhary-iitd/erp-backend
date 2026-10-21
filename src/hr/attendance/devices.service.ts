import { ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import { AuthUser } from '../../common/decorators';
import { oid } from '../../common/db/objectid';
import { AuditService } from '../../audit/audit.service';
import { AttendanceDevice, AttendanceSettings, AttendanceSite, UnclaimedDevice } from './attendance.schemas';

const ONLINE_WINDOW_MS = 10 * 60 * 1000;

@Injectable()
export class DevicesService {
  constructor(
    @InjectModel(AttendanceDevice.name) private readonly devices: Model<AttendanceDevice>,
    @InjectModel(UnclaimedDevice.name) private readonly unclaimed: Model<UnclaimedDevice>,
    @InjectModel(AttendanceSite.name) private readonly sites: Model<AttendanceSite>,
    @InjectModel(AttendanceSettings.name) private readonly settings: Model<AttendanceSettings>,
    private readonly audit: AuditService,
  ) {}

  async list(eid: string) {
    const items = await this.devices.find({ enterpriseId: oid(eid) }).sort({ name: 1 }).lean();
    return items.map((d: any) => ({ ...d, id: String(d._id), _id: undefined, online: !!d.lastSeenAt && Date.now() - new Date(d.lastSeenAt).getTime() < ONLINE_WINDOW_MS }));
  }

  /** Devices that have called in but are not registered anywhere. Only the serial/ip/time is exposed. */
  async unclaimedList() {
    return this.unclaimed.find().sort({ lastSeenAt: -1 }).limit(50);
  }

  async create(eid: string, dto: { serial: string; name: string; location?: string; timezone?: string }, actor: AuthUser) {
    const serial = dto.serial.trim();
    const exists = await this.devices.findOne({ serial }).lean();
    if (exists) throw new ConflictException(String(exists.enterpriseId) === eid ? 'This device is already registered' : 'This serial number belongs to another enterprise');
    const d = await this.devices.create({ ...dto, serial, enterpriseId: oid(eid) });
    await this.unclaimed.deleteOne({ serial });
    this.audit.record(actor, 'attendance.device_registered', 'device', d._id, { serial });
    return d;
  }

  async update(eid: string, id: string, dto: { name?: string; location?: string; timezone?: string; status?: 'active' | 'disabled' }, actor: AuthUser) {
    const d = await this.devices.findOneAndUpdate({ _id: oid(id), enterpriseId: oid(eid) }, dto, { new: true });
    if (!d) throw new NotFoundException('Device not found');
    this.audit.record(actor, 'attendance.device_updated', 'device', d._id);
    return d;
  }

  async remove(eid: string, id: string, actor: AuthUser) {
    await this.devices.deleteOne({ _id: oid(id), enterpriseId: oid(eid) });
    this.audit.record(actor, 'attendance.device_removed', 'device', id);
    return { ok: true };
  }

  // sites ---------------------------------------------------------------
  listSites(eid: string) {
    return this.sites.find({ enterpriseId: oid(eid) }).sort({ name: 1 });
  }
  createSite(eid: string, dto: any) {
    return this.sites.create({ ...dto, enterpriseId: oid(eid) });
  }
  async updateSite(eid: string, id: string, dto: any) {
    const s = await this.sites.findOneAndUpdate({ _id: oid(id), enterpriseId: oid(eid) }, dto, { new: true });
    if (!s) throw new NotFoundException('Site not found');
    return s;
  }
  async removeSite(eid: string, id: string) {
    await this.sites.deleteOne({ _id: oid(id), enterpriseId: oid(eid) });
    return { ok: true };
  }

  // settings --------------------------------------------------------------
  async getSettings(eid: string) {
    return (await this.settings.findOne({ enterpriseId: oid(eid) })) ?? (await this.settings.create({ enterpriseId: oid(eid) }));
  }
  async updateSettings(eid: string, dto: Partial<{ requireGeofence: boolean; requireLocation: boolean; lockAfterDays: number }>, actor: AuthUser) {
    const s = await this.settings.findOneAndUpdate({ enterpriseId: oid(eid) }, dto, { upsert: true, new: true });
    this.audit.record(actor, 'attendance.settings_updated', 'attendance', undefined, dto);
    return s;
  }
}
