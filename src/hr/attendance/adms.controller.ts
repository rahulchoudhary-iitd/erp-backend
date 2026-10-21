import { All, Controller, Get, Post, Query, Req, Res } from '@nestjs/common';
import { SkipThrottle } from '@nestjs/throttler';
import type { Request, Response } from 'express';
import { Public } from '../../common/decorators';
import { IngestService } from './ingest.service';

/**
 * eSSL / ZKTeco "ADMS" (iClock push) endpoint.
 *
 * Point the device's "Cloud Server Setting" at   http://<api-host>:<port>   (path /iclock is implicit).
 * Devices identify themselves with their serial number (SN); a punch is only accepted if that serial is
 * registered to an enterprise. For unregistered devices we answer with an error so the device KEEPS its logs
 * and retries - nothing is lost while the admin is still registering it.
 *
 * Routes exist with and without the legacy ".aspx" suffix used by older firmware.
 */
@Public()
@SkipThrottle()
@Controller('iclock')
export class AdmsController {
  constructor(private readonly ingest: IngestService) {}

  private plain(res: Response, body: string, status = 200) {
    res.status(status).type('text/plain').send(body);
  }

  private ip(req: Request) {
    return (req.headers['x-forwarded-for'] as string)?.split(',')[0]?.trim() || req.ip;
  }

  @Get(['cdata', 'cdata.aspx'])
  async options(@Query() q: Record<string, string>, @Req() req: Request, @Res() res: Response) {
    if (!q.SN) return this.plain(res, 'ERROR: missing SN', 400);
    const info = q.INFO ? this.parseInfo(q.INFO) : undefined;
    return this.plain(res, await this.ingest.deviceOptions(q.SN, this.ip(req), info));
  }

  @Post(['cdata', 'cdata.aspx'])
  async push(@Query() q: Record<string, string>, @Req() req: Request, @Res() res: Response) {
    const serial = q.SN;
    if (!serial) return this.plain(res, 'ERROR: missing SN', 400);
    const body = typeof req.body === 'string' ? req.body : '';
    const table = (q.table || q.Table || 'ATTLOG').toUpperCase();

    if (table === 'ATTLOG') {
      const rows = this.ingest.parseAttLog(body);
      const n = await this.ingest.ingestDevice(serial, rows, q.Stamp, this.ip(req));
      if (n === null) return this.plain(res, 'ERROR: device not registered', 403);
      return this.plain(res, `OK:${n}`);
    }
    // OPERLOG / USERINFO: harvest the enrolled users (PIN + name) so admins can map them; ignore everything else.
    await this.ingest.touchDevice(serial, this.ip(req));
    const users = this.ingest.parseUsers(body);
    if (users.length) await this.ingest.recordDeviceUsers(serial, users);
    return this.plain(res, `OK:${body ? body.split(/\r?\n/).filter(Boolean).length : 0}`);
  }

  @Get(['getrequest', 'getrequest.aspx'])
  async getRequest(@Query() q: Record<string, string>, @Req() req: Request, @Res() res: Response) {
    if (q.SN) await this.ingest.touchDevice(q.SN, this.ip(req), q.INFO ? this.parseInfo(q.INFO) : undefined);
    return this.plain(res, 'OK');
  }

  @All(['devicecmd', 'devicecmd.aspx', 'ping', 'registry'])
  async misc(@Query() q: Record<string, string>, @Req() req: Request, @Res() res: Response) {
    if (q.SN) await this.ingest.touchDevice(q.SN, this.ip(req));
    return this.plain(res, 'OK');
  }

  /** INFO=firmware,userCount,fpCount,logCount,ip,... (order defined by the ADMS spec) */
  private parseInfo(info: string) {
    const [firmware, userCount, fpCount, logCount] = info.split(',');
    const n = (v?: string) => (v && !isNaN(Number(v)) ? Number(v) : undefined);
    return { firmware, userCount: n(userCount), fpCount: n(fpCount), logCount: n(logCount) };
  }
}
