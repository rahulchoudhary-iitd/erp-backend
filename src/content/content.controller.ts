import { Body, Controller, Delete, Get, Param, Patch, Post, Put, Query } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { AuthUser, CurrentUser, Eid, Perm, RequireModule } from '../common/decorators';
import { BulkPostsDto, CalQuery, ContentSettingsDto, PostDto, UpdatePostDto } from './content.dto';
import { ContentService } from './content.service';

@ApiTags('content')
@RequireModule('content')
@Controller('content')
export class ContentController {
  constructor(private readonly svc: ContentService) {}

  @Get('calendar') @Perm('content.view')
  calendar(@Eid() eid: string, @Query() q: CalQuery) {
    return this.svc.calendar(eid, q.year, q.month);
  }
  @Get('settings') @Perm('content.view')
  settings(@Eid() eid: string) {
    return this.svc.settings(eid);
  }
  @Put('settings') @Perm('content.configure')
  updateSettings(@Eid() eid: string, @CurrentUser() u: AuthUser, @Body() b: ContentSettingsDto) {
    return this.svc.updateSettings(eid, u, b as any);
  }
  @Post('posts') @Perm('content.manage')
  add(@Eid() eid: string, @CurrentUser() u: AuthUser, @Body() b: PostDto) {
    return this.svc.add(eid, u, b);
  }
  @Post('posts/bulk') @Perm('content.manage')
  bulk(@Eid() eid: string, @CurrentUser() u: AuthUser, @Body() b: BulkPostsDto) {
    return this.svc.bulkAdd(eid, u, b.rows);
  }
  @Patch('posts/:id') @Perm('content.manage', 'content.approve')
  update(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string, @Body() b: UpdatePostDto) {
    return this.svc.update(eid, u, id, b);
  }
  @Delete('posts/:id') @Perm('content.manage')
  remove(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string) {
    return this.svc.remove(eid, u, id);
  }
}
