import { Body, Controller, Delete, Get, Param, Post, Put, Query, Req } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { AuthUser, CurrentUser, Eid } from '../common/decorators';
import { PrefsDto, PushSubscriptionDto, PushTestDto } from './notifications.dto';
import { WebPushService } from './push.service';
import { NotificationsService } from './notifications.service';

@ApiTags('notifications')
@Controller('notifications')
export class NotificationsController {
  constructor(private readonly svc: NotificationsService, private readonly push: WebPushService) {}

  // declared before ':id' routes so "preferences" is not taken for an id
  @Get('preferences')
  prefs(@Eid() eid: string, @CurrentUser() u: AuthUser) {
    return this.svc.getPrefs(eid, u.sub, u.modules);
  }
  @Put('preferences')
  savePrefs(@Eid() eid: string, @CurrentUser() u: AuthUser, @Body() b: PrefsDto) {
    return this.svc.savePrefs(eid, u.sub, u.modules, b.channels);
  }
  /** this browser agreed to Web Push */
  @Post('push-subscriptions')
  subscribe(@Eid() eid: string, @CurrentUser() u: AuthUser, @Body() b: PushSubscriptionDto, @Req() req: any) {
    return this.push.subscribe(eid, u.sub, { endpoint: b.endpoint, keys: b.keys }, String(req.headers['user-agent'] ?? '').slice(0, 300), b.replaces);
  }
  /** send a test push to this browser (optionally after a few seconds) and report the push service's answer */
  @Post('push-test')
  pushTest(@Eid() eid: string, @CurrentUser() u: AuthUser, @Body() b: PushTestDto) {
    return this.push.test(eid, u.sub, b.endpoint, b.delaySeconds ?? 0);
  }
  /** signing out (or turning alerts off) stops pushes to this browser */
  @Delete('push-subscriptions')
  unsubscribe(@CurrentUser() u: AuthUser, @Query('endpoint') endpoint: string) {
    return this.push.unsubscribe(u.sub, endpoint);
  }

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
