import { Body, Controller, Delete, Get, Param, Patch, Post, Put, Query } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { AuthUser, CurrentUser, Eid, Perm, RequireModule } from '../common/decorators';
import { CommentDto, DeliverableDto, ProjectDto, ReorderDto, SetStatusDto, TemplateDto, TrackerDto, TrackerTemplateDto, UpdateDeliverableDto, UpdateProjectDto, WorkflowDto } from './projects.dto';
import { ProjectsService } from './projects.service';
import { TemplatesService } from './templates.service';

const VIEW = ['projects.view_all', 'projects.view_assigned'];

@ApiTags('projects')
@RequireModule('projects')
@Controller()
export class ProjectsController {
  constructor(private readonly svc: ProjectsService, private readonly tpl: TemplatesService) {}

  @Get('projects') @Perm(...VIEW)
  list(@Eid() eid: string, @CurrentUser() u: AuthUser, @Query('q') q?: string, @Query('status') status?: string, @Query('mine') mine?: string, @Query('includeHidden') hidden?: string) {
    return this.svc.list(eid, u, { q, status, mine: mine === 'true', includeHidden: hidden === 'true' });
  }

  @Post('projects') @Perm('projects.manage')
  create(@Eid() eid: string, @CurrentUser() u: AuthUser, @Body() b: ProjectDto) {
    return this.svc.create(eid, u, b);
  }

  @Post('projects/:id/apply-template/:templateId') @Perm('projects.manage')
  async applyTemplate(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string, @Param('templateId') t: string) {
    const { added, skipped, tracker } = await this.tpl.applyToProject(eid, u, id, t);
    return { added, skipped, tracker };
  }

  @Post('projects/from-template/:templateId') @Perm('projects.manage')
  fromTemplate(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('templateId') t: string, @Body() b: ProjectDto) {
    return this.tpl.instantiate(eid, u, t, b);
  }

  @Get('projects/:id') @Perm(...VIEW)
  get(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string) {
    return this.svc.get(eid, u, id);
  }

  @Patch('projects/:id') @Perm('projects.manage')
  update(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string, @Body() b: UpdateProjectDto) {
    return this.svc.update(eid, u, id, b);
  }

  @Get('projects/:id/deliverables') @Perm(...VIEW)
  deliverables(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string) {
    return this.svc.listDeliverables(eid, u, id);
  }

  @Post('projects/:id/deliverables') @Perm('deliverables.manage')
  addDeliverable(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string, @Body() b: DeliverableDto) {
    return this.svc.createDeliverable(eid, u, id, b);
  }

  @Put('projects/:id/deliverables/order') @Perm('deliverables.manage')
  reorder(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string, @Body() b: ReorderDto) {
    return this.svc.reorder(eid, u, id, b.ids);
  }

  @Get('projects/:id/unread') @Perm(...VIEW)
  unread(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string) {
    return this.svc.unread(eid, u, id);
  }

  @Get('projects/:id/tracker') @Perm(...VIEW)
  tracker(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string) {
    return this.tpl.getTracker(eid, u, id);
  }

  @Put('projects/:id/tracker') @Perm('projects.manage', 'deliverables.manage', 'deliverables.update')
  saveTracker(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string, @Body() b: TrackerDto) {
    return this.tpl.saveTracker(eid, u, id, b);
  }

  @Post('projects/:id/tracker/apply/:templateId') @Perm('projects.manage')
  applyTracker(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string, @Param('templateId') t: string) {
    return this.tpl.applyTrackerTemplate(eid, id, t, u);
  }

  // ---- deliverables
  @Get('deliverables/mine') @Perm(...VIEW, 'deliverables.update')
  mine(@Eid() eid: string, @CurrentUser() u: AuthUser) {
    return this.svc.myWork(eid, u);
  }

  @Get('deliverables/:id') @Perm(...VIEW)
  one(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string) {
    return this.svc.getDeliverable(eid, u, id);
  }

  @Patch('deliverables/:id') @Perm('deliverables.manage')
  updateDeliverable(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string, @Body() b: UpdateDeliverableDto) {
    return this.svc.updateDeliverable(eid, u, id, b);
  }

  @Delete('deliverables/:id') @Perm('deliverables.manage')
  removeDeliverable(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string) {
    return this.svc.removeDeliverable(eid, u, id);
  }

  @Post('deliverables/:id/status') @Perm('deliverables.manage', 'deliverables.update')
  status(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string, @Body() b: SetStatusDto) {
    return this.svc.setStatus(eid, u, id, b.status, b.force);
  }

  @Get('deliverables/:id/comments') @Perm(...VIEW)
  comments(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string, @Query('after') after?: string) {
    return this.svc.listComments(eid, u, id, after);
  }

  @Post('deliverables/:id/comments') @Perm('projects.comment')
  comment(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string, @Body() b: CommentDto) {
    return this.svc.addComment(eid, u, id, b.body ?? '', b.attachments);
  }

  @Post('deliverables/:id/read') @Perm(...VIEW)
  read(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string) {
    return this.svc.markRead(eid, u, id);
  }

  // ---- setup: workflows, templates, tracker templates
  @Get('project-setup/workflows') @Perm(...VIEW, 'projects.templates')
  workflows(@Eid() eid: string) {
    return this.svc.listWorkflows(eid);
  }

  @Post('project-setup/workflows') @Perm('projects.templates')
  workflowCreate(@Eid() eid: string, @CurrentUser() u: AuthUser, @Body() b: WorkflowDto) {
    return this.svc.saveWorkflow(eid, null, b, u);
  }

  @Put('project-setup/workflows/:id') @Perm('projects.templates')
  workflowUpdate(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string, @Body() b: WorkflowDto) {
    return this.svc.saveWorkflow(eid, id, b, u);
  }

  @Delete('project-setup/workflows/:id') @Perm('projects.templates')
  workflowDelete(@Eid() eid: string, @Param('id') id: string) {
    return this.svc.deleteWorkflow(eid, id);
  }

  @Get('project-setup/templates') @Perm(...VIEW, 'projects.templates', 'projects.manage')
  templates(@Eid() eid: string) {
    return this.tpl.list(eid);
  }

  @Get('project-setup/template-library') @Perm('projects.templates')
  templateLibrary() {
    return this.tpl.library();
  }

  @Post('project-setup/template-library/:key/install') @Perm('projects.templates')
  templateInstall(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('key') key: string) {
    return this.tpl.installFromLibrary(eid, key, u);
  }

  @Get('project-setup/tracker-library') @Perm('projects.templates')
  trackerLibrary() {
    return this.tpl.trackerLibrary();
  }

  @Post('project-setup/tracker-library/:key/install') @Perm('projects.templates')
  trackerInstall(@Eid() eid: string, @Param('key') key: string) {
    return this.tpl.installTrackerFromLibrary(eid, key);
  }

  @Post('project-setup/templates') @Perm('projects.templates')
  templateCreate(@Eid() eid: string, @CurrentUser() u: AuthUser, @Body() b: TemplateDto) {
    return this.tpl.save(eid, null, b, u);
  }

  @Put('project-setup/templates/:id') @Perm('projects.templates')
  templateUpdate(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string, @Body() b: TemplateDto) {
    return this.tpl.save(eid, id, b, u);
  }

  @Delete('project-setup/templates/:id') @Perm('projects.templates')
  templateDelete(@Eid() eid: string, @Param('id') id: string) {
    return this.tpl.remove(eid, id);
  }

  @Get('project-setup/tracker-templates') @Perm(...VIEW, 'projects.templates')
  trackerTemplates(@Eid() eid: string) {
    return this.tpl.listTrackerTemplates(eid);
  }

  @Post('project-setup/tracker-templates') @Perm('projects.templates')
  trackerTemplateCreate(@Eid() eid: string, @Body() b: TrackerTemplateDto) {
    return this.tpl.saveTrackerTemplate(eid, null, b);
  }

  @Put('project-setup/tracker-templates/:id') @Perm('projects.templates')
  trackerTemplateUpdate(@Eid() eid: string, @Param('id') id: string, @Body() b: TrackerTemplateDto) {
    return this.tpl.saveTrackerTemplate(eid, id, b);
  }

  @Delete('project-setup/tracker-templates/:id') @Perm('projects.templates')
  trackerTemplateDelete(@Eid() eid: string, @Param('id') id: string) {
    return this.tpl.removeTrackerTemplate(eid, id);
  }
}
