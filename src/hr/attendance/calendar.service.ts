import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { AuthUser } from '../../common/decorators';
import { eq, oid } from '../../common/db/objectid';
import { AuditService } from '../../audit/audit.service';
import { User } from '../../org/org.schemas';
import { Enterprise } from '../../platform/enterprise.schema';
import { Holiday, Shift } from './attendance.schemas';
import { ShiftRules } from './engine';

export const DEFAULT_SHIFT = {
  name: 'General shift',
  startTime: '09:30',
  endTime: '18:30',
  weeklyOffs: [{ weekday: 0, weeks: [] as number[] }],
};

export function toRules(s: any): ShiftRules {
  return {
    startTime: s.startTime,
    endTime: s.endTime,
    weeklyOffs: (s.weeklyOffs ?? []).map((w: any) => ({ weekday: w.weekday, weeks: w.weeks ?? [] })),
    lateToleranceMinutes: s.lateToleranceMinutes ?? 5,
    earlyExitToleranceMinutes: s.earlyExitToleranceMinutes ?? 5,
    graceBudgetPerMonth: s.graceBudgetPerMonth ?? 3,
    slabs: (s.slabs ?? []).map((x: any) => ({ upToMinutes: x.upToMinutes ?? null, fraction: x.fraction, graceEligible: !!x.graceEligible })),
    singlePunch: s.singlePunch ?? 'absent',
    minPunchGapMinutes: s.minPunchGapMinutes ?? 5,
  };
}

/** Shifts, holidays and the "is this a working day for that person?" question - shared by attendance and leave. */
@Injectable()
export class WorkCalendarService {
  constructor(
    @InjectModel(Shift.name) private readonly shifts: Model<Shift>,
    @InjectModel(Holiday.name) private readonly holidays: Model<Holiday>,
    @InjectModel(User.name) private readonly users: Model<User>,
    @InjectModel(Enterprise.name) private readonly enterprises: Model<Enterprise>,
    private readonly audit: AuditService,
  ) {}

  async timezone(eid: string | Types.ObjectId): Promise<string> {
    const e = await this.enterprises.findById(oid(eid)).select('settings.timezone').lean();
    return e?.settings?.timezone || 'Asia/Kolkata';
  }

  async defaultShift(eid: string | Types.ObjectId) {
    const s = (await this.shifts.findOne({ enterpriseId: oid(eid), isDefault: true }).lean()) ?? (await this.shifts.findOne({ enterpriseId: oid(eid) }).lean());
    if (s) return s;
    return (await this.shifts.create({ ...DEFAULT_SHIFT, enterpriseId: oid(eid), isDefault: true })).toObject();
  }

  /** Map of shiftId -> shift for fast per-user lookup. */
  async shiftMap(eid: string) {
    const list = await this.shifts.find({ enterpriseId: oid(eid) }).lean();
    const def = list.find((s) => s.isDefault) ?? list[0] ?? (await this.defaultShift(eid));
    return { byId: new Map(list.map((s: any) => [String(s._id), s])), def };
  }

  async shiftFor(eid: string, user: { shiftId?: Types.ObjectId | null }) {
    const { byId, def } = await this.shiftMap(eid);
    return (user.shiftId && byId.get(String(user.shiftId))) || def;
  }

  async holidayMapFor(eid: string, from: string, to: string, departmentId?: Types.ObjectId | null): Promise<Map<string, string>> {
    const docs = await this.holidays.find({ enterpriseId: oid(eid), date: { $gte: from, $lte: to } }).lean();
    const map = new Map<string, string>();
    for (const h of docs) {
      const scoped = h.departmentIds?.length;
      if (scoped && !(departmentId && h.departmentIds.some((d) => eq(d, departmentId)))) continue;
      map.set(h.date, map.has(h.date) ? `${map.get(h.date)} / ${h.name}` : h.name);
    }
    return map;
  }

  // ---------------------------------------------------------------- shifts CRUD

  listShifts(eid: string) {
    return this.shifts.find({ enterpriseId: oid(eid) }).sort({ isDefault: -1, name: 1 });
  }

  private validate(dto: any) {
    if (dto.startTime >= dto.endTime) throw new BadRequestException('Shift must end after it starts (overnight shifts are not supported yet)');
    const slabs = dto.slabs as Array<{ upToMinutes: number | null }> | undefined;
    if (slabs?.length) {
      if (!slabs.some((s) => s.upToMinutes === null)) throw new BadRequestException('The last deduction slab must have no upper bound');
      const bounds = slabs.filter((s) => s.upToMinutes !== null).map((s) => s.upToMinutes as number);
      if (new Set(bounds).size !== bounds.length) throw new BadRequestException('Slab boundaries must be unique');
    }
  }

  async createShift(eid: string, dto: any, actor: AuthUser) {
    this.validate(dto);
    if (dto.isDefault) await this.shifts.updateMany({ enterpriseId: oid(eid) }, { isDefault: false });
    const first = !(await this.shifts.exists({ enterpriseId: oid(eid) }));
    const s = await this.shifts.create({ ...dto, enterpriseId: oid(eid), isDefault: dto.isDefault || first });
    this.audit.record(actor, 'shift.created', 'shift', s._id, { name: s.name });
    return s;
  }

  async updateShift(eid: string, id: string, dto: any, actor: AuthUser) {
    this.validate(dto);
    if (dto.isDefault) await this.shifts.updateMany({ enterpriseId: oid(eid), _id: { $ne: oid(id) } }, { isDefault: false });
    const s = await this.shifts.findOneAndUpdate({ _id: oid(id), enterpriseId: oid(eid) }, dto, { new: true });
    if (!s) throw new NotFoundException('Shift not found');
    this.audit.record(actor, 'shift.updated', 'shift', s._id);
    return s;
  }

  async deleteShift(eid: string, id: string, actor: AuthUser) {
    const s = await this.shifts.findOne({ _id: oid(id), enterpriseId: oid(eid) });
    if (!s) throw new NotFoundException('Shift not found');
    if (s.isDefault) throw new BadRequestException('Make another shift the default first');
    if (await this.users.exists({ enterpriseId: oid(eid), shiftId: s._id })) throw new BadRequestException('Some people are still on this shift');
    await s.deleteOne();
    this.audit.record(actor, 'shift.deleted', 'shift', id);
    return { ok: true };
  }

  // ---------------------------------------------------------------- holidays CRUD

  async listHolidays(eid: string, year: number, departmentId?: string) {
    const docs = await this.holidays.find({ enterpriseId: oid(eid), date: { $gte: `${year}-01-01`, $lte: `${year}-12-31` } }).sort({ date: 1 });
    return departmentId ? docs.filter((h) => !h.departmentIds.length || h.departmentIds.some((d) => eq(d, departmentId))) : docs;
  }

  async upsertHolidays(eid: string, items: Array<{ date: string; name: string; kind?: any; departmentIds?: string[] }>, actor: AuthUser) {
    const created: Holiday[] = [];
    for (const i of items) {
      try {
        created.push(await this.holidays.create({ enterpriseId: oid(eid), date: i.date, name: i.name, kind: i.kind ?? 'public', departmentIds: (i.departmentIds ?? []).map(oid) }));
      } catch (e: any) {
        if (e.code !== 11000) throw e;
        if (items.length === 1) throw new ConflictException('A holiday with this name already exists on that date');
      }
    }
    this.audit.record(actor, 'holiday.created', 'holiday', undefined, { count: created.length });
    return created;
  }

  async updateHoliday(eid: string, id: string, dto: { date: string; name: string; kind?: any; departmentIds?: string[] }, actor: AuthUser) {
    const h = await this.holidays.findOneAndUpdate({ _id: oid(id), enterpriseId: oid(eid) }, { ...dto, departmentIds: (dto.departmentIds ?? []).map(oid) }, { new: true });
    if (!h) throw new NotFoundException('Holiday not found');
    this.audit.record(actor, 'holiday.updated', 'holiday', h._id);
    return h;
  }

  async deleteHoliday(eid: string, id: string, actor: AuthUser) {
    await this.holidays.deleteOne({ _id: oid(id), enterpriseId: oid(eid) });
    this.audit.record(actor, 'holiday.deleted', 'holiday', id);
    return { ok: true };
  }
}
