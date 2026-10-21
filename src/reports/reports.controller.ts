import { Controller, Get, Param, Query, Res } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import type { Response } from 'express';
import { Eid, Perm, RequireModule } from '../common/decorators';
import { ReportsService, tableFile } from './reports.service';

@ApiTags('reports')
@RequireModule('costing')
@Controller('reports')
export class ReportsController {
  constructor(private readonly svc: ReportsService) {}

  @Get('deliverables/:id/cost') @Perm('reports.cost')
  deliverable(@Eid() eid: string, @Param('id') id: string) {
    return this.svc.deliverableCost(eid, id);
  }
  @Get('projects/:id/cost') @Perm('reports.cost')
  project(@Eid() eid: string, @Param('id') id: string) {
    return this.svc.projectCost(eid, id);
  }
  @Get('pending-receipts') @Perm('reports.cost')
  pending(@Eid() eid: string) {
    return this.svc.pendingReceipts(eid);
  }
  @Get('wastage') @Perm('reports.cost')
  wastage(@Eid() eid: string, @Query('from') from?: string, @Query('to') to?: string) {
    return this.svc.wastage(eid, from, to);
  }
  @Get('purchases') @Perm('reports.cost')
  async purchases(@Eid() eid: string, @Query('from') from: string, @Query('to') to: string, @Query('format') format: 'json' | 'csv' | 'xlsx' = 'json', @Res() res: Response) {
    const t = await this.svc.purchases(eid, from, to);
    if (format === 'json') return res.json(t);
    const f = await tableFile(t, format);
    res.setHeader('Content-Type', f.contentType);
    res.setHeader('Content-Disposition', `attachment; filename="${f.filename}"`);
    res.send(f.buffer);
  }
  @Get('stock-valuation') @Perm('reports.cost')
  async valuation(@Eid() eid: string, @Query('format') format: 'json' | 'csv' | 'xlsx' = 'json', @Res() res: Response) {
    const t = await this.svc.stockValuation(eid);
    if (format === 'json') return res.json(t);
    const f = await tableFile(t, format);
    res.setHeader('Content-Type', f.contentType);
    res.setHeader('Content-Disposition', `attachment; filename="${f.filename}"`);
    res.send(f.buffer);
  }
}
