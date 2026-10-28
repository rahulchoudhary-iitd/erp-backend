import { defined } from '../common/utils/pagination';
import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { randomUUID } from 'crypto';
import { Model, Types } from 'mongoose';
import { AuthUser } from '../common/decorators';
import { oid } from '../common/db/objectid';
import { addDays } from '../common/utils/dates';
import { AuditService } from '../audit/audit.service';
import { LineKey, canManageLine, canViewLine, defaultLine, lineEnabled, lineLabel, viewableLines } from './lines';
import { ProjectsService } from './projects.service';
import { TEMPLATE_LIBRARY, TRACKER_LIBRARY } from './library';
import { Deliverable, Project, ProjectTemplate, ProjectTracker, TrackerTemplate } from './projects.schemas';

@Injectable()
export class TemplatesService {
  constructor(
    @InjectModel(ProjectTemplate.name) private readonly templates: Model<ProjectTemplate>,
    @InjectModel(TrackerTemplate.name) private readonly trackerTemplates: Model<TrackerTemplate>,
    @InjectModel(ProjectTracker.name) private readonly trackers: Model<ProjectTracker>,
    @InjectModel(Deliverable.name) private readonly deliverables: Model<Deliverable>,
    @InjectModel(Project.name) private readonly projects: Model<Project>,
    private readonly svc: ProjectsService,
    private readonly audit: AuditService,
  ) {}

  list(eid: string, actor: AuthUser, kind?: string) {
    return this.templates.find({ enterpriseId: oid(eid), kind: kind ? (viewableLines(actor).includes(kind as LineKey) ? kind : { $in: [] }) : { $in: viewableLines(actor) } }).sort({ name: 1 });
  }

  private validateItems(items: Array<{ key: string; dependsOn?: string[] }>) {
    const keys = new Set(items.map((i) => i.key));
    if (keys.size !== items.length) throw new BadRequestException('Item keys must be unique');
    const edges = new Map(items.map((i) => [i.key, i.dependsOn ?? []]));
    for (const [k, deps] of edges) {
      for (const d of deps) if (!keys.has(d)) throw new BadRequestException(`"${k}" depends on unknown item "${d}"`);
    }
    // cycle detection (Kahn)
    const indeg = new Map([...edges.keys()].map((k) => [k, edges.get(k)!.length]));
    const q = [...indeg].filter(([, n]) => n === 0).map(([k]) => k);
    let seen = 0;
    while (q.length) {
      const k = q.pop()!;
      seen++;
      for (const [other, deps] of edges) if (deps.includes(k)) {
        indeg.set(other, indeg.get(other)! - 1);
        if (indeg.get(other) === 0) q.push(other);
      }
    }
    if (seen !== items.length) throw new BadRequestException('Template dependencies form a loop');
  }

  async save(eid: string, id: string | null, dto: any, actor: AuthUser) {
    this.validateItems(dto.items ?? []);
    if (!id && !dto.kind) dto = { ...dto, kind: defaultLine(actor) }; // a new template belongs to a line that is switched on
    if (dto.kind && !lineEnabled(actor, dto.kind)) throw new BadRequestException(`${lineLabel(dto.kind)} is not enabled for your enterprise`);
    // a template's tracker has to be one of the same business line
    if (dto.trackerTemplateId) {
      const kind = dto.kind ?? (id ? (await this.templates.findOne({ _id: oid(id), enterpriseId: oid(eid) }).lean())?.kind : undefined) ?? 'studio';
      const tr = await this.trackerTemplates.findOne({ _id: oid(dto.trackerTemplateId), enterpriseId: oid(eid) }).lean();
      if (!tr) throw new NotFoundException('Tracker template not found');
      if ((tr.kind ?? 'studio') !== kind) throw new BadRequestException(`That tracker belongs to ${lineLabel(tr.kind ?? 'studio')}, not ${lineLabel(kind)}`);
    }
    if (id) {
      const t = await this.templates.findOneAndUpdate({ _id: oid(id), enterpriseId: oid(eid) }, defined(dto), { new: true });
      if (!t) throw new NotFoundException('Template not found');
      this.audit.record(actor, 'project_template.updated', 'project_template', t._id);
      return t;
    }
    const t = await this.templates.create({ ...dto, enterpriseId: oid(eid) });
    this.audit.record(actor, 'project_template.created', 'project_template', t._id);
    return t;
  }

  /** Ready-made templates, limited to the business lines this enterprise has switched on. */
  library(actor: AuthUser) {
    return TEMPLATE_LIBRARY.filter((t) => lineEnabled(actor, t.kind)).map((t) => ({ key: t.key, kind: t.kind, name: t.name, description: t.description, itemCount: t.items.length }));
  }

  async installFromLibrary(eid: string, key: string, actor: AuthUser) {
    const t = TEMPLATE_LIBRARY.find((x) => x.key === key);
    if (!t) throw new NotFoundException('Unknown library template');
    if (!lineEnabled(actor, t.kind)) throw new BadRequestException(`${lineLabel(t.kind)} is not enabled for your enterprise`);
    if (await this.templates.exists({ enterpriseId: oid(eid), name: t.name })) throw new ConflictException('This template is already installed');
    // a project template can come with its own tracker; install that too (or reuse it) and link the two
    const tracker = t.trackerKey ? await this.ensureLibraryTracker(eid, t.trackerKey) : null;
    return this.save(eid, null, { name: t.name, description: t.description, kind: t.kind, items: t.items.map((i) => ({ ...i })), ...(tracker ? { trackerTemplateId: String(tracker._id) } : {}) }, actor);
  }

  trackerLibrary(actor: AuthUser) {
    return TRACKER_LIBRARY.filter((t) => lineEnabled(actor, t.kind)).map((t) => ({ key: t.key, kind: t.kind, name: t.name, description: t.description, itemCount: t.stages.reduce((n, st) => n + st.subSections.reduce((m: number, ss: any) => m + ss.items.length, 0), 0) }));
  }

  private async ensureLibraryTracker(eid: string, key: string) {
    const t = TRACKER_LIBRARY.find((x) => x.key === key);
    if (!t) throw new NotFoundException('Unknown library tracker');
    const existing = await this.trackerTemplates.findOne({ enterpriseId: oid(eid), kind: t.kind, name: t.name });
    return existing ?? (await this.trackerTemplates.create({ enterpriseId: oid(eid), kind: t.kind, name: t.name, statusOptions: t.statusOptions, stages: this.normaliseStages(JSON.parse(JSON.stringify(t.stages))) }));
  }

  async installTrackerFromLibrary(eid: string, key: string, actor: AuthUser) {
    const t = TRACKER_LIBRARY.find((x) => x.key === key);
    if (!t) throw new NotFoundException('Unknown library tracker');
    if (!lineEnabled(actor, t.kind)) throw new BadRequestException(`${lineLabel(t.kind)} is not enabled for your enterprise`);
    if (await this.trackerTemplates.exists({ enterpriseId: oid(eid), kind: t.kind, name: t.name })) throw new ConflictException('This tracker template is already installed');
    const tracker = await this.ensureLibraryTracker(eid, key);
    // library project templates that were installed earlier without a tracker get linked to it
    const names = TEMPLATE_LIBRARY.filter((x) => x.trackerKey === key).map((x) => x.name);
    await this.templates.updateMany({ enterpriseId: oid(eid), name: { $in: names }, trackerTemplateId: null }, { trackerTemplateId: tracker._id });
    return tracker;
  }

  async remove(eid: string, id: string) {
    await this.templates.deleteOne({ _id: oid(id), enterpriseId: oid(eid) });
    return { ok: true };
  }

  /** Turns a template into a real project + deliverables, mapping template keys to the new ids. */
  async instantiate(eid: string, actor: AuthUser, templateId: string, dto: any) {
    const t = await this.templates.findOne({ _id: oid(templateId), enterpriseId: oid(eid) });
    if (!t) throw new NotFoundException('Template not found');
    if (t.items.length) this.svc.assertCanManage(actor, t.kind ?? 'studio'); // the new project gets this line's deliverables
    const project = await this.svc.create(eid, actor, { ...dto, workflowId: dto.workflowId ?? t.workflowId?.toString() });
    await this.addItems(eid, actor, project, t);
    if (t.trackerTemplateId) await this.applyTrackerTemplate(eid, String(project._id), String(t.trackerTemplateId), actor).catch(() => undefined);
    return project;
  }

  /**
   * Adds a template's deliverables to a project that already exists. Items whose name the project already has are
   * skipped (so applying twice is harmless) and anything that depended on a skipped item is wired to the existing one.
   */
  async applyToProject(eid: string, actor: AuthUser, projectId: string, templateId: string) {
    const [project, t] = await Promise.all([this.svc.assertProjectAccess(eid, actor, projectId), this.templates.findOne({ _id: oid(templateId), enterpriseId: oid(eid) })]);
    if (!t) throw new NotFoundException('Template not found');
    this.svc.assertCanManage(actor, t.kind ?? 'studio');
    const r = await this.addItems(eid, actor, project, t);
    let tracker = false;
    if (t.trackerTemplateId) {
      const current = await this.trackers.findOne({ projectId: project._id, kind: t.kind ?? 'studio' }).lean();
      const empty = !current?.stages?.length;
      if (empty) tracker = !!(await this.applyTrackerTemplate(eid, String(project._id), String(t.trackerTemplateId), actor).catch(() => null));
    }
    this.audit.record(actor, 'project_template.applied', 'project', project._id, { template: t.name, added: r.added, skipped: r.skipped, tracker });
    return { ...r, tracker };
  }

  private async addItems(eid: string, actor: AuthUser, project: any, t: ProjectTemplate) {
    const kind = t.kind ?? 'studio';
    const existing = await this.deliverables.find({ enterpriseId: oid(eid), projectId: project._id }).select('name order kind').lean();
    // a name is only a duplicate within the same business line
    const byName = new Map(existing.filter((d: any) => (d.kind ?? 'studio') === kind).map((d) => [d.name.trim().toLowerCase(), d._id]));
    const wf = await this.svc.workflowFor(eid, project.workflowId);
    const initial = wf.statuses.find((s) => s.category === 'todo')!;
    const start = project.startDate;
    const ids = new Map<string, any>();
    const fresh = t.items.filter((i) => !byName.has(i.name.trim().toLowerCase()));
    t.items.forEach((i) => ids.set(i.key, byName.get(i.name.trim().toLowerCase()) ?? new Types.ObjectId()));
    const base = existing.reduce((m, d) => Math.max(m, (d as any).order ?? 0), -1) + 1;
    if (fresh.length) {
      await this.deliverables.insertMany(
        fresh.map((i, n) => ({
          _id: ids.get(i.key), enterpriseId: oid(eid), projectId: project._id, kind, name: i.name, description: i.description, tags: i.tags, status: initial.key, statusCategory: initial.category, order: base + n,
          dependsOn: i.dependsOn.map((k) => ids.get(k)),
          dueDate: start && i.offsetDays !== undefined && i.offsetDays !== null ? addDays(start, i.offsetDays) : undefined,
          createdBy: oid(actor.sub),
        })),
      );
    }
    return { added: fresh.length, skipped: t.items.length - fresh.length, project };
  }

  // ---------------------------------------------------------------- tracker

  listTrackerTemplates(eid: string, actor: AuthUser, kind?: string) {
    return this.trackerTemplates.find({ enterpriseId: oid(eid), kind: kind ? (viewableLines(actor).includes(kind as LineKey) ? kind : { $in: [] }) : { $in: viewableLines(actor) } }).sort({ name: 1 });
  }

  /**
   * Cleans a tracker. Besides the checklist itself an item can carry its own stages ("phases"; empty = the tracker's
   * list), selection toggles checked one by one, client shared / approval dates, and a count (e.g. 3D views done per
   * stage). Stages that follow from those (every required toggle selected, every view done) are set here, not by hand.
   */
  private normaliseStages(stages: any[]): any[] {
    if (!Array.isArray(stages) || stages.length > 100) throw new BadRequestException('Invalid tracker structure');
    const text = (v: unknown, max: number) => String(v ?? '').slice(0, max);
    const day = (v: unknown, what: string) => {
      if (v === null || v === undefined || v === '') return null;
      if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(v)) throw new BadRequestException(`${what} must be a date (YYYY-MM-DD)`);
      return v;
    };
    const count = (v: unknown) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Math.min(Math.floor(Number(v)), 100000) : 0);
    return stages.map((st) => ({
      id: st.id || randomUUID(),
      title: text(st.title, 200),
      code: st.code ? text(st.code, 12) : null,
      subSections: (st.subSections ?? []).map((ss: any) => ({
        id: ss.id || randomUUID(),
        title: ss.title ? text(ss.title, 200) : null,
        code: ss.code ? text(ss.code, 12) : null,
        items: (ss.items ?? []).map((it: any) => {
          const name = text(it.name, 300);
          const phases: string[] = Array.isArray(it.phases) ? [...new Set<string>(it.phases.map((x: unknown) => text(x, 60).trim()).filter(Boolean))].slice(0, 15) : [];
          const dependencies = (it.dependencies ?? []).map((d: any) => ({ label: text(d.label, 200), enabled: !!d.enabled, done: !!d.enabled && !!d.done }));
          const sharedDate = day(it.sharedDate, `${name || 'Item'}: shared date`);
          const approvalDate = day(it.approvalDate, `${name || 'Item'}: approval date`);
          if (sharedDate && approvalDate && approvalDate < sharedDate) throw new BadRequestException(`${name || 'Item'}: the approval date cannot be before the shared date`);
          let status: string[] = Array.isArray(it.status) ? it.status.map(String) : [];
          const out: any = {
            id: it.id || randomUUID(), name, phases, remarks: text(it.remarks, 2000), dependencies,
            clientNeeded: !!it.clientNeeded, sharedDate, approvalDate,
          };
          if (it.quantity && typeof it.quantity === 'object') {
            const total = count(it.quantity.total);
            out.quantity = { label: text(it.quantity.label, 40) || 'units', total: total || null };
            out.counts = Object.fromEntries((phases.length ? phases : Object.keys(it.counts ?? {})).map((p) => [p, Math.min(count(it.counts?.[p]), total)]));
            // a stage is complete when all of its units are done
            if (total) status = phases.filter((p) => out.counts[p] >= total);
          }
          // selection follows from the toggles: complete when every required one is selected
          if (dependencies.length && phases.includes('Selection')) {
            const need = dependencies.filter((d: any) => d.enabled);
            const done = need.length > 0 && need.every((d: any) => d.done);
            status = done ? [...new Set([...status, 'Selection'])] : status.filter((x) => x !== 'Selection');
          }
          out.status = status;
          return out;
        }),
      })),
    }));
  }

  async saveTrackerTemplate(eid: string, id: string | null, dto: { name: string; kind?: LineKey; statusOptions: string[]; stages: any[] }, actor: AuthUser) {
    if (dto.kind && !lineEnabled(actor, dto.kind)) throw new BadRequestException(`${lineLabel(dto.kind)} is not enabled for your enterprise`);
    const kind = dto.kind ?? (id ? undefined : defaultLine(actor));
    const data = { name: dto.name, ...(kind ? { kind } : {}), statusOptions: dto.statusOptions, stages: this.normaliseStages(dto.stages) };
    if (id) {
      const t = await this.trackerTemplates.findOneAndUpdate({ _id: oid(id), enterpriseId: oid(eid) }, data, { new: true });
      if (!t) throw new NotFoundException();
      return t;
    }
    return this.trackerTemplates.create({ ...data, enterpriseId: oid(eid) });
  }

  async removeTrackerTemplate(eid: string, id: string) {
    await this.trackerTemplates.deleteOne({ _id: oid(id), enterpriseId: oid(eid) });
    return { ok: true };
  }

  /** a project keeps one tracker per business line; people see and edit only the lines they work in */
  private trackerLine(actor: AuthUser, kind: LineKey = 'studio', edit = false) {
    if (!lineEnabled(actor, kind)) throw new BadRequestException(`${lineLabel(kind)} is not switched on for this enterprise`);
    if (!canViewLine(actor, kind)) throw new ForbiddenException(`You do not have access to the ${lineLabel(kind)} tracker`);
    if (edit && !canManageLine(actor, kind) && !actor.permissions.has('projects.manage') && !actor.permissions.has('deliverables.update')) throw new ForbiddenException(`You can't change the ${lineLabel(kind)} tracker`);
    return kind;
  }

  async getTracker(eid: string, actor: AuthUser, projectId: string, kind?: LineKey) {
    const p = await this.svc.assertProjectAccess(eid, actor, projectId);
    const k = this.trackerLine(actor, kind);
    return (await this.trackers.findOne({ projectId: p._id, kind: k })) ?? { projectId: String(p._id), kind: k, statusOptions: [], stages: [] };
  }

  /**
   * Saves progress on a project's tracker. The structure (stages, sections, items, their stages and toggles) comes from the
   * template and cannot be changed here: only what people update as work moves on is taken from the request - the stages
   * reached, which toggles are needed / selected, counts, client dates and remarks. Rows are matched by id; anything added,
   * removed or renamed in the request is ignored. Changing the structure is done in the template.
   */
  async saveTracker(eid: string, actor: AuthUser, projectId: string, dto: { kind?: LineKey; stages: any[] }) {
    const p = await this.svc.assertProjectAccess(eid, actor, projectId);
    const k = this.trackerLine(actor, dto.kind, true);
    const current = await this.trackers.findOne({ projectId: p._id, kind: k });
    if (!current) throw new BadRequestException('This project has no tracker yet - apply a tracker template first');
    const sent = new Map<string, any>();
    for (const st of Array.isArray(dto.stages) ? dto.stages : []) for (const ss of st?.subSections ?? []) for (const it of ss?.items ?? []) if (it?.id) sent.set(String(it.id), it);
    const stages = (JSON.parse(JSON.stringify(current.stages)) as any[]).map((st) => ({
      ...st,
      subSections: st.subSections.map((ss: any) => ({
        ...ss,
        items: ss.items.map((it: any) => {
          const n = sent.get(String(it.id));
          if (!n) return it;
          return {
            ...it,
            status: Array.isArray(n.status) ? n.status : it.status,
            remarks: n.remarks ?? it.remarks,
            dependencies: it.dependencies.map((d: any, i: number) => ({ ...d, enabled: !!n.dependencies?.[i]?.enabled, done: !!n.dependencies?.[i]?.done })),
            ...(it.clientNeeded ? { sharedDate: n.sharedDate ?? null, approvalDate: n.approvalDate ?? null } : {}),
            ...(it.quantity ? { quantity: { ...it.quantity, total: n.quantity?.total ?? it.quantity.total }, counts: n.counts ?? it.counts } : {}),
          };
        }),
      })),
    }));
    current.set({ stages: this.normaliseStages(stages), updatedBy: oid(actor.sub) });
    current.markModified('stages');
    return current.save();
  }

  /** Replaces a project's tracker with the template's structure (the only way a project tracker is created or restructured). */
  private async writeTracker(eid: string, actor: AuthUser, projectId: string, dto: { kind?: LineKey; statusOptions: string[]; stages: any[] }) {
    const p = await this.svc.assertProjectAccess(eid, actor, projectId);
    const k = this.trackerLine(actor, dto.kind, true);
    return this.trackers.findOneAndUpdate(
      { projectId: p._id, kind: k },
      { enterpriseId: oid(eid), statusOptions: dto.statusOptions, stages: this.normaliseStages(dto.stages), updatedBy: oid(actor.sub) },
      { upsert: true, new: true },
    );
  }

  async applyTrackerTemplate(eid: string, projectId: string, templateId: string, actor: AuthUser) {
    const t = await this.trackerTemplates.findOne({ _id: oid(templateId), enterpriseId: oid(eid) });
    if (!t) throw new NotFoundException('Tracker template not found');
    return this.writeTracker(eid, actor, projectId, { kind: t.kind ?? 'studio', statusOptions: t.statusOptions, stages: JSON.parse(JSON.stringify(t.stages)) });
  }
}
