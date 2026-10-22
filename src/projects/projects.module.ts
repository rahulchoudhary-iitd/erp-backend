import { Global, Module, OnModuleInit } from '@nestjs/common';
import { InjectModel, MongooseModule } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { ProvisioningRegistry } from '../common/provisioning.registry';
import { ProjectsController } from './projects.controller';
import { Comment, CommentSchema, Deliverable, DeliverableSchema, Project, ProjectSchema, ProjectTemplate, ProjectTemplateSchema, ProjectTracker, ProjectTrackerSchema, ReadMarker, ReadMarkerSchema, TrackerTemplate, TrackerTemplateSchema, Workflow, WorkflowSchema } from './projects.schemas';
import { DEFAULT_STATUSES, ProjectsService } from './projects.service';
import { TemplatesService } from './templates.service';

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
  ) {}

  async onModuleInit() {
    // deliverables made before business lines existed: ones with material / labour history are furniture, the rest studio
    await this.deliverables.updateMany({ kind: { $exists: false } }, [{ $set: { kind: { $cond: [{ $or: [{ $gt: ['$materialCost', 0] }, { $gt: ['$laborCost', 0] }, { $ne: [{ $ifNull: ['$bomId', null] }, null] }] }, 'furniture', 'studio'] } } }]).catch(() => undefined);
    await this.templates.updateMany({ kind: { $exists: false } }, { $set: { kind: 'studio' } }).catch(() => undefined);
    this.provisioning.register('projects', async (eid: Types.ObjectId) => {
      if (await this.workflows.exists({ enterpriseId: eid })) return;
      await this.workflows.create({ enterpriseId: eid, name: 'Standard', isDefault: true, statuses: DEFAULT_STATUSES as any });
    });
  }
}
