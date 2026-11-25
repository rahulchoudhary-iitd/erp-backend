import { BadRequestException, ForbiddenException, Injectable, Logger, NotFoundException, OnApplicationBootstrap, OnApplicationShutdown } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { AuthUser } from '../common/decorators';
import { onLambda } from '../common/background';
import { oid, oidOrNull } from '../common/db/objectid';
import { CounterService } from '../common/counter.service';
import { MailService } from '../common/mail.service';
import { toZoned, zonedToInstant } from '../common/utils/dates';
import { AuditService } from '../audit/audit.service';
import { NotificationsService } from '../notifications/notifications.service';
import { UsersService } from '../org/users.service';
import { Enterprise } from '../platform/enterprise.schema';
import { ContentPost, ContentSettings } from './content.schemas';

const MONTHS = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];

export const DEFAULT_PIPELINE = [
  { key: 'idea', label: 'Idea', approvalRequired: false, requires: [], slaDaysBeforePublish: 0 },
  { key: 'content', label: 'Content', approvalRequired: false, requires: [], slaDaysBeforePublish: 0 },
  { key: 'copy_ready', label: 'Copy ready', approvalRequired: false, requires: [], slaDaysBeforePublish: 0 },
  { key: 'copy_approved', label: 'Copy approved', approvalRequired: true, requires: [], slaDaysBeforePublish: 3 },
  { key: 'published', label: 'Published', approvalRequired: false, requires: ['copy_approved'], slaDaysBeforePublish: 0 },
];

@Injectable()
export class ContentService implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly log = new Logger('Content');
  private timer?: NodeJS.Timeout;

  constructor(
    @InjectModel(ContentPost.name) private readonly posts: Model<ContentPost>,
    @InjectModel(ContentSettings.name) private readonly settingsModel: Model<ContentSettings>,
    @InjectModel(Enterprise.name) private readonly enterprises: Model<Enterprise>,
    private readonly counters: CounterService,
    private readonly notifications: NotificationsService,
    private readonly users: UsersService,
    private readonly mail: MailService,
    private readonly audit: AuditService,
  ) {}

  // ---------------------------------------------------------------- settings

  async settings(eid: string) {
    return (await this.settingsModel.findOne({ enterpriseId: oid(eid) })) ?? (await this.settingsModel.create({ enterpriseId: oid(eid), pipeline: DEFAULT_PIPELINE }));
  }

  async updateSettings(eid: string, actor: AuthUser, dto: Partial<ContentSettings>) {
    if (dto.pipeline) {
      const keys = dto.pipeline.map((s) => s.key);
      if (new Set(keys).size !== keys.length) throw new BadRequestException('Stage keys must be unique');
      if (dto.pipeline.some((s) => s.requires.some((r) => !keys.includes(r) || r === s.key))) throw new BadRequestException('A stage can only require other stages of the pipeline');
      const missing = dto.pipeline.length ? [] : ['at least one stage'];
      if (missing.length) throw new BadRequestException('Define at least one stage');
    }
    const s = await this.settingsModel.findOneAndUpdate({ enterpriseId: oid(eid) }, dto, { upsert: true, new: true });
    this.audit.record(actor, 'content.settings_updated', 'content', undefined);
    return s;
  }

  // ---------------------------------------------------------------- posts

  private async codeFor(eid: string, year: number, month: number) {
    const n = await this.counters.next(oid(eid), `CONTENT-${year}-${month}`);
    return `${MONTHS[month - 1]}${String(year).slice(-2)}-${String(n).padStart(3, '0')}`;
  }

  async calendar(eid: string, year: number, month: number) {
    const [settings, items] = await Promise.all([this.settings(eid), this.posts.find({ enterpriseId: oid(eid), year, month }).sort({ scheduledAt: 1 }).lean()]);
    const people = await this.users.refs(items.map((i) => i.assigneeId));
    return { settings, posts: items.map((p: any) => this.decorate(p, settings, people)) };
  }

  private decorate(p: any, settings: ContentSettings, people?: Map<string, { id: string; name: string }>) {
    const first = settings.pipeline.find((s) => s.slaDaysBeforePublish > 0);
    const overdue = settings.pipeline
      .filter((s) => s.slaDaysBeforePublish > 0 && !p.stages?.[s.key]?.done)
      .some((s) => new Date(p.scheduledAt).getTime() - Date.now() <= s.slaDaysBeforePublish * 86400000);
    const done = settings.pipeline.filter((s) => p.stages?.[s.key]?.done).length;
    const last = settings.pipeline[settings.pipeline.length - 1];
    return { ...p, id: String(p._id), _id: undefined, assignee: p.assigneeId ? people?.get(String(p.assigneeId)) ?? null : null, isOverdue: !!first && overdue, progress: settings.pipeline.length ? Math.round((done / settings.pipeline.length) * 100) : 0, isComplete: !!last && !!p.stages?.[last.key]?.done };
  }

  private async build(eid: string, actor: AuthUser, input: any) {
    const tz = (await this.enterprises.findById(oid(eid)).select('settings.timezone').lean())?.settings?.timezone || 'Asia/Kolkata';
    const at = input.scheduledAt.length <= 16 ? zonedToInstant(input.scheduledAt.replace('T', ' '), tz) : new Date(input.scheduledAt);
    if (isNaN(at.getTime())) throw new BadRequestException('Invalid schedule date');
    const z = toZoned(at, tz);
    const [y, m] = z.date.split('-').map(Number);
    return { enterpriseId: oid(eid), code: await this.codeFor(eid, y, m), year: y, month: m, scheduledAt: at, date: z.date, topic: input.topic.trim(), postType: input.postType, channels: input.channels ?? [], copy: input.copy ?? '', assigneeId: oidOrNull(input.assigneeId), stages: {}, createdBy: oid(actor.sub), updatedBy: oid(actor.sub) };
  }

  async add(eid: string, actor: AuthUser, input: any) {
    const p = await this.posts.create(await this.build(eid, actor, input));
    this.audit.record(actor, 'content.post_created', 'content_post', p._id, { code: p.code });
    return p;
  }

  /** All-or-nothing: every row is checked first; if any row is bad, nothing is created. */
  async bulkAdd(eid: string, actor: AuthUser, rows: any[]) {
    const [settings, tz] = await Promise.all([
      this.settings(eid),
      this.enterprises.findById(oid(eid)).select('settings.timezone').lean().then((e) => e?.settings?.timezone || 'Asia/Kolkata'),
    ]);
    const errors: Array<{ row: number; error: string }> = [];
    rows.forEach((r, i) => {
      const bad = (error: string) => errors.push({ row: i + 1, error });
      if (!r.topic?.trim()) bad('Topic is missing');
      const at = r.scheduledAt.length <= 16 ? zonedToInstant(r.scheduledAt.replace('T', ' '), tz) : new Date(r.scheduledAt);
      if (isNaN(at.getTime())) bad('Invalid schedule date');
      if (r.postType && !settings.postTypes.some((t: string) => t.toLowerCase() === r.postType.toLowerCase())) bad(`Type "${r.postType}" is not one of: ${settings.postTypes.join(', ')}`);
      const unknown = (r.channels ?? []).filter((c: string) => !settings.channels.some((k: string) => k.toLowerCase() === c.toLowerCase()));
      if (unknown.length) bad(`Unknown channel ${unknown.map((u: string) => `"${u}"`).join(', ')}`);
    });
    if (errors.length) return { created: 0, rejected: errors.length, errors };
    const created = [];
    for (const r of rows) created.push(await this.posts.create(await this.build(eid, actor, r)));
    return { created: created.length, rejected: 0, errors };
  }

  async update(eid: string, actor: AuthUser, id: string, patch: any) {
    const p = await this.posts.findOne({ _id: oid(id), enterpriseId: oid(eid) });
    if (!p) throw new NotFoundException('Post not found');
    const settings = await this.settings(eid);
    const canApprove = actor.permissions.has('content.approve');

    if (patch.stages) {
      const stages: Record<string, any> = { ...(p.stages ?? {}) };
      for (const [key, wantDone] of Object.entries(patch.stages as Record<string, boolean>)) {
        const def = settings.pipeline.find((s) => s.key === key);
        if (!def) throw new BadRequestException(`Unknown stage "${key}"`);
        const isDone = !!stages[key]?.done;
        if (wantDone === isDone) continue;
        if (def.approvalRequired && !canApprove) throw new ForbiddenException(`Only an approver can ${wantDone ? 'complete' : 'reopen'} "${def.label}"`);
        if (wantDone) {
          const unmet = def.requires.filter((r) => !stages[r]?.done);
          if (unmet.length) throw new BadRequestException(`"${def.label}" needs ${unmet.map((u) => settings.pipeline.find((s) => s.key === u)?.label ?? u).join(', ')} first`);
          stages[key] = { done: true, by: oid(actor.sub), byName: actor.name, at: new Date() };
        } else {
          // reopening cascades to the stages that depend on it
          const closing = new Set<string>([key]);
          let grew = true;
          while (grew) {
            grew = false;
            for (const s of settings.pipeline) if (!closing.has(s.key) && s.requires.some((r) => closing.has(r)) && stages[s.key]?.done) {
              const d = settings.pipeline.find((x) => x.key === s.key)!;
              if (d.approvalRequired && !canApprove) throw new ForbiddenException(`Reopening would also reopen "${d.label}", which needs an approver`);
              closing.add(s.key);
              grew = true;
            }
          }
          for (const k of closing) stages[k] = { done: false };
          p.slaAlertSent = new Map([...p.slaAlertSent].filter(([k]) => !closing.has(k)));
        }
      }
      p.stages = stages;
      p.markModified('stages');
    }
    const tz = (await this.enterprises.findById(oid(eid)).select('settings.timezone').lean())?.settings?.timezone || 'Asia/Kolkata';
    if (patch.scheduledAt) {
      const at = patch.scheduledAt.length <= 16 ? zonedToInstant(patch.scheduledAt.replace('T', ' '), tz) : new Date(patch.scheduledAt);
      const z = toZoned(at, tz);
      p.scheduledAt = at;
      p.date = z.date;
      p.slaAlertSent = new Map();
      const [y, m] = z.date.split('-').map(Number);
      p.year = y;
      p.month = m;
    }
    for (const k of ['topic', 'postType', 'channels', 'copy'] as const) if (patch[k] !== undefined) (p as any)[k] = patch[k];
    if (patch.assigneeId !== undefined) p.assigneeId = oidOrNull(patch.assigneeId);
    if (patch.assets) p.assets = patch.assets;
    p.updatedBy = oid(actor.sub);
    await p.save();
    return this.decorate(p.toObject(), settings);
  }

  async remove(eid: string, actor: AuthUser, id: string) {
    const p = await this.posts.findOneAndDelete({ _id: oid(id), enterpriseId: oid(eid) });
    if (p) this.audit.record(actor, 'content.post_deleted', 'content_post', id, { code: p.code });
    return { ok: true };
  }

  // ---------------------------------------------------------------- background alerts

  onApplicationBootstrap() {
    // on Lambda an EventBridge schedule calls runChecks() instead (see lambda.ts)
    if (process.env.NODE_ENV === 'test' || onLambda) return;
    const run = () => this.runChecks().catch((e) => this.log.warn(`scheduled checks failed: ${e.message}`));
    setTimeout(run, 30_000).unref();
    this.timer = setInterval(run, 60 * 60 * 1000);
    this.timer.unref();
  }

  onApplicationShutdown() {
    if (this.timer) clearInterval(this.timer);
  }

  /** Idempotent and safe with several API instances: every alert is claimed with an atomic update first. */
  async runChecks() {
    const ents = await this.enterprises.find({ status: 'active', enabledModules: 'content' }).select('_id name settings.timezone').lean();
    for (const e of ents) {
      await this.slaCheck(e._id);
      await this.calendarReminder(e._id, e.settings?.timezone || 'Asia/Kolkata');
    }
  }

  async slaCheck(eid: Types.ObjectId) {
    const settings = await this.settings(String(eid));
    for (const stage of settings.pipeline.filter((s) => s.slaDaysBeforePublish > 0)) {
      const horizon = new Date(Date.now() + stage.slaDaysBeforePublish * 86400000);
      const candidates = await this.posts.find({ enterpriseId: eid, scheduledAt: { $lte: horizon, $gte: new Date(Date.now() - 86400000) }, [`stages.${stage.key}.done`]: { $ne: true }, [`slaAlertSent.${stage.key}`]: { $exists: false } }).lean();
      for (const c of candidates) {
        const claimed = await this.posts.findOneAndUpdate({ _id: c._id, [`slaAlertSent.${stage.key}`]: { $exists: false } }, { $set: { [`slaAlertSent.${stage.key}`]: new Date() } });
        if (!claimed) continue;
        await this.notifications.notifyPermission(eid, 'content.approve', { type: 'content.sla', title: `${stage.label} overdue: ${c.code}`, body: `"${c.topic}" is scheduled for ${c.date} and still needs ${stage.label}.`, link: `/content?y=${c.year}&m=${c.month}&p=${c._id}`, email: true });
      }
    }
  }

  async calendarReminder(eid: Types.ObjectId, tz: string) {
    const settings = await this.settings(String(eid));
    if (!settings.calendarReminderDays) return;
    const now = toZoned(new Date(), tz);
    const [y, m, d] = now.date.split('-').map(Number);
    const dim = new Date(Date.UTC(y, m, 0)).getUTCDate();
    if (dim - d + 1 > settings.calendarReminderDays) return;
    const ny = m === 12 ? y + 1 : y;
    const nm = m === 12 ? 1 : m + 1;
    if (await this.posts.exists({ enterpriseId: eid, year: ny, month: nm })) return;
    // one reminder per month that is missing, not one per day of the window (older keys carried the day: "2026-11:2026-10-28")
    const key = `${ny}-${nm}`;
    const claimed = await this.settingsModel.findOneAndUpdate({ enterpriseId: eid, lastReminderKey: { $not: new RegExp(`^${key}(:|$)`) } }, { lastReminderKey: key });
    if (!claimed) return;
    await this.notifications.notifyPermission(eid, 'content.configure', { type: 'content.calendar_missing', title: `Content calendar for ${MONTHS[nm - 1]} ${ny} is not planned yet`, body: 'The month starts soon and no posts are scheduled.', link: `/content?y=${ny}&m=${nm}`, email: true });
  }
}
