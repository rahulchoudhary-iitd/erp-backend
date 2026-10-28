import { Body, Controller, Delete, Get, Param, Patch, Post, Put, Query } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { SkipThrottle } from '@nestjs/throttler';
import { AuthUser, CurrentUser, Eid, RequireModule } from '../common/decorators';
import { DirectDto, EditDto, GroupDto, MembersDto, MessagesQuery, MuteDto, ReactDto, RoleDto, SendDto, UpdateGroupDto } from './chat.dto';
import { ChatService } from './chat.service';

/**
 * Everyone in the enterprise can chat with everyone else - no permission is needed, only the module. The read endpoints
 * are polled, so they skip the per-IP rate limit (a whole office often shares one IP).
 */
@ApiTags('chat')
@RequireModule('chat')
@Controller('chat')
export class ChatController {
  constructor(private readonly svc: ChatService) {}

  @Get('people')
  people(@Eid() eid: string, @CurrentUser() u: AuthUser, @Query('q') q?: string) {
    return this.svc.people(eid, u, q);
  }

  @Get('conversations') @SkipThrottle()
  list(@Eid() eid: string, @CurrentUser() u: AuthUser) {
    return this.svc.list(eid, u);
  }
  @Get('unread') @SkipThrottle()
  unread(@Eid() eid: string, @CurrentUser() u: AuthUser) {
    return this.svc.unread(eid, u);
  }
  @Get('search')
  search(@Eid() eid: string, @CurrentUser() u: AuthUser, @Query('q') q: string) {
    return this.svc.search(eid, u, q);
  }
  @Post('direct')
  direct(@Eid() eid: string, @CurrentUser() u: AuthUser, @Body() b: DirectDto) {
    return this.svc.direct(eid, u, b.userId);
  }
  @Post('groups')
  group(@Eid() eid: string, @CurrentUser() u: AuthUser, @Body() b: GroupDto) {
    return this.svc.createGroup(eid, u, b);
  }

  @Get('conversations/:id') @SkipThrottle()
  detail(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string) {
    return this.svc.detail(eid, u, id);
  }
  @Patch('conversations/:id')
  update(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string, @Body() b: UpdateGroupDto) {
    return this.svc.updateGroup(eid, u, id, b);
  }
  @Post('conversations/:id/members')
  addMembers(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string, @Body() b: MembersDto) {
    return this.svc.addMembers(eid, u, id, b.userIds);
  }
  @Delete('conversations/:id/members/:userId')
  removeMember(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string, @Param('userId') userId: string) {
    return this.svc.removeMember(eid, u, id, userId);
  }
  @Put('conversations/:id/members/:userId/role')
  role(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string, @Param('userId') userId: string, @Body() b: RoleDto) {
    return this.svc.setRole(eid, u, id, userId, b.role);
  }
  @Put('conversations/:id/mute')
  mute(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string, @Body() b: MuteDto) {
    return this.svc.mute(eid, u, id, b.muted);
  }
  @Post('conversations/:id/read') @SkipThrottle()
  read(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string) {
    return this.svc.markRead(eid, u, id);
  }

  @Get('conversations/:id/messages') @SkipThrottle()
  messages(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string, @Query() q: MessagesQuery) {
    return this.svc.messages(eid, u, id, q);
  }
  @Post('conversations/:id/messages')
  send(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string, @Body() b: SendDto) {
    return this.svc.send(eid, u, id, b);
  }
  @Patch('messages/:id')
  edit(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string, @Body() b: EditDto) {
    return this.svc.edit(eid, u, id, b.text);
  }
  @Delete('messages/:id')
  remove(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string) {
    return this.svc.remove(eid, u, id);
  }
  @Post('messages/:id/reactions')
  react(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string, @Body() b: ReactDto) {
    return this.svc.react(eid, u, id, b.emoji);
  }
}
