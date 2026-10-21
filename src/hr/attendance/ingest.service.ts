import { BadRequestException, ForbiddenException, Injectable, Logger } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { AuthUser } from '../../common/decorators';
import { oid } from '../../common/db/objectid';
import { toZoned, zonedToInstant } from '../../common/utils/dates';
import { AuditService } from '../../audit/audit.service';
import { User } from '../../org/org.schemas';
import { USER_BIOMETRIC_CHANGED } from '../../org/users.service';
import { AttendanceDevice, AttendanceSettings, AttendanceSite, DeviceUser, Punch, UnclaimedDevice } from './attendance.schemas';
import { AttendancePolicyService } from './policy.service';
import { WorkCalendarService } from './calendar.service';

const haversine = (a: { lat: number; lng: number }, b: { lat: number; lng: number }) => {
  const R = 6371000;
  const rad = (x: number) => (x * Math.PI) / 180;
  const dLat = rad(b.lat - a.lat);
  const dLng = rad(b.lng - a.lng);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
};

export interface DeviceRow {
  pin: string;
  /** device wall-clock "YYYY-MM-DD HH:mm:ss" */
  local: string;
}

@Injectable()
export class IngestService {
  private readonly log = new Logger('Attendance');

  constructor(
    @InjectModel(User.name) private readonly users: Model<User>,
    @InjectModel(Punch.name) private readonly punches: Model<Punch>,
    @InjectModel(AttendanceDevice.name) private readonly devices: Model<AttendanceDevice>,
    @InjectModel(UnclaimedDevice.name) private readonly unclaimed: Model<UnclaimedDevice>,
    @InjectModel(DeviceUser.name) private readonly deviceUsers: Model<DeviceUser>,
    @InjectModel(AttendanceSite.name) private readonly sites: Model<AttendanceSite>,
    @InjectModel(AttendanceSettings.name) private readonly settings: Model<AttendanceSettings>,
    private readonly cal: WorkCalendarService,
    private readonly policy: AttendancePolicyService,
    private readonly audit: AuditService,
  ) {}

  // ---------------------------------------------------------------- device (ADMS push) side

  /** Called on every device request. Returns the device if it is registered & enabled, otherwise records it as unclaimed. */
  async touchDevice(serial: string, ip?: string, info?: Partial<{ firmware: string; userCount: number; fpCount: number; logCount: number }>) {
    const device = await this.devices.findOne({ serial });
    if (!device) {
      await this.unclaimed.updateOne({ serial }, { $set: { serial, ip, lastSeenAt: new Date() }, $inc: { hits: 1 } }, { upsert: true });
      return null;
    }
    const set: any = { lastSeenAt: new Date() };
    if (info) set.info = { ...(device.info as any)?.toObject?.(), ...info, ip };
    await this.devices.updateOne({ _id: device._id }, set);
    return device.status === 'active' ? device : null;
  }

  async deviceOptions(serial: string, ip?: string, info?: any) {
    const device = await this.touchDevice(serial, ip, info);
    const eid = device?.enterpriseId;
    const tz = device ? device.timezone || (await this.cal.timezone(eid!)) : 'Asia/Kolkata';
    const offsetMin = this.offsetMinutes(tz);
    // First contact: ask for the whole log (0) so history is back-filled; afterwards continue from the device's own stamp.
    const stamp = device?.attStamp ?? '0';
    return [
      `GET OPTION FROM: ${serial}`,
      `ATTLOGStamp=${stamp}`,
      'OPERLOGStamp=0',
      'ATTPHOTOStamp=None',
      'ErrorDelay=60',
      'Delay=30',
      'TransTimes=00:00;14:05',
      'TransInterval=1',
      'TransFlag=TransData AttLog\tOpLog',
      `TimeZone=${offsetMin}`,
      'Realtime=1',
      'Encrypt=None',
    ].join('\n');
  }

  private offsetMinutes(tz: string): number {
    const now = new Date();
    const z = toZoned(now, tz);
    const [y, m, d] = z.date.split('-').map(Number);
    const asUtc = Date.UTC(y, m - 1, d, 0, 0, 0) + z.minutes * 60000 + z.seconds * 1000;
    return Math.round((asUtc - now.getTime()) / 60000);
  }

  /** Parses an ATTLOG body: `PIN \t YYYY-MM-DD HH:mm:ss \t status \t verify \t ...` per line. */
  parseAttLog(body: string): DeviceRow[] {
    const rows: DeviceRow[] = [];
    for (const line of (body || '').split(/\r?\n/)) {
      const parts = line.split('\t');
      if (parts.length < 2) continue;
      const pin = parts[0].trim();
      const local = parts[1].trim();
      if (!pin || !/^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}(:\d{2})?$/.test(local)) continue;
      rows.push({ pin, local });
    }
    return rows;
  }

  /** `USER PIN=12\tName=Asha\t...` lines from OPERLOG - kept so admins can map PINs by name. */
  parseUsers(body: string): Array<{ pin: string; name?: string }> {
    const out: Array<{ pin: string; name?: string }> = [];
    for (const line of (body || '').split(/\r?\n/)) {
      if (!/^USER(INFO)?\s/i.test(line)) continue;
      const kv = Object.fromEntries(line.replace(/^USER(INFO)?\s+/i, '').split('\t').map((p) => p.split('=')).filter((x) => x.length >= 2).map(([k, ...v]) => [k.trim().toLowerCase(), v.join('=').trim()]));
      if (kv.pin) out.push({ pin: kv.pin, name: kv.name });
    }
    return out;
  }

  async ingestDevice(serial: string, rows: DeviceRow[], stamp?: string, ip?: string): Promise<number | null> {
    const device = await this.touchDevice(serial, ip);
    if (!device) return null; // device keeps its data and retries until an admin registers it
    const eid = device.enterpriseId;
    const tz = device.timezone || (await this.cal.timezone(eid));

    const pins = [...new Set(rows.map((r) => r.pin))];
    const people = await this.users.find({ enterpriseId: eid, biometricId: { $in: [...pins, ...pins.map((p) => String(Number(p))).filter((p) => p !== 'NaN')] } }).select('_id biometricId').lean();
    const byPin = new Map<string, Types.ObjectId>();
    for (const p of people) byPin.set(p.biometricId!, p._id);
    const resolve = (pin: string) => byPin.get(pin) ?? byPin.get(String(Number(pin))) ?? null;

    // a person whose policy does not allow the biometric machine (or this machine) still has the punch recorded, but it is not counted
    const policies = await this.policy.policiesFor(String(eid), [...byPin.values()]);
    const rejection = (userId: Types.ObjectId | null): string | undefined => {
      if (!userId) return undefined;
      const p = policies.get(String(userId));
      if (!p) return undefined;
      if (!p.biometric) return `"${p.name}" does not allow biometric attendance`;
      if (p.deviceSerials.length && !p.deviceSerials.includes(serial)) return `"${p.name}" only allows biometric attendance on specific machines`;
      return undefined;
    };
    const docs = rows.map((r) => {
      const [d, t] = r.local.replace('T', ' ').split(' ');
      const [h, mi, s] = t.split(':').map(Number);
      return {
        enterpriseId: eid,
        userId: resolve(r.pin),
        rejected: rejection(resolve(r.pin)),
        pin: r.pin,
        source: 'device' as const,
        deviceSerial: serial,
        at: zonedToInstant(r.local, tz),
        date: d,
        minutes: h * 60 + mi,
        seconds: s || 0,
      };
    });

    let inserted = 0;
    if (docs.length) {
      try {
        const res: any = await this.punches.insertMany(docs, { ordered: false, rawResult: true } as any);
        inserted = res.insertedCount ?? docs.length;
      } catch (e: any) {
        // duplicates (device resending history) are expected - count what actually went in
        if (e.code === 11000 || e.writeErrors) inserted = e.result?.insertedCount ?? e.insertedDocs?.length ?? docs.length - (e.writeErrors?.length ?? 0);
        else throw e;
      }
    }
    const lastAt = docs.reduce<Date | null>((m, d) => (!m || d.at > m ? d.at : m), null);
    await this.devices.updateOne({ _id: device._id }, { ...(stamp ? { attStamp: stamp } : {}), ...(lastAt ? { lastPunchAt: lastAt } : {}), $inc: { totalPunches: inserted } });
    this.log.log(`device ${serial}: ${rows.length} rows, ${inserted} new`);
    return rows.length;
  }

  async recordDeviceUsers(serial: string, list: Array<{ pin: string; name?: string }>) {
    const device = await this.devices.findOne({ serial });
    if (!device || !list.length) return;
    await this.deviceUsers.bulkWrite(
      list.map((u) => ({ updateOne: { filter: { enterpriseId: device.enterpriseId, serial, pin: u.pin }, update: { $set: { name: u.name } }, upsert: true } })),
      { ordered: false },
    );
  }

  // ---------------------------------------------------------------- PIN mapping

  @OnEvent(USER_BIOMETRIC_CHANGED)
  async onBiometricChanged(e: { eid: string; userId: string; biometricId?: string }) {
    if (!e.biometricId) return;
    const pins = [e.biometricId, String(Number(e.biometricId))].filter((p) => p !== 'NaN');
    const r = await this.punches.updateMany({ enterpriseId: oid(e.eid), pin: { $in: pins }, userId: null }, { userId: oid(e.userId) });
    if (r.modifiedCount) this.log.log(`attributed ${r.modifiedCount} earlier punches of PIN ${e.biometricId}`);
  }

  /** PINs that have punches but no person - with the name the device reports, to make mapping a pick-list. */
  async unmappedPins(eid: string) {
    const rows = await this.punches.aggregate([
      { $match: { enterpriseId: oid(eid), userId: null, pin: { $ne: null } } },
      { $group: { _id: '$pin', punches: { $sum: 1 }, firstDate: { $min: '$date' }, lastDate: { $max: '$date' }, devices: { $addToSet: '$deviceSerial' } } },
      { $sort: { punches: -1 } },
      { $limit: 200 },
    ]);
    const names = await this.deviceUsers.find({ enterpriseId: oid(eid), pin: { $in: rows.map((r) => r._id) } }).lean();
    const nameOf = new Map(names.map((n) => [n.pin, n.name]));
    return rows.map((r) => ({ pin: r._id, punches: r.punches, firstDate: r.firstDate, lastDate: r.lastDate, devices: r.devices, deviceName: nameOf.get(r._id) ?? null }));
  }

  async mapPin(eid: string, actor: AuthUser, pin: string, userId: string) {
    const u = await this.users.findOne({ _id: oid(userId), enterpriseId: oid(eid) });
    if (!u) throw new BadRequestException('Unknown user');
    const clash = await this.users.findOne({ enterpriseId: oid(eid), biometricId: pin, _id: { $ne: u._id } }).select('name').lean();
    if (clash) throw new BadRequestException(`PIN ${pin} already belongs to ${clash.name}`);
    u.biometricId = pin;
    await u.save();
    await this.onBiometricChanged({ eid, userId, biometricId: pin });
    this.audit.record(actor, 'attendance.pin_mapped', 'user', u._id, { pin });
    return { ok: true };
  }

  // ---------------------------------------------------------------- mobile / browser check-in

  async checkIn(eid: string, userId: string, loc?: { lat?: number; lng?: number; accuracy?: number }) {
    const policy = await this.policy.policyFor(eid, userId);
    if (!policy.siteCheckIn && !policy.remoteCheckIn) throw new ForbiddenException(`Your attendance policy ("${policy.name}") does not allow checking in from the app. Mark attendance on the biometric machine.`);
    const hasLoc = loc?.lat !== undefined && loc?.lng !== undefined;
    if (policy.requireLocation && !hasLoc) throw new BadRequestException('Location is required to check in. Allow location access and retry.');

    // anywhere-check-in is allowed -> the site only adds context; site-only people must be inside one of their approved sites
    const mustBeOnSite = !policy.remoteCheckIn;
    if (mustBeOnSite && !hasLoc) throw new BadRequestException('You can only check in at an approved site. Turn on location and retry.');
    let geo: any;
    if (hasLoc) {
      const point = { lat: loc!.lat!, lng: loc!.lng! };
      const all = await this.sites.find({ enterpriseId: oid(eid), active: true }).lean();
      const sites = mustBeOnSite && policy.siteIds.length ? all.filter((s) => policy.siteIds.includes(String(s._id))) : all;
      const near = sites.map((s) => ({ s, d: haversine(point, s) })).sort((a, b) => a.d - b.d)[0];
      geo = { ...point, accuracy: loc!.accuracy };
      if (near && near.d <= near.s.radiusMeters) Object.assign(geo, { siteId: near.s._id, siteName: near.s.name, distanceMeters: Math.round(near.d) });
      else if (near) Object.assign(geo, { siteName: near.s.name, distanceMeters: Math.round(near.d) });
      if (mustBeOnSite) {
        if (!sites.length) throw new BadRequestException('No approved site is set up for your policy. Ask an administrator.');
        if (!near || near.d > near.s.radiusMeters) throw new BadRequestException(`You are ${Math.round(near!.d)} m from ${near!.s.name}; check-in is allowed within ${near!.s.radiusMeters} m.`);
      }
    }

    const tz = await this.cal.timezone(eid);
    const now = new Date();
    const z = toZoned(now, tz);
    const last = await this.punches.findOne({ enterpriseId: oid(eid), userId: oid(userId), date: z.date }).sort({ at: -1 }).lean();
    if (last && now.getTime() - last.at.getTime() < 60_000) throw new BadRequestException('You just checked in - wait a minute before punching again.');
    const user = await this.users.findById(oid(userId)).select('biometricId').lean();
    const punch = await this.punches.create({ enterpriseId: oid(eid), userId: oid(userId), pin: user?.biometricId, source: 'mobile', at: now, date: z.date, minutes: Math.floor(z.minutes), seconds: z.seconds, geo, createdBy: oid(userId) });
    return punch;
  }

  // ---------------------------------------------------------------- bulk import (CSV / Excel parsed by the client)

  async importPunches(eid: string, actor: AuthUser, rows: Array<{ identifier: string; datetime: string }>) {
    if (rows.length > 20000) throw new BadRequestException('Import at most 20,000 rows at a time');
    const tz = await this.cal.timezone(eid);
    const ids = [...new Set(rows.map((r) => r.identifier.trim()))];
    const people = await this.users.find({ enterpriseId: oid(eid), $or: [{ biometricId: { $in: ids } }, { employeeCode: { $in: ids } }, { email: { $in: ids.map((i) => i.toLowerCase()) } }] }).select('_id biometricId employeeCode email').lean();
    const find = (idf: string) => people.find((p) => p.biometricId === idf || p.employeeCode === idf || p.email === idf.toLowerCase());
    const errors: Array<{ row: number; error: string }> = [];
    const docs: any[] = [];
    rows.forEach((r, i) => {
      const p = find(r.identifier.trim());
      const m = r.datetime.trim().match(/^(\d{4}-\d{2}-\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?/);
      if (!p) return errors.push({ row: i + 1, error: `No person matches "${r.identifier}"` });
      if (!m) return errors.push({ row: i + 1, error: `Bad date-time "${r.datetime}" (use YYYY-MM-DD HH:mm)` });
      docs.push({ enterpriseId: oid(eid), userId: p._id, pin: p.biometricId, source: 'import', at: zonedToInstant(`${m[1]} ${m[2]}:${m[3]}:${m[4] ?? '00'}`, tz), date: m[1], minutes: +m[2] * 60 + +m[3], seconds: +(m[4] ?? 0), createdBy: oid(actor.sub) });
    });
    if (docs.length) await this.punches.insertMany(docs);
    this.audit.record(actor, 'attendance.punches_imported', 'attendance', undefined, { imported: docs.length, rejected: errors.length });
    return { imported: docs.length, rejected: errors.length, errors: errors.slice(0, 100) };
  }

  assertSameEnterprise(a: Types.ObjectId, b: string) {
    if (String(a) !== b) throw new ForbiddenException();
  }
}
