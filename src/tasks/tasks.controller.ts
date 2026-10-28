import { Body, Controller, Delete, Get, Param, Patch, Post, Put, Query } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { AuthUser, CurrentUser, Eid, Perm, RequireModule } from '../common/decorators';
import { CommentDto } from '../projects/projects.dto';
import { TaskDto, TaskQuery, TaskSettingsDto, TaskStatusDto, UpdateTaskDto, WorklogDto, WorkloadQuery } from './tasks.dto';
import { TasksService } from './tasks.service';

const USE = ['tasks.use', 'tasks.view_all', 'tasks.manage'];

@ApiTags('tasks')
@RequireModule('tasks')
@Controller('tasks')
export class TasksController {
  constructor(private readonly svc: TasksService) {}

  @Get('settings') @Perm(...USE, 'tasks.configure')
  settings(@Eid() eid: string) {
    return this.svc.settings(eid);
  }
  @Put('settings') @Perm('tasks.configure')
  updateSettings(@Eid() eid: string, @CurrentUser() u: AuthUser, @Body() b: TaskSettingsDto) {
    return this.svc.updateSettings(eid, u, b);
  }

  @Get() @Perm(...USE)
  list(@Eid() eid: string, @CurrentUser() u: AuthUser, @Query() q: TaskQuery) {
    return this.svc.list(eid, u, q);
  }
  @Get('options') @Perm(...USE, 'time.self')
  options(@Eid() eid: string, @CurrentUser() u: AuthUser, @Query('q') q?: string, @Query('mine') mine?: string) {
    return this.svc.options(eid, u, q, mine === 'true');
  }
  @Get('workload') @Perm(...USE)
  workload(@Eid() eid: string, @CurrentUser() u: AuthUser, @Query() q: WorkloadQuery) {
    return this.svc.workload(eid, u, q.from, q.to);
  }
  @Post() @Perm('tasks.create', 'tasks.manage')
  create(@Eid() eid: string, @CurrentUser() u: AuthUser, @Body() b: TaskDto) {
    return this.svc.create(eid, u, b);
  }
  @Delete('worklogs/:id') @Perm(...USE)
  removeWorklog(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string) {
    return this.svc.removeWorklog(eid, u, id);
  }

  @Get(':id') @Perm(...USE)
  get(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string) {
    return this.svc.get(eid, u, id);
  }
  @Patch(':id') @Perm(...USE)
  update(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string, @Body() b: UpdateTaskDto) {
    return this.svc.update(eid, u, id, b);
  }
  @Post(':id/status') @Perm(...USE)
  status(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string, @Body() b: TaskStatusDto) {
    return this.svc.setStatus(eid, u, id, b.status);
  }
  @Delete(':id') @Perm('tasks.create', 'tasks.manage')
  remove(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string) {
    return this.svc.remove(eid, u, id);
  }
  @Get(':id/comments') @Perm(...USE)
  comments(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string, @Query('after') after?: string) {
    return this.svc.listComments(eid, u, id, after);
  }
  @Post(':id/comments') @Perm(...USE)
  comment(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string, @Body() b: CommentDto) {
    return this.svc.addComment(eid, u, id, b.body ?? '', b.attachments);
  }
  @Get(':id/worklogs') @Perm(...USE)
  worklogs(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string) {
    return this.svc.listWorklogs(eid, u, id);
  }
  @Post(':id/worklogs') @Perm(...USE)
  addWorklog(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string, @Body() b: WorklogDto) {
    return this.svc.addWorklog(eid, u, id, b);
  }
}
