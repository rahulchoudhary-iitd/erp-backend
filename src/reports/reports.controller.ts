import { Controller, ForbiddenException, Get, Param, Query, Res } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import type { Response } from 'express';
import { AuthUser, CurrentUser, Eid, Perm, RequireModule } from '../common/decorators';
import { canViewLine } from '../projects/lines';
import { ValuationQuery } from './reports.dto';
import { ReportsService, tableFile } from './reports.service';

/** Purchases, stock, pending receipts and wastage are furniture inventory: only for people who may see the furniture line. */
function furniture(u: AuthUser) {
  if (!canViewLine(u, 'furniture')) throw new ForbiddenException('These reports cover factory inventory - you cannot see the factory line');
}

@ApiTags('reports')
@RequireModule('costing')
@Controller('reports')
export class ReportsController {
  constructor(private readonly svc: ReportsService) {}

  @Get('deliverables/:id/cost') @Perm('reports.cost')
  deliverable(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string) {
    return this.svc.deliverableCost(eid, u, id);
  }
  @Get('projects/:id/cost') @Perm('reports.cost')
  project(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string, @Query('line') line?: string) {
    return this.svc.projectCost(eid, u, id, line || undefined);
  }
  @Get('pending-receipts') @Perm('reports.cost')
  pending(@Eid() eid: string, @CurrentUser() u: AuthUser) {
    furniture(u);
    return this.svc.pendingReceipts(eid);
  }
  @Get('wastage') @Perm('reports.cost')
  wastage(@Eid() eid: string, @CurrentUser() u: AuthUser, @Query('from') from?: string, @Query('to') to?: string) {
    furniture(u);
    return this.svc.wastage(eid, from, to);
  }
  @Get('purchases') @Perm('reports.cost')
  async purchases(@Eid() eid: string, @CurrentUser() u: AuthUser, @Query('from') from: string, @Query('to') to: string, @Query('format') format: 'json' | 'csv' | 'xlsx' = 'json', @Res() res: Response) {
    furniture(u);
    const t = await this.svc.purchases(eid, from, to);
    if (format === 'json') return res.json(t);
    const f = await tableFile(t, format);
    res.setHeader('Content-Type', f.contentType);
    res.setHeader('Content-Disposition', `attachment; filename="${f.filename}"`);
    res.send(f.buffer);
  }
  @Get('daily-progress') @Perm('reports.cost')
  async dailyProgress(@Eid() eid: string, @CurrentUser() u: AuthUser, @Query('date') date: string, @Query('projectId') projectId: string | undefined, @Query('format') format: 'json' | 'csv' | 'xlsx' = 'json', @Res() res: Response) {
    furniture(u);
    if (format === 'json') return res.json(await this.svc.dailyProgress(eid, date, projectId || undefined));
    const f = await tableFile(await this.svc.dailyProgressTable(eid, date, projectId || undefined), format);
    res.setHeader('Content-Type', f.contentType);
    res.setHeader('Content-Disposition', `attachment; filename="${f.filename}"`);
    res.send(f.buffer);
  }
  @Get('vendor-orders') @Perm('reports.cost')
  async vendorOrders(@Eid() eid: string, @CurrentUser() u: AuthUser, @Query('from') from: string, @Query('to') to: string, @Query('format') format: 'json' | 'csv' | 'xlsx' = 'json', @Res() res: Response) {
    furniture(u);
    const t = await this.svc.vendorOrders(eid, from, to);
    if (format === 'json') return res.json(t);
    const f = await tableFile(t, format);
    res.setHeader('Content-Type', f.contentType);
    res.setHeader('Content-Disposition', `attachment; filename="${f.filename}"`);
    res.send(f.buffer);
  }
  @Get('stock-valuation') @Perm('reports.cost')
  async valuation(@Eid() eid: string, @CurrentUser() u: AuthUser, @Query() q: ValuationQuery, @Res() res: Response) {
    furniture(u);
    const format = q.format ?? 'json';
    const t = await this.svc.stockValuation(eid, { ...q, lowOnly: q.lowOnly === 'true', activeOnly: q.activeOnly === 'true' });
    if (format === 'json') return res.json(t);
    const f = await tableFile(t, format);
    res.setHeader('Content-Type', f.contentType);
    res.setHeader('Content-Disposition', `attachment; filename="${f.filename}"`);
    res.send(f.buffer);
  }
}
