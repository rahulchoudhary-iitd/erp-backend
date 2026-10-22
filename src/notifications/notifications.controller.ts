import { Controller, Get, Param, Post, Query } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { AuthUser, CurrentUser } from '../common/decorators';
import { NotificationsService } from './notifications.service';

@ApiTags('notifications')
@Controller('notifications')
export class NotificationsController {
  constructor(private readonly svc: NotificationsService) {}

  @Get()
  list(@CurrentUser() u: AuthUser, @Query('unread') unread?: string, @Query('page') page?: string, @Query('limit') limit?: string) {
    return this.svc.list(u.sub, { unreadOnly: unread === 'true', page: Number(page) || 1, limit: Number(limit) || 30 });
  }

  /** Cheap endpoint the web app polls (every ~30s) - this is how the app stays "live" without sockets. */
  @Get('unread-count')
  unread(@CurrentUser() u: AuthUser) {
    return this.svc.unreadCount(u.sub);
  }

  @Post('read-all')
  readAll(@CurrentUser() u: AuthUser) {
    return this.svc.markAllRead(u.sub);
  }

  @Post(':id/read')
  read(@CurrentUser() u: AuthUser, @Param('id') id: string) {
    return this.svc.markRead(u.sub, id);
  }
}
