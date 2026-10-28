import { BadRequestException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { ClientSession, Model, Types } from 'mongoose';
import { AuditService } from '../audit/audit.service';
import { CounterService } from '../common/counter.service';
import { AuthUser } from '../common/decorators';
import { eq, oid, oidOrNull, oids } from '../common/db/objectid';
import { r4 } from '../common/utils/num';
import { escapeRegex } from '../common/utils/pagination';
import { NotificationsService } from '../notifications/notifications.service';
import { User } from '../org/org.schemas';
import { UsersService } from '../org/users.service';
import { Comment, Deliverable, Project, StatusCategory } from '../projects/projects.schemas';
import { ProjectsService } from '../projects/projects.service';
import { PRIORITIES, Task, TaskSettings, TaskWorklog } from './tasks.schemas';

export const DEFAULT_TASK_STATUSES = [
  { key: 'todo', name: 'To do', color: '#94a3b8', category: 'todo' },
  { key: 'in_progress', name: 'In progress', color: '#3b82f6', category: 'active' },
  { key: 'in_review', name: 'In review', color: '#a855f7', category: 'active' },
  { key: 'blocked', name: 'Blocked', color: '#ef4444', category: 'blocked' },
  { key: 'done', name: 'Done', color: '#10b981', category: 'done' },
  { key: 'wont_do', name: "Won't do", color: '#64748b', category: 'cancelled' },
];
export const DEFAULT_TASK_TYPES = ['Task', 'Bug', 'Story', 'Improvement'];

const OPEN: StatusCategory[] = ['todo', 'active', 'blocked'];
const CLOSED: StatusCategory[] = ['done', 'cancelled'];
const today = () => new Date().toISOString().slice(0, 10);
const mins = (m?: number | null) => (m == null ? 'none' : m >= 60 ? `${Math.floor(m / 60)}h${m % 60 ? ` ${m % 60}m` : ''}` : `${m}m`);

type TaskDoc = Task & { _id: Types.ObjectId; save: any; deleteOne: any; toObject: () => any; createdAt?: Date; updatedAt?: Date };

@Injectable()
export class TasksService {
  constructor(
    @InjectModel(Task.name) private readonly tasks: Model<Task>,
    @InjectModel(TaskSettings.name) private readonly settingsModel: Model<TaskSettings>,
    @InjectModel(TaskWorklog.name) private readonly worklogs: Model<TaskWorklog>,
    @InjectModel(Comment.name) private readonly comments: Model<Comment>,
    @InjectModel(Project.name) private readonly projects: Model<Project>,
    @InjectModel(Deliverable.name) private readonly deliverables: Model<Deliverable>,
    @InjectModel(User.name) private readonly userModel: Model<User>,
    private readonly projectsSvc: ProjectsService,
    private readonly users: UsersService,
    private readonly counters: CounterService,
    private readonly notifications: NotificationsService,
    private readonly audit: AuditService,
  ) {}

  // ---------------------------------------------------------------- settings

  async settings(eid: string) {
    return (await this.settingsModel.findOne({ enterpriseId: oid(eid) })) ?? (await this.settingsModel.create({ enterpriseId: oid(eid), statuses: DEFAULT_TASK_STATUSES, types: DEFAULT_TASK_TYPES }));
  }

  async updateSettings(eid: string, actor: AuthUser, dto: { statuses?: any[]; types?: string[]; keyPrefix?: string }) {
    const s = await this.settings(eid);
    if (dto.statuses) {
      const keys = dto.statuses.map((x) => x.key);
      if (new Set(keys).size !== keys.length) throw new BadRequestException('Status keys must be unique');
      if (!dto.statuses.some((x) => x.category === 'todo')) throw new BadRequestException('Add a starting ("to do") status');
      if (!dto.statuses.some((x) => x.category === 'done')) throw new BadRequestException('Add a finishing ("done") status');
      const removed = s.statuses.map((x) => x.key).filter((k) => !keys.includes(k));
      if (removed.length && (await this.tasks.exists({ enterpriseId: oid(eid), status: { $in: removed } }))) throw new BadRequestException(`Tasks still use ${removed.join(', ')} - move them to another status first`);
      s.statuses = dto.statuses as any;
      // a status that moved to another category takes its tasks along
      for (const x of dto.statuses) await this.tasks.updateMany({ enterpriseId: oid(eid), status: x.key, statusCategory: { $ne: x.category } }, { statusCategory: x.category });
    }
    if (dto.types) {
      const types = [...new Set(dto.types.map((t) => t.trim()).filter(Boolean))];
      if (!types.length) throw new BadRequestException('Keep at least one task type');
      s.types = types;
    }
    if (dto.keyPrefix) s.keyPrefix = dto.keyPrefix;
    await s.save();
    this.audit.record(actor, 'tasks.settings_updated', 'tasks', undefined);
    return s;
  }

  // ---------------------------------------------------------------- who sees / changes what

  /**
   * Mongo filter for the tasks a person may see, or null for everything. Besides `tasks.view_all`: tasks they are assigned,
   * reported or watch, tasks of projects they own or are a member of, and tasks assigned to anyone below them in the reporting line.
   */
  private async scope(eid: string, actor: AuthUser): Promise<Record<string, any> | null> {
    if (actor.permissions.has('tasks.view_all')) return null;
    const me = oid(actor.sub);
    const [projectIds, reports] = await Promise.all([
      this.projects.find({ enterpriseId: oid(eid), $or: [{ ownerId: me }, { memberIds: me }] }).distinct('_id'),
      this.users.reportIds(eid, actor.sub),
    ]);
    return { $or: [{ assigneeId: me }, { reporterId: me }, { watcherIds: me }, { projectId: { $in: projectIds } }, { assigneeId: { $in: oids(reports) } }] };
  }

  private async load(eid: string, actor: AuthUser, id: string): Promise<TaskDoc> {
    const scope = await this.scope(eid, actor);
    const t = await this.tasks.findOne({ _id: oid(id), enterpriseId: oid(eid), ...(scope ?? {}) });
    if (!t) {
      if (scope && (await this.tasks.exists({ _id: oid(id), enterpriseId: oid(eid) }))) throw new ForbiddenException('You do not have access to this task');
      throw new NotFoundException('Task not found');
    }
    return t as any;
  }

  /** Managers edit any task they can see; otherwise the reporter and the assignee. */
  private canEdit(actor: AuthUser, t: Task) {
    return actor.permissions.has('tasks.manage') || eq(t.reporterId, actor.sub) || eq(t.assigneeId, actor.sub);
  }

  private canDelete(actor: AuthUser, t: Task) {
    return actor.permissions.has('tasks.manage') || (actor.permissions.has('tasks.create') && eq(t.reporterId, actor.sub));
  }

  private assertEdit(actor: AuthUser, t: Task) {
    if (!this.canEdit(actor, t)) throw new ForbiddenException('Only the reporter, the assignee or a task manager can change this task');
  }

  // ---------------------------------------------------------------- shaping

  private async decorate(eid: string, rows: any[], settings: TaskSettings) {
    const [people, projects, deliverables, subs] = await Promise.all([
      this.users.refs(rows.flatMap((t) => [t.assigneeId, t.reporterId])),
      this.projects.find({ _id: { $in: rows.map((t) => t.projectId).filter(Boolean) } }).select('name code').lean(),
      this.deliverables.find({ _id: { $in: rows.map((t) => t.deliverableId).filter(Boolean) } }).select('name').lean(),
      this.tasks.aggregate([{ $match: { enterpriseId: oid(eid), parentId: { $in: rows.map((t) => t._id) } } }, { $group: { _id: '$parentId', total: { $sum: 1 }, done: { $sum: { $cond: [{ $in: ['$statusCategory', CLOSED] }, 1, 0] } } } }]),
    ]);
    const pm = new Map(projects.map((p: any) => [String(p._id), p]));
    const dm = new Map(deliverables.map((d: any) => [String(d._id), d]));
    const sm = new Map(subs.map((s: any) => [String(s._id), { total: s.total, done: s.done }]));
    const st = new Map(settings.statuses.map((s) => [s.key, s]));
    return rows.map((t) => {
      const p = t.projectId && pm.get(String(t.projectId));
      const d = t.deliverableId && dm.get(String(t.deliverableId));
      const open = !CLOSED.includes(t.statusCategory);
      return {
        ...t,
        id: String(t._id),
        _id: undefined,
        assignee: t.assigneeId ? people.get(String(t.assigneeId)) ?? null : null,
        reporter: people.get(String(t.reporterId)) ?? null,
        project: p ? { id: String(p._id), name: p.name, code: p.code } : null,
        deliverable: d ? { id: String(d._id), name: d.name } : null,
        statusName: st.get(t.status)?.name ?? t.status,
        statusColor: st.get(t.status)?.color,
        isOverdue: open && !!t.dueDate && t.dueDate < today(),
        remainingMinutes: t.estimateMinutes == null ? null : Math.max(0, t.estimateMinutes - (t.loggedMinutes ?? 0)),
        overEstimate: t.estimateMinutes != null && (t.loggedMinutes ?? 0) > t.estimateMinutes,
        subtasks: sm.get(String(t._id)) ?? { total: 0, done: 0 },
      };
    });
  }

  private async history(eid: string, taskId: Types.ObjectId, actor: AuthUser, lines: string[]) {
    if (!lines.length) return;
    await this.comments.insertMany(lines.map((body) => ({ enterpriseId: oid(eid), entityType: 'task', entityId: taskId, authorId: oid(actor.sub), authorName: actor.name, body, system: true })));
  }

  private notify(eid: string, t: Task & { _id: Types.ObjectId }, actor: AuthUser, n: { type: string; title: string; body?: string }, extra: Array<Types.ObjectId | null | undefined> = []) {
    const to = [t.assigneeId, t.reporterId, ...(t.watcherIds ?? []), ...extra].filter((x) => x && !eq(x, actor.sub));
    return this.notifications.notify(eid, to, { ...n, link: `/tasks?task=${t._id}` });
  }

  // ---------------------------------------------------------------- links

  private async assertPerson(eid: string, id: Types.ObjectId | null) {
    if (id && !(await this.userModel.exists({ _id: id, enterpriseId: oid(eid) }))) throw new BadRequestException('Unknown person');
  }

  /** A deliverable implies its project; a parent must be a top-level task (subtasks are one level deep). */
  private async links(eid: string, selfId: Types.ObjectId | null, projectId: Types.ObjectId | null, deliverableId: Types.ObjectId | null, parentId: Types.ObjectId | null) {
    if (deliverableId) {
      const d = await this.deliverables.findOne({ _id: deliverableId, enterpriseId: oid(eid) }).select('projectId').lean();
      if (!d) throw new BadRequestException('Unknown deliverable');
      if (projectId && !eq(projectId, d.projectId)) throw new BadRequestException('That deliverable belongs to another project');
      projectId = d.projectId;
    }
    if (projectId && !(await this.projects.exists({ _id: projectId, enterpriseId: oid(eid) }))) throw new BadRequestException('Unknown project');
    if (parentId) {
      if (selfId && eq(parentId, selfId)) throw new BadRequestException('A task cannot be its own parent');
      const p = await this.tasks.findOne({ _id: parentId, enterpriseId: oid(eid) }).select('parentId').lean();
      if (!p) throw new BadRequestException('Unknown parent task');
      if (p.parentId) throw new BadRequestException('A subtask cannot have subtasks of its own');
      if (selfId && (await this.tasks.exists({ parentId: selfId }))) throw new BadRequestException('This task has subtasks, so it cannot become a subtask');
    }
    return { projectId, deliverableId };
  }

  // ---------------------------------------------------------------- tasks

  async list(eid: string, actor: AuthUser, q: { q?: string; view?: string; statusCategory?: string; status?: string; assigneeId?: string; projectId?: string; priority?: string; type?: string; label?: string; overdue?: string; subtasks?: string; sort?: string; page?: number; limit?: number }) {
    const me = oid(actor.sub);
    const scope = await this.scope(eid, actor);
    const and: any[] = scope ? [scope] : [];
    const f: any = { enterpriseId: oid(eid) };
    if (q.view === 'mine') f.assigneeId = me;
    if (q.view === 'reported') f.reporterId = me;
    if (q.view === 'watching') f.watcherIds = me;
    if (q.assigneeId) f.assigneeId = q.assigneeId === 'none' ? null : q.assigneeId === 'me' ? me : oid(q.assigneeId);
    if (q.projectId) f.projectId = oid(q.projectId);
    if (q.priority) f.priority = q.priority;
    if (q.type) f.type = q.type;
    if (q.label) f.labels = q.label;
    if (q.status) f.status = q.status;
    if (q.statusCategory) f.statusCategory = q.statusCategory === 'open' ? { $in: OPEN } : q.statusCategory;
    if (q.overdue) Object.assign(f, { dueDate: { $lt: today() }, statusCategory: { $in: OPEN } });
    if (q.subtasks !== 'true') f.parentId = null;
    if (q.q) and.push({ $or: [{ title: new RegExp(escapeRegex(q.q), 'i') }, { key: new RegExp(`^${escapeRegex(q.q)}$`, 'i') }] });
    if (and.length) f.$and = and;
    const sort: Record<string, 1 | -1> = q.sort === 'created' ? { number: -1 } : q.sort === 'due' ? { dueDate: 1, number: -1 } : q.sort === 'priority' ? { priorityRank: -1, number: -1 } : { updatedAt: -1 };
    const page = q.page ?? 1;
    const limit = q.limit ?? 50;
    const [rows, total, settings] = await Promise.all([this.tasks.find(f).sort(sort).skip((page - 1) * limit).limit(limit).lean(), this.tasks.countDocuments(f), this.settings(eid)]);
    return { items: await this.decorate(eid, rows, settings), total, page, limit };
  }

  async get(eid: string, actor: AuthUser, id: string) {
    const t = await this.load(eid, actor, id);
    const settings = await this.settings(eid);
    const scope = await this.scope(eid, actor);
    const [subs, parent, watchers] = await Promise.all([
      this.tasks.find({ enterpriseId: oid(eid), parentId: t._id, ...(scope ?? {}) }).sort({ number: 1 }).lean(),
      t.parentId ? this.tasks.findById(t.parentId).select('key title').lean() : null,
      this.users.refs(t.watcherIds ?? []),
    ]);
    const [one] = await this.decorate(eid, [t.toObject()], settings);
    return {
      ...one,
      parent: parent ? { id: String(parent._id), key: parent.key, title: parent.title } : null,
      watchers: (t.watcherIds ?? []).map((w) => watchers.get(String(w))).filter(Boolean),
      children: await this.decorate(eid, subs, settings),
      can: { edit: this.canEdit(actor, t), delete: this.canDelete(actor, t) },
    };
  }

  async create(eid: string, actor: AuthUser, dto: any) {
    const s = await this.settings(eid);
    const status = (dto.status && s.statuses.find((x) => x.key === dto.status)) || s.statuses.find((x) => x.category === 'todo')!;
    const type = dto.type ?? s.types[0] ?? 'Task';
    if (!s.types.includes(type)) throw new BadRequestException(`Unknown task type "${type}"`);
    const assigneeId = oidOrNull(dto.assigneeId);
    await this.assertPerson(eid, assigneeId);
    const parentId = oidOrNull(dto.parentId);
    const { projectId, deliverableId } = await this.links(eid, null, oidOrNull(dto.projectId), oidOrNull(dto.deliverableId), parentId);
    const n = await this.counters.next(oid(eid), 'TASK');
    const priority = dto.priority ?? 'medium';
    const t = await this.tasks.create({
      enterpriseId: oid(eid),
      number: n,
      key: `${s.keyPrefix}-${n}`,
      title: dto.title.trim(),
      description: dto.description ?? '',
      type,
      priority,
      priorityRank: PRIORITIES.indexOf(priority),
      status: status.key,
      statusCategory: status.category,
      assigneeId,
      reporterId: oid(actor.sub),
      watcherIds: [...new Set(oids(dto.watcherIds ?? []).map(String))].map(oid),
      projectId,
      deliverableId,
      parentId,
      labels: [...new Set((dto.labels ?? []).map((l: string) => l.trim()).filter(Boolean))],
      startDate: dto.startDate,
      dueDate: dto.dueDate,
      estimateMinutes: dto.estimateMinutes ?? null,
      completedAt: CLOSED.includes(status.category) ? new Date() : undefined,
    });
    await this.history(eid, t._id, actor, ['Created this task']);
    if (assigneeId && !eq(assigneeId, actor.sub)) await this.notifications.notify(eid, [assigneeId], { type: 'task.assigned', title: `${t.key}: you were assigned "${t.title}"`, body: `by ${actor.name}`, link: `/tasks?task=${t._id}` });
    this.audit.record(actor, 'task.created', 'task', t._id, { key: t.key });
    return t;
  }

  async update(eid: string, actor: AuthUser, id: string, dto: any) {
    const t = await this.load(eid, actor, id);
    this.assertEdit(actor, t);
    const s = await this.settings(eid);
    const log: string[] = [];
    const names = await this.users.refs([t.assigneeId, dto.assigneeId]);
    const who = (x: any) => (x ? names.get(String(x))?.name ?? 'someone' : 'nobody');
    const prevAssignee = t.assigneeId;

    if (dto.title !== undefined && dto.title.trim() !== t.title) { log.push(`Renamed from "${t.title}"`); t.title = dto.title.trim(); }
    if (dto.description !== undefined) t.description = dto.description;
    if (dto.type !== undefined && dto.type !== t.type) {
      if (!s.types.includes(dto.type)) throw new BadRequestException(`Unknown task type "${dto.type}"`);
      log.push(`Type: ${t.type} → ${dto.type}`);
      t.type = dto.type;
    }
    if (dto.priority !== undefined && dto.priority !== t.priority) { log.push(`Priority: ${t.priority} → ${dto.priority}`); t.priority = dto.priority; t.priorityRank = PRIORITIES.indexOf(dto.priority); }
    if (dto.assigneeId !== undefined && !eq(dto.assigneeId, t.assigneeId) && (dto.assigneeId || t.assigneeId)) {
      const next = oidOrNull(dto.assigneeId);
      await this.assertPerson(eid, next);
      log.push(`Assignee: ${who(t.assigneeId)} → ${who(next)}`);
      t.assigneeId = next;
    }
    if (dto.watcherIds !== undefined) t.watcherIds = [...new Set(dto.watcherIds.map(String))].map((x) => oid(x as string));
    if (dto.labels !== undefined) t.labels = [...new Set<string>(dto.labels.map((l: string) => l.trim()).filter(Boolean))];
    for (const k of ['startDate', 'dueDate'] as const) {
      if (dto[k] === undefined || (dto[k] || undefined) === t[k]) continue;
      if (k === 'dueDate') log.push(`Due date: ${t.dueDate ?? 'none'} → ${dto.dueDate || 'none'}`);
      t[k] = dto[k] || undefined;
    }
    if (dto.estimateMinutes !== undefined && (dto.estimateMinutes ?? null) !== (t.estimateMinutes ?? null)) { log.push(`Estimate: ${mins(t.estimateMinutes)} → ${mins(dto.estimateMinutes)}`); t.estimateMinutes = dto.estimateMinutes ?? null; }
    if (dto.attachments !== undefined) t.attachments = dto.attachments;
    if (dto.projectId !== undefined || dto.deliverableId !== undefined || dto.parentId !== undefined) {
      const projectId = dto.projectId !== undefined ? oidOrNull(dto.projectId) : t.projectId ?? null;
      // changing the project drops a deliverable of the old one unless a new deliverable comes with it
      const deliverableId = dto.deliverableId !== undefined ? oidOrNull(dto.deliverableId) : dto.projectId !== undefined && !eq(dto.projectId, t.projectId) ? null : t.deliverableId ?? null;
      const parentId = dto.parentId !== undefined ? oidOrNull(dto.parentId) : t.parentId ?? null;
      const l = await this.links(eid, t._id, projectId, deliverableId, parentId);
      if (!eq(l.projectId, t.projectId) && (l.projectId || t.projectId)) log.push(l.projectId ? 'Linked to a project' : 'Unlinked from its project');
      if (!eq(parentId, t.parentId) && (parentId || t.parentId)) log.push(parentId ? 'Made a subtask' : 'No longer a subtask');
      Object.assign(t, { projectId: l.projectId, deliverableId: l.deliverableId, parentId });
    }
    await t.save();
    await this.history(eid, t._id, actor, log);
    if (t.assigneeId && !eq(t.assigneeId, prevAssignee) && !eq(t.assigneeId, actor.sub)) await this.notifications.notify(eid, [t.assigneeId], { type: 'task.assigned', title: `${t.key}: you were assigned "${t.title}"`, body: `by ${actor.name}`, link: `/tasks?task=${t._id}` });
    return this.get(eid, actor, id);
  }

  async setStatus(eid: string, actor: AuthUser, id: string, status: string) {
    const t = await this.load(eid, actor, id);
    this.assertEdit(actor, t);
    const s = await this.settings(eid);
    const target = s.statuses.find((x) => x.key === status);
    if (!target) throw new BadRequestException('Unknown status');
    if (target.key === t.status) return this.get(eid, actor, id);
    const from = s.statuses.find((x) => x.key === t.status)?.name ?? t.status;
    t.status = target.key;
    t.statusCategory = target.category;
    t.completedAt = CLOSED.includes(target.category) ? new Date() : undefined;
    await t.save();
    await this.history(eid, t._id, actor, [`Status: ${from} → ${target.name}`]);
    await this.notify(eid, t, actor, { type: 'task.status', title: `${t.key} "${t.title}" is now ${target.name}`, body: `by ${actor.name}` });
    return this.get(eid, actor, id);
  }

  async remove(eid: string, actor: AuthUser, id: string) {
    const t = await this.load(eid, actor, id);
    if (!this.canDelete(actor, t)) throw new ForbiddenException('Only the reporter or a task manager can delete this task');
    if (await this.tasks.exists({ parentId: t._id })) throw new BadRequestException('Delete or move its subtasks first');
    if (t.loggedMinutes > 0) throw new BadRequestException('Time has been logged on this task - set it to a cancelled status instead, so the time stays on record');
    await Promise.all([this.comments.deleteMany({ entityType: 'task', entityId: t._id }), this.worklogs.deleteMany({ taskId: t._id })]);
    await t.deleteOne();
    this.audit.record(actor, 'task.deleted', 'task', id, { key: t.key, title: t.title });
    return { ok: true };
  }

  /** Open tasks to pick from (time tracker, parent picker): assigned to me first, then the rest I can see. */
  /** Open tasks for a picker: the ones assigned to me first, then the rest (`mine` leaves the rest out). */
  async options(eid: string, actor: AuthUser, q?: string, onlyMine = false) {
    const scope = await this.scope(eid, actor);
    const f: any = { enterpriseId: oid(eid), statusCategory: { $in: OPEN }, ...(scope ?? {}) };
    if (q) f.$and = [{ $or: [{ title: new RegExp(escapeRegex(q), 'i') }, { key: new RegExp(`^${escapeRegex(q)}`, 'i') }] }];
    const [mine, rest] = await Promise.all([
      this.tasks.find({ ...f, assigneeId: oid(actor.sub) }).sort({ priorityRank: -1, updatedAt: -1 }).limit(50).select('key title projectId parentId').lean(),
      onlyMine ? Promise.resolve([] as any[]) : this.tasks.find({ ...f, assigneeId: { $ne: oid(actor.sub) } }).sort({ updatedAt: -1 }).limit(50).select('key title projectId parentId').lean(),
    ]);
    const projects = new Map((await this.projects.find({ _id: { $in: [...mine, ...rest].map((t) => t.projectId).filter(Boolean) } }).select('name').lean()).map((p: any) => [String(p._id), p.name]));
    return [...mine.map((t) => ({ t, mine: true })), ...rest.map((t) => ({ t, mine: false }))].map(({ t, mine: m }) => ({ id: String(t._id), key: t.key, title: t.title, project: t.projectId ? projects.get(String(t.projectId)) ?? null : null, isSubtask: !!t.parentId, mine: m }));
  }

  // ---------------------------------------------------------------- discussion

  async listComments(eid: string, actor: AuthUser, id: string, after?: string) {
    const t = await this.load(eid, actor, id);
    const f: any = { enterpriseId: oid(eid), entityType: 'task', entityId: t._id };
    if (after) f.createdAt = { $gt: new Date(after) };
    return this.comments.find(f).sort({ createdAt: 1 }).limit(500);
  }

  async addComment(eid: string, actor: AuthUser, id: string, body: string, attachments: any[] = []) {
    const t = await this.load(eid, actor, id);
    if (!body?.trim() && !attachments.length) throw new BadRequestException('Write something or attach a file');
    const c = await this.comments.create({ enterpriseId: oid(eid), entityType: 'task', entityId: t._id, authorId: oid(actor.sub), authorName: actor.name, body: body?.trim() ?? '', attachments, system: false });
    await this.tasks.updateOne({ _id: t._id }, { lastCommentAt: new Date() }, { timestamps: false });
    await this.notify(eid, t, actor, { type: 'task.comment', title: `${actor.name} commented on ${t.key} "${t.title}"`, body: (body ?? '').slice(0, 140) });
    return c;
  }

  // ---------------------------------------------------------------- time

  async listWorklogs(eid: string, actor: AuthUser, id: string) {
    const t = await this.load(eid, actor, id);
    return this.worklogs.find({ enterpriseId: oid(eid), taskId: t._id }).sort({ date: -1, createdAt: -1 }).limit(500);
  }

  /** Anyone who can see a task may log their own time on it; on a task of a deliverable it also counts as that deliverable's time and labour cost. */
  async addWorklog(eid: string, actor: AuthUser, id: string, dto: { minutes: number; date: string; note?: string }) {
    const t = await this.load(eid, actor, id);
    if (dto.date > today()) throw new BadRequestException('Time cannot be logged in the future');
    const me = await this.userModel.findById(oid(actor.sub)).select('hourlyRate').lean();
    const cost = t.deliverableId ? r4((dto.minutes / 60) * (me?.hourlyRate ?? 0)) : 0;
    const w = await this.worklogs.create({ enterpriseId: oid(eid), taskId: t._id, userId: oid(actor.sub), userName: actor.name, minutes: dto.minutes, date: dto.date, note: dto.note?.trim() || undefined, source: 'manual', cost });
    await this.tasks.updateOne({ _id: t._id }, { $inc: { loggedMinutes: dto.minutes } });
    if (t.deliverableId) await this.projectsSvc.bookCost(eid, { deliverableId: t.deliverableId }, { minutes: dto.minutes, labor: cost });
    return w;
  }

  async removeWorklog(eid: string, actor: AuthUser, worklogId: string) {
    const w = await this.worklogs.findOne({ _id: oid(worklogId), enterpriseId: oid(eid) });
    if (!w) throw new NotFoundException('Work log not found');
    if (w.source === 'timer') throw new BadRequestException('Timer time is changed in the time tracker');
    if (!eq(w.userId, actor.sub) && !actor.permissions.has('tasks.manage')) throw new ForbiddenException('You can only remove your own work logs');
    const t = await this.tasks.findById(w.taskId);
    await w.deleteOne();
    if (t) {
      await this.tasks.updateOne({ _id: t._id }, { $inc: { loggedMinutes: -w.minutes } });
      if (t.deliverableId) await this.projectsSvc.bookCost(eid, { deliverableId: t.deliverableId }, { minutes: -w.minutes, labor: -w.cost });
    }
    return { ok: true };
  }

  /** The time tracker asks before starting a timer on a task: the task must be open-able by this person. */
  async forTimer(eid: string, actor: AuthUser, id: string) {
    if (!actor.modules.has('tasks')) throw new BadRequestException('Tasks are not enabled for your enterprise');
    const t = await this.load(eid, actor, id);
    if (!eq(t.assigneeId, actor.sub)) throw new ForbiddenException('You can only start a timer on a task assigned to you');
    return { id: t._id, key: t.key, title: t.title, projectId: t.projectId ?? null, deliverableId: t.deliverableId ?? null };
  }

  /** A timer on a task booked `delta` more minutes (its counted total is now `total`): keep its work-log row and the task's total in step. */
  async bookTimer(eid: string | Types.ObjectId, taskId: Types.ObjectId, entry: { _id: Types.ObjectId; userId: Types.ObjectId; date: string }, total: number, delta: number, session?: ClientSession) {
    const name = (await this.users.refs([entry.userId])).get(String(entry.userId))?.name;
    await this.worklogs.updateOne(
      { timeEntryId: entry._id },
      { $set: { minutes: total, date: entry.date }, $setOnInsert: { enterpriseId: oid(eid), taskId, userId: entry.userId, userName: name, source: 'timer', cost: 0 } },
      { upsert: true, session },
    );
    await this.tasks.updateOne({ _id: taskId }, { $inc: { loggedMinutes: delta } }, { session });
  }

  // ---------------------------------------------------------------- workload

  /**
   * Per person (everyone with `tasks.view_all`, else me and the people below me): what is on their plate - open tasks,
   * their estimates and what is left of them - and the time they logged between `from` and `to`.
   */
  async workload(eid: string, actor: AuthUser, from: string, to: string) {
    const all = actor.permissions.has('tasks.view_all');
    const ids = all ? null : [actor.sub, ...(await this.users.reportIds(eid, actor.sub))].map(oid);
    const people = await this.userModel.find({ enterpriseId: oid(eid), status: { $ne: 'disabled' }, ...(ids ? { _id: { $in: ids } } : {}) }).select('name designation').sort({ name: 1 }).lean();
    const pid = people.map((p) => p._id);
    const [open, logged, done] = await Promise.all([
      this.tasks.aggregate([
        { $match: { enterpriseId: oid(eid), assigneeId: { $in: pid }, statusCategory: { $in: OPEN } } },
        { $group: {
          _id: '$assigneeId',
          open: { $sum: 1 },
          estimate: { $sum: { $ifNull: ['$estimateMinutes', 0] } },
          remaining: { $sum: { $cond: [{ $eq: [{ $ifNull: ['$estimateMinutes', null] }, null] }, 0, { $max: [0, { $subtract: ['$estimateMinutes', '$loggedMinutes'] }] }] } },
          unestimated: { $sum: { $cond: [{ $eq: [{ $ifNull: ['$estimateMinutes', null] }, null] }, 1, 0] } },
          overdue: { $sum: { $cond: [{ $and: [{ $gt: ['$dueDate', null] }, { $lt: ['$dueDate', today()] }] }, 1, 0] } },
        } },
      ]),
      this.worklogs.aggregate([{ $match: { enterpriseId: oid(eid), userId: { $in: pid }, date: { $gte: from, $lte: to } } }, { $group: { _id: '$userId', minutes: { $sum: '$minutes' } } }]),
      this.tasks.aggregate([{ $match: { enterpriseId: oid(eid), assigneeId: { $in: pid }, statusCategory: 'done', completedAt: { $gte: new Date(`${from}T00:00:00Z`), $lte: new Date(`${to}T23:59:59Z`) } } }, { $group: { _id: '$assigneeId', n: { $sum: 1 } } }]),
    ]);
    const o = new Map(open.map((x: any) => [String(x._id), x]));
    const l = new Map(logged.map((x: any) => [String(x._id), x.minutes]));
    const d = new Map(done.map((x: any) => [String(x._id), x.n]));
    return people
      .map((p: any) => {
        const k = String(p._id);
        const x: any = o.get(k) ?? {};
        return { userId: k, name: p.name, designation: p.designation, open: x.open ?? 0, estimateMinutes: x.estimate ?? 0, remainingMinutes: x.remaining ?? 0, unestimated: x.unestimated ?? 0, overdue: x.overdue ?? 0, loggedMinutes: l.get(k) ?? 0, completed: d.get(k) ?? 0 };
      })
      .filter((r) => all ? r.open || r.loggedMinutes || r.completed : true)
      .sort((a, b) => b.remainingMinutes - a.remainingMinutes || b.open - a.open);
  }
}
