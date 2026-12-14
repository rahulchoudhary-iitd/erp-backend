import { Global, Module, OnModuleInit } from '@nestjs/common';
import { InjectModel, MongooseModule } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { ProvisioningRegistry } from '../common/provisioning.registry';
import { ProjectsController } from './projects.controller';
import { Comment, CommentSchema, Deliverable, DeliverableSchema, Project, ProjectSchema, ProjectTemplate, ProjectTemplateSchema, ProjectTracker, ProjectTrackerSchema, ReadMarker, ReadMarkerSchema, TrackerTemplate, TrackerTemplateSchema, Workflow, WorkflowSchema } from './projects.schemas';
import { DEFAULT_STATUSES, ProjectsService } from './projects.service';
import { RENAMED_ROLES } from '../org/role-templates';
import { TemplatesService } from './templates.service';
import { ProductionOrder, ProductionOrderSchema } from '../products/products.schemas';

@Global()
@Module({
  imports: [
    MongooseModule.forFeature([
      { name: Project.name, schema: ProjectSchema },
      { name: Deliverable.name, schema: DeliverableSchema },
      { name: Workflow.name, schema: WorkflowSchema },
      { name: Comment.name, schema: CommentSchema },
      { name: ReadMarker.name, schema: ReadMarkerSchema },
      { name: ProjectTemplate.name, schema: ProjectTemplateSchema },
      { name: TrackerTemplate.name, schema: TrackerTemplateSchema },
      { name: ProjectTracker.name, schema: ProjectTrackerSchema },
      // production orders (products) collect material and labour cost the way deliverables do - see bookCost
      { name: ProductionOrder.name, schema: ProductionOrderSchema },
    ]),
  ],
  controllers: [ProjectsController],
  providers: [ProjectsService, TemplatesService],
  exports: [ProjectsService, MongooseModule],
})
export class ProjectsModule implements OnModuleInit {
  constructor(
    private readonly provisioning: ProvisioningRegistry,
    @InjectModel(Workflow.name) private readonly workflows: Model<Workflow>,
    @InjectModel(Deliverable.name) private readonly deliverables: Model<Deliverable>,
    @InjectModel(ProjectTemplate.name) private readonly templates: Model<ProjectTemplate>,
    @InjectModel(TrackerTemplate.name) private readonly trackerTemplates: Model<TrackerTemplate>,
    @InjectModel(ProjectTracker.name) private readonly projectTrackers: Model<ProjectTracker>,
  ) {}

  async onModuleInit() {
    // deliverables made before business lines existed: ones with material / labour history are furniture, the rest studio
    await this.deliverables.updateMany({ kind: { $exists: false } }, [{ $set: { kind: { $cond: [{ $or: [{ $gt: ['$materialCost', 0] }, { $gt: ['$laborCost', 0] }, { $ne: [{ $ifNull: ['$bomId', null] }, null] }] }, 'furniture', 'studio'] } } }]).catch(() => undefined);
    await this.templates.updateMany({ kind: { $exists: false } }, { $set: { kind: 'studio' } }).catch(() => undefined);
    // trackers are kept per business line: existing ones are studio's, and the one-per-project / one-name-per-enterprise indexes widen
    await this.trackerTemplates.updateMany({ kind: { $exists: false } }, { $set: { kind: 'studio' } }).catch(() => undefined);
    await this.projectTrackers.updateMany({ kind: { $exists: false } }, { $set: { kind: 'studio' } }).catch(() => undefined);
    await this.trackerTemplates.collection.dropIndex('enterpriseId_1_name_1').catch(() => undefined);
    await this.projectTrackers.collection.dropIndex('projectId_1').catch(() => undefined);
    await Promise.all([this.trackerTemplates.syncIndexes(), this.projectTrackers.syncIndexes()]).catch(() => undefined);
    // roles made before per-line visibility existed: once, give them the view permission that matches what they used to see
    // (studio / furniture / execution roles their own line; other broad viewers every line). Admins can narrow them afterwards.
    const db = this.deliverables.db;
    if (!(await db.collection('_migrations').findOne({ key: 'line-view-v1' }).catch(() => ({ skip: true })))) try {
      const roles = db.collection('roles');
      const broad = { isSystem: { $ne: true }, permissions: 'projects.view_all' };
      await roles.updateMany({ ...broad, name: /^studio/i }, { $addToSet: { permissions: 'deliverables.view_studio' } });
      await roles.updateMany({ ...broad, name: /^furniture/i }, { $addToSet: { permissions: 'deliverables.view_furniture' } });
      await roles.updateMany({ ...broad, name: /^execution/i }, { $addToSet: { permissions: 'deliverables.view_execution' } });
      await roles.updateMany({ ...broad, name: { $not: /^(studio|furniture|execution)/i } }, { $addToSet: { permissions: 'deliverables.view_all_lines' } });
      await roles.updateMany({ isSystem: { $ne: true }, permissions: 'projects.view_assigned', name: /^studio/i }, { $addToSet: { permissions: 'deliverables.view_studio' } });
      await roles.updateMany({ isSystem: { $ne: true }, permissions: 'projects.view_assigned', name: /^furniture/i }, { $addToSet: { permissions: 'deliverables.view_furniture' } });
      await roles.updateMany({ isSystem: { $ne: true }, permissions: 'projects.view_assigned', name: /^execution/i }, { $addToSet: { permissions: 'deliverables.view_execution' } });
      await db.collection('_migrations').insertOne({ key: 'line-view-v1', at: new Date() });
    } catch { /* retried on the next start */ }
    // Studio became its own module (it used to come with Projects): once, keep it on wherever Projects was on, so nothing
    // changes until a super admin switches it off for an enterprise that does no studio work
    if (!(await db.collection('_migrations').findOne({ key: 'studio-module-v1' }).catch(() => ({ skip: true })))) try {
      await db.collection('enterprises').updateMany({ enabledModules: 'projects' }, { $addToSet: { enabledModules: 'studio' } });
      await db.collection('_migrations').insertOne({ key: 'studio-module-v1', at: new Date() });
    } catch { /* retried on the next start */ }
    // the furniture line is called "Factory" on screen: once, rename the starter roles still carrying their old names
    // (a role is left alone when the enterprise already has one with the new name)
    if (!(await db.collection('_migrations').findOne({ key: 'factory-roles-v1' }).catch(() => ({ skip: true })))) try {
      const roles = db.collection('roles');
      for (const [from, to] of Object.entries(RENAMED_ROLES)) {
        for (const r of await roles.find({ name: from }).project({ _id: 1, enterpriseId: 1 }).toArray()) {
          if (await roles.findOne({ enterpriseId: r.enterpriseId, name: to }, { projection: { _id: 1 } })) continue;
          await roles.updateOne({ _id: r._id }, { $set: { name: to, updatedAt: new Date() } });
        }
      }
      await db.collection('_migrations').insertOne({ key: 'factory-roles-v1', at: new Date() });
    } catch { /* retried on the next start */ }
    this.provisioning.register('projects', async (eid: Types.ObjectId) => {
      if (await this.workflows.exists({ enterpriseId: eid })) return;
      await this.workflows.create({ enterpriseId: eid, name: 'Standard', isDefault: true, statuses: DEFAULT_STATUSES as any });
    });
  }
}
