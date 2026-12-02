import { Body, Controller, Delete, ForbiddenException, Get, Param, Patch, Post, Put, Query, Res } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { Response } from 'express';
import { AuthUser, CurrentUser, Eid, Perm, RequireModule } from '../common/decorators';
import { tableFile } from '../reports/reports.service';
import { ExecCatalogService } from './catalog.service';
import { ExecScopeService } from './scope.service';
import { ExecBoqService } from './boq.service';
import { ExecCostService } from './cost.service';
import { P, seesCosts, strip } from './exec-access';
import {
  AdjustImportDto, AdjustStoreDto, AllocateDto, ApproveReturnDto, AssignSiteDto, EligibleQuery, StoreDto, BoqChangeDto, BoqDecisionDto, CostQuery, CreateExecRequestDto, ExecCommentDto, AskStoreDto, AnswerStoreDto, CreatePoDto, CreateReturnDto, DecideDto, DecisionDto, ExecItemDto, ExecSettingsDto,
  ExecVendorDto, GrnDto, ImportExecItemsDto, InvoiceDto, LoanDecisionDto, LoanQtyDto, LoanQuery, PmDecisionDto, PoQuery, ProjectReportQuery, PurchaseQuery, QuoteDto, RangeQuery, ReasonDto, ReceiveDto,
  ReceiveReturnDto, ReqQuery, SaveBoqDto, BoqTemplateDto, BoqChangesQuery, SetVendorDto, StorePurchaseDto, TxnQuery, UpdateExecItemDto, UpdateWoDto, WoDto, WoProgressDto, WoQuery,
} from './execution.dto';
import { ExecAnalysisService } from './analysis.service';
import { ExecInsightsService } from './insights.service';
import { ExecLoansService } from './loans.service';
import { ExecPoService } from './po.service';
import { ExecPurchasingService, ExecReturnsService } from './purchasing.service';
import { ExecReportsService } from './reports.service';
import { ExecRequestsService } from './requests.service';
import { ExecWorkOrdersService } from './work-orders.service';

/** Anyone who takes part in execution can see its documents (prices are stripped where they may not see them). */
const VIEW = [
  P.viewAll, P.request, P.approvePm, P.approveProcurement, 'execution.allocate', P.store, P.procure, 'execution.catalog', 'execution.assign',
  P.boqPrepare, P.boqApprove, P.viewCosts, P.woCreate, P.woApprove, P.woProgress, P.configure,
  'execution.site_supervisor', 'execution.project_manager', 'execution.procurement_manager', 'execution.store_manager', 'execution.stores_manage',
];
/** The jobs, each as "the older blanket permission or the new 'Can be a ...' permission"; the service checks who is assigned. */
const SUPERVISOR = [P.request, 'execution.site_supervisor'];
const PM = [P.approvePm, 'execution.project_manager'];
const PROC = [P.approveProcurement, 'execution.procurement_manager'];
const STORE_HAND = [P.store, 'execution.store_manager'];

@ApiTags('execution')
@RequireModule('execution')
@Controller('execution')
export class ExecutionController {
  constructor(
    private readonly catalog: ExecCatalogService,
    private readonly scope: ExecScopeService,
    private readonly requests: ExecRequestsService,
    private readonly purchasing: ExecPurchasingService,
    private readonly returns: ExecReturnsService,
    private readonly reports: ExecReportsService,
    private readonly boq: ExecBoqService,
    private readonly po: ExecPoService,
    private readonly loans: ExecLoansService,
    private readonly wos: ExecWorkOrdersService,
    private readonly cost: ExecCostService,
    private readonly insights: ExecInsightsService,
    private readonly analysis: ExecAnalysisService,
  ) {}

  /** Stock values only for people who may see costs. */
  private valued<T extends Record<string, any>>(u: AuthUser, rows: T[], valueKey: string, qtyKey: string) {
    return rows.map((r) => (seesCosts(u) ? { ...r, avgCost: r[qtyKey] > 1e-9 ? Math.round(((r[valueKey] ?? 0) / r[qtyKey]) * 10000) / 10000 : 0 } : strip(r, [valueKey], { stores: ['value'] })));
  }

  /** A site's own data (stock, BOQ quantities, reconciliation): the people who have a part in it, and jobs that span sites. */
  private async siteVisible(eid: string, u: AuthUser, projectId: string) {
    if (this.scope.seesAllSites(u)) return;
    if (!(await this.scope.scope(eid, u)).projects.some((p) => String(p) === projectId)) throw new ForbiddenException('This site is not one of yours');
  }

  // ---- items, store, vendors
  @Get('items') @Perm(...VIEW)
  async items(@Eid() eid: string, @CurrentUser() u: AuthUser, @Query('q') q?: string, @Query('lowOnly') low?: string, @Query('includeInactive') inactive?: string) {
    return this.valued(u, await this.catalog.listItems(eid, { q, lowOnly: low === 'true', includeInactive: inactive === 'true' }), 'storeValue', 'storeQty');
  }
  @Post('items') @Perm('execution.catalog')
  itemCreate(@Eid() eid: string, @CurrentUser() u: AuthUser, @Body() b: ExecItemDto) {
    return this.catalog.createItem(eid, u, b);
  }
  @Patch('items/:id') @Perm('execution.catalog')
  itemUpdate(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string, @Body() b: UpdateExecItemDto) {
    return this.catalog.updateItem(eid, u, id, b);
  }
  @Post('items/import') @Perm('execution.catalog')
  itemImport(@Eid() eid: string, @CurrentUser() u: AuthUser, @Body() b: ImportExecItemsDto) {
    return this.catalog.importItems(eid, u, b.rows as any, b.storeId, !!b.preview, b.ignoredColumns ?? []);
  }
  @Post('items/adjust-import') @Perm(...STORE_HAND)
  itemAdjustImport(@Eid() eid: string, @CurrentUser() u: AuthUser, @Body() b: AdjustImportDto) {
    return this.catalog.adjustImport(eid, u, b.rows as any, !!b.preview, b.ignoredColumns ?? []);
  }
  @Post('items/:id/adjust') @Perm(...STORE_HAND)
  itemAdjust(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string, @Body() b: AdjustStoreDto) {
    return this.catalog.adjustStore(eid, u, id, b.delta, b.reason, b.rate, b.storeId);
  }
  @Get('items/:id/holders') @Perm(...VIEW)
  holders(@Eid() eid: string, @Param('id') id: string, @Query('except') except?: string) {
    return this.catalog.whoHolds(eid, id, except);
  }
  @Get('vendors') @Perm(...VIEW)
  vendors(@Eid() eid: string) {
    return this.catalog.listVendors(eid);
  }
  @Post('vendors') @Perm('execution.catalog', 'execution.procure')
  vendorCreate(@Eid() eid: string, @Body() b: ExecVendorDto) {
    return this.catalog.createVendor(eid, b);
  }
  @Put('vendors/:id') @Perm('execution.catalog', 'execution.procure')
  vendorUpdate(@Eid() eid: string, @Param('id') id: string, @Body() b: ExecVendorDto) {
    return this.catalog.updateVendor(eid, id, b);
  }

  // ---- stores
  @Get('stores') @Perm(...VIEW)
  stores(@Eid() eid: string, @CurrentUser() u: AuthUser) {
    return this.catalog.listStores(eid, u, seesCosts(u));
  }
  @Post('stores') @Perm('execution.stores_manage')
  storeCreate(@Eid() eid: string, @CurrentUser() u: AuthUser, @Body() b: StoreDto) {
    return this.catalog.saveStore(eid, u, null, b);
  }
  @Patch('stores/:id') @Perm('execution.stores_manage', 'execution.assign')
  storeUpdate(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string, @Body() b: StoreDto) {
    return this.catalog.saveStore(eid, u, id, b);
  }
  @Get('stores/:id/stock') @Perm(...VIEW)
  storeStock(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string) {
    return this.catalog.stockInStore(eid, id, seesCosts(u));
  }
  /** what every open store holds of the given items and how much is still free - for deciding where to serve a line from */
  @Get('availability') @Perm(...VIEW)
  availability(@Eid() eid: string, @Query('itemIds') ids?: string) {
    return this.requests.availability(eid, (ids ?? '').split(',').filter((x) => /^[0-9a-f]{24}$/i.test(x)).slice(0, 200));
  }
  /** people who can be put in a site / store role (they carry the matching "Can be a ..." permission) */
  @Get('eligible') @Perm('execution.assign', 'execution.stores_manage')
  eligible(@Eid() eid: string, @Query() q: EligibleQuery) {
    return this.scope.eligible(eid, q.role);
  }

  // ---- sites
  @Get('sites') @Perm(...VIEW)
  sites(@Eid() eid: string, @CurrentUser() u: AuthUser, @Query('mine') mine?: string) {
    return this.catalog.listSites(eid, u, mine === 'true');
  }
  @Put('sites/:projectId/assignment') @Perm('execution.assign')
  assign(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('projectId') projectId: string, @Body() b: AssignSiteDto) {
    return this.catalog.assignSite(eid, u, projectId, b);
  }
  @Get('sites/:projectId/stock') @Perm(...VIEW)
  async siteStock(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('projectId') projectId: string) {
    await this.siteVisible(eid, u, projectId);
    return this.valued(u, await this.catalog.stockAtSite(eid, projectId), 'value', 'qty');
  }

  // ---- settings
  @Get('settings') @Perm(...VIEW)
  settings(@Eid() eid: string) {
    return this.boq.settings(eid);
  }
  @Put('settings') @Perm(P.configure)
  saveSettings(@Eid() eid: string, @CurrentUser() u: AuthUser, @Body() b: ExecSettingsDto) {
    return this.boq.saveSettings(eid, u, b);
  }

  // ---- BOQ (quantities for everyone in execution, prices only with permission)
  @Get('sites/:projectId/boq') @Perm(...VIEW)
  async boqGet(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('projectId') projectId: string) {
    await this.siteVisible(eid, u, projectId);
    return this.boq.get(eid, u, projectId);
  }
  @Put('sites/:projectId/boq') @Perm(P.boqPrepare)
  boqSave(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('projectId') projectId: string, @Body() b: SaveBoqDto) {
    return this.boq.saveDraft(eid, u, projectId, b);
  }
  @Post('sites/:projectId/boq/submit') @Perm(P.boqPrepare)
  boqSubmit(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('projectId') projectId: string) {
    return this.boq.submit(eid, u, projectId);
  }
  @Post('sites/:projectId/boq/decision') @Perm(P.boqApprove)
  boqDecide(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('projectId') projectId: string, @Body() b: BoqDecisionDto) {
    return this.boq.decide(eid, u, projectId, b.approve, b.reason);
  }
  @Get('boq-templates') @Perm(P.boqPrepare)
  templates(@Eid() eid: string) {
    return this.boq.listTemplates(eid);
  }
  @Get('boq-templates/:id') @Perm(P.boqPrepare)
  template(@Eid() eid: string, @Param('id') id: string) {
    return this.boq.getTemplate(eid, id);
  }
  @Post('boq-templates') @Perm(P.boqPrepare)
  templateCreate(@Eid() eid: string, @CurrentUser() u: AuthUser, @Body() b: BoqTemplateDto) {
    return this.boq.createTemplate(eid, u, b);
  }
  @Delete('boq-templates/:id') @Perm(P.boqPrepare)
  templateDelete(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string) {
    return this.boq.deleteTemplate(eid, u, id);
  }
  /** Change requests across sites: people who see every site get all of them, the others those of their own sites. */
  @Get('boq-changes') @Perm(...VIEW)
  async boqChangesAll(@Eid() eid: string, @CurrentUser() u: AuthUser, @Query() q: BoqChangesQuery) {
    return this.boq.listAllChanges(eid, u, q, this.scope.seesAllSites(u) ? undefined : (await this.scope.scope(eid, u)).projects);
  }
  @Get('sites/:projectId/boq/changes') @Perm(...VIEW)
  async boqChanges(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('projectId') projectId: string) {
    await this.siteVisible(eid, u, projectId);
    return this.boq.listChanges(eid, u, projectId);
  }
  @Post('sites/:projectId/boq/changes') @Perm(P.boqPrepare)
  boqChangeCreate(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('projectId') projectId: string, @Body() b: BoqChangeDto) {
    return this.boq.requestChange(eid, u, projectId, b);
  }
  @Post('boq-changes/:id/decision') @Perm(P.boqApprove)
  boqChangeDecide(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string, @Body() b: BoqDecisionDto) {
    return this.boq.decideChange(eid, u, id, b.approve, b.reason);
  }
  @Post('boq-changes/:id/cancel') @Perm(P.boqPrepare)
  boqChangeCancel(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string) {
    return this.boq.cancelChange(eid, u, id);
  }

  // ---- project cost (real cost, committed, budget) - cost viewers only
  @Get('sites/:projectId/cost') @Perm(P.viewCosts)
  projectCost(@Eid() eid: string, @Param('projectId') projectId: string) {
    return this.insights.projectCost(eid, projectId);
  }
  /** BOQ against actuals from every angle: lines, rates, sources, categories, months, estimate at completion */
  @Get('analysis') @Perm(P.viewCosts)
  boqPortfolio(@Eid() eid: string) {
    return this.analysis.portfolio(eid);
  }
  @Get('sites/:projectId/analysis') @Perm(P.viewCosts)
  boqAnalysis(@Eid() eid: string, @Param('projectId') projectId: string) {
    return this.analysis.analysis(eid, projectId);
  }
  @Get('sites/:projectId/cost/entries') @Perm(P.viewCosts)
  costEntries(@Eid() eid: string, @Param('projectId') projectId: string, @Query() q: CostQuery) {
    return this.cost.list(eid, projectId, q);
  }
  @Get('sites/:projectId/reconciliation') @Perm(...VIEW)
  async reconciliation(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('projectId') projectId: string, @Query() q: ProjectReportQuery, @Res() res: Response) {
    await this.siteVisible(eid, u, projectId);
    const data = await this.insights.reconciliation(eid, u, projectId);
    return q.format && q.format !== 'json' ? this.send(res, this.insights.reconciliationTable(data, seesCosts(u)), q.format) : res.json(data);
  }

  // ---- requests
  @Get('requests') @Perm(...VIEW)
  requestList(@Eid() eid: string, @CurrentUser() u: AuthUser, @Query() q: ReqQuery) {
    return this.requests.list(eid, u, q);
  }
  @Post('requests') @Perm(...SUPERVISOR)
  requestCreate(@Eid() eid: string, @CurrentUser() u: AuthUser, @Body() b: CreateExecRequestDto) {
    return this.requests.create(eid, u, b as any);
  }
  @Get('requests/:id') @Perm(...VIEW)
  requestOne(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string) {
    return this.requests.detail(eid, u, id);
  }
  @Get('requests/:id/comments') @Perm(...VIEW)
  requestComments(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string) {
    return this.requests.comments(eid, u, id);
  }
  @Post('requests/:id/comments') @Perm(...VIEW)
  requestComment(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string, @Body() b: ExecCommentDto) {
    return this.requests.addComment(eid, u, id, b.body, b.parentId);
  }
  // ---- store availability: procurement asks a store, the store's manager answers
  @Get('requests/:id/store-queries') @Perm(...VIEW)
  requestStoreQueries(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string) {
    return this.requests.storeQueries(eid, u, id);
  }
  @Post('requests/:id/lines/:lineId/ask-store') @Perm(...PROC)
  requestAskStore(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string, @Param('lineId') lineId: string, @Body() b: AskStoreDto) {
    return this.requests.askStore(eid, u, id, lineId, b.storeId, b.note);
  }
  @Post('requests/:id/store-queries/:queryId/answer') @Perm(...STORE_HAND)
  requestAnswerStore(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string, @Param('queryId') queryId: string, @Body() b: AnswerStoreDto) {
    return this.requests.answerStore(eid, u, id, queryId, b);
  }
  @Post('requests/:id/lines/:lineId/cancel') @Perm(...SUPERVISOR)
  lineCancel(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string, @Param('lineId') lineId: string) {
    return this.requests.cancelLine(eid, u, id, lineId);
  }
  /** level 1: the site's project manager */
  @Post('requests/:id/pm-decision') @Perm(...PM)
  pmDecide(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string, @Body() b: PmDecisionDto) {
    return this.requests.pmDecide(eid, u, id, b.decisions);
  }
  /** level 2: procurement rejects, or approves by allocating */
  @Post('requests/:id/lines/:lineId/reject') @Perm(...PROC)
  lineReject(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string, @Param('lineId') lineId: string, @Body() b: ReasonDto) {
    return this.requests.rejectLine(eid, u, id, lineId, b.reason);
  }
  @Post('requests/:id/lines/:lineId/allocate') @Perm(...PROC)
  lineAllocate(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string, @Param('lineId') lineId: string, @Body() b: AllocateDto) {
    return this.requests.allocate(eid, u, id, lineId, b);
  }
  @Post('requests/:id/lines/:lineId/short-close') @Perm(...PROC)
  lineShortClose(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string, @Param('lineId') lineId: string, @Body() b: ReasonDto) {
    return this.requests.shortClose(eid, u, id, lineId, b.reason);
  }
  @Post('requests/:id/lines/:lineId/receive') @Perm(...SUPERVISOR)
  lineReceive(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string, @Param('lineId') lineId: string, @Body() b: ReceiveDto) {
    return this.requests.receive(eid, u, id, lineId, b);
  }

  // ---- site-to-site transfers: the providing site's project manager approves
  @Get('transfers/awaiting') @Perm(...PM)
  transfersAwaiting(@Eid() eid: string, @CurrentUser() u: AuthUser) {
    return this.requests.transferQueue(eid, u);
  }
  @Post('transfers/:id/decision') @Perm(...PM)
  transferDecide(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string, @Body() b: DecisionDto) {
    return this.requests.decideTransfer(eid, u, id, b.approve, b.note);
  }

  // ---- loans between sites
  @Get('loans') @Perm(...VIEW)
  loanList(@Eid() eid: string, @CurrentUser() u: AuthUser, @Query() q: LoanQuery) {
    return this.loans.list(eid, u, q);
  }
  @Post('loans/:id/send-back') @Perm(...SUPERVISOR)
  loanSendBack(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string, @Body() b: LoanQtyDto) {
    return this.loans.sendBack(eid, u, id, b.qty, b.note);
  }
  @Post('loans/:id/receive-back') @Perm(...SUPERVISOR)
  loanReceiveBack(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string, @Body() b: LoanQtyDto) {
    return this.loans.receiveBack(eid, u, id, b.qty);
  }
  @Post('loans/:id/permanent') @Perm(...SUPERVISOR, ...PM, ...PROC)
  loanPermanent(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string, @Body() b: LoanQtyDto) {
    return this.loans.requestPermanent(eid, u, id, b.qty, b.note);
  }
  @Post('loans/:id/permanent/decision') @Perm(...PM, ...PROC)
  loanPermanentDecide(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string, @Body() b: LoanDecisionDto) {
    return this.loans.decidePermanent(eid, u, id, b.as, b.approve, b.note);
  }

  // ---- purchase orders
  @Get('pos') @Perm(...VIEW)
  poList(@Eid() eid: string, @CurrentUser() u: AuthUser, @Query() q: PoQuery) {
    return this.po.list(eid, u, q);
  }
  @Post('pos') @Perm(P.procure)
  poCreate(@Eid() eid: string, @CurrentUser() u: AuthUser, @Body() b: CreatePoDto) {
    return this.po.createForStore(eid, u, b);
  }
  @Get('pos/:id') @Perm(...VIEW)
  poOne(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string) {
    return this.po.detail(eid, u, id);
  }
  @Post('pos/:id/decision') @Perm(...PROC)
  poDecide(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string, @Body() b: BoqDecisionDto) {
    return this.po.decide(eid, u, id, b.approve, b.reason);
  }
  @Post('pos/:id/receive') @Perm(...STORE_HAND)
  poReceive(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string, @Body() b: GrnDto) {
    return this.po.receiveAtStore(eid, u, id, b);
  }
  @Post('pos/:id/lines/:lineId/close') @Perm(P.procure, ...PROC)
  poCloseLine(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string, @Param('lineId') lineId: string, @Body() b: ReasonDto) {
    return this.po.closeLine(eid, u, id, lineId, b.reason);
  }
  @Post('pos/:id/cancel') @Perm(P.procure, ...PROC)
  poCancel(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string, @Body() b: ReasonDto) {
    return this.po.cancel(eid, u, id, b.reason);
  }
  @Post('pos/:id/attachments') @Perm(P.procure, ...STORE_HAND, ...PROC)
  poAttach(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string, @Body() b: InvoiceDto) {
    return this.po.attach(eid, u, id, b);
  }
  @Get('items/:id/price-history') @Perm(P.procure, ...PROC, P.viewCosts)
  priceHistory(@Eid() eid: string, @Param('id') id: string) {
    return this.po.priceHistory(eid, id);
  }

  // ---- work orders
  @Get('work-orders') @Perm(...VIEW)
  woList(@Eid() eid: string, @CurrentUser() u: AuthUser, @Query() q: WoQuery) {
    return this.wos.list(eid, u, q);
  }
  @Post('work-orders') @Perm(P.woCreate)
  woCreate(@Eid() eid: string, @CurrentUser() u: AuthUser, @Body() b: WoDto) {
    return this.wos.create(eid, u, b);
  }
  @Get('work-orders/:id') @Perm(...VIEW)
  woOne(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string) {
    return this.wos.detail(eid, u, id);
  }
  @Patch('work-orders/:id') @Perm(P.woCreate)
  woUpdate(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string, @Body() b: UpdateWoDto) {
    return this.wos.update(eid, u, id, b);
  }
  @Post('work-orders/:id/decision') @Perm(P.woApprove)
  woDecide(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string, @Body() b: BoqDecisionDto) {
    return this.wos.decide(eid, u, id, b.approve, b.reason);
  }
  @Post('work-orders/:id/progress') @Perm(P.woProgress, P.woCreate)
  woProgress(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string, @Body() b: WoProgressDto) {
    return this.wos.progress(eid, u, id, b);
  }
  @Post('work-orders/:id/complete') @Perm(P.woCreate, P.woApprove)
  woComplete(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string, @Body() b: ReasonDto) {
    return this.wos.complete(eid, u, id, b.reason);
  }
  @Post('work-orders/:id/cancel') @Perm(P.woCreate, P.woApprove)
  woCancel(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string, @Body() b: ReasonDto) {
    return this.wos.cancel(eid, u, id, b.reason);
  }
  @Post('work-orders/:id/attachments') @Perm(P.woCreate, P.woApprove)
  woAttach(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string, @Body() b: InvoiceDto) {
    return this.wos.attach(eid, u, id, b);
  }

  // ---- stock transactions (central store and sites)
  @Get('transactions') @Perm(...VIEW)
  transactions(@Eid() eid: string, @CurrentUser() u: AuthUser, @Query() q: TxnQuery) {
    return this.catalog.transactions(eid, u, q);
  }

  // ---- dispatch queues
  @Get('dispatches') @Perm(...SUPERVISOR, ...STORE_HAND)
  dispatches(@Eid() eid: string, @CurrentUser() u: AuthUser) {
    return this.requests.dispatchQueue(eid, u);
  }
  @Get('incoming') @Perm(...SUPERVISOR)
  incoming(@Eid() eid: string, @CurrentUser() u: AuthUser) {
    return this.requests.incoming(eid, u);
  }
  @Post('dispatches/:id/dispatch') @Perm(...SUPERVISOR, ...STORE_HAND)
  dispatch(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string) {
    return this.requests.dispatch(eid, u, id);
  }

  // ---- purchases
  @Get('purchases') @Perm('execution.procure', 'execution.allocate', ...PROC, ...STORE_HAND, 'execution.view_all')
  purchaseList(@Eid() eid: string, @Query() q: PurchaseQuery) {
    return this.purchasing.list(eid, q);
  }
  @Post('purchases') @Perm('execution.procure')
  purchaseCreate(@Eid() eid: string, @CurrentUser() u: AuthUser, @Body() b: StorePurchaseDto) {
    return this.purchasing.createForStore(eid, u, b);
  }
  @Post('purchases/:id/quotes') @Perm('execution.procure')
  purchaseQuote(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string, @Body() b: QuoteDto) {
    return this.purchasing.addQuote(eid, u, id, b);
  }
  @Get('purchases/:id') @Perm('execution.procure', 'execution.allocate', ...PROC, ...STORE_HAND, 'execution.view_all')
  purchaseOne(@Eid() eid: string, @Param('id') id: string) {
    return this.purchasing.detail(eid, id);
  }
  @Put('purchases/:id/vendor') @Perm('execution.procure', 'execution.allocate', ...PROC)
  purchaseVendor(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string, @Body() b: SetVendorDto) {
    return this.purchasing.setVendor(eid, u, id, b.vendorId);
  }
  @Post('purchases/:id/decision') @Perm(...PROC, 'execution.allocate')
  purchaseDecide(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string, @Body() b: DecideDto) {
    return this.purchasing.decide(eid, u, id, b.approve);
  }
  @Post('purchases/:id/receive') @Perm(...STORE_HAND)
  purchaseReceive(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string) {
    return this.purchasing.markReceived(eid, u, id);
  }
  @Post('purchases/:id/invoices') @Perm('execution.procure', ...STORE_HAND)
  purchaseInvoice(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string, @Body() b: InvoiceDto) {
    return this.purchasing.attachInvoice(eid, u, id, b);
  }

  // ---- returns
  @Get('returns') @Perm(...VIEW)
  returnList(@Eid() eid: string, @CurrentUser() u: AuthUser, @Query('status') status?: string, @Query('projectId') projectId?: string) {
    return this.returns.list(eid, u, { status, projectId });
  }
  @Get('returns/:id') @Perm(...VIEW)
  returnOne(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string) {
    return this.returns.detail(eid, u, id);
  }
  @Post('returns') @Perm(...SUPERVISOR)
  returnCreate(@Eid() eid: string, @CurrentUser() u: AuthUser, @Body() b: CreateReturnDto) {
    return this.returns.create(eid, u, b);
  }
  @Post('returns/:id/cancel') @Perm(...SUPERVISOR)
  returnCancel(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string) {
    return this.returns.cancel(eid, u, id);
  }
  @Post('returns/:id/approve') @Perm('execution.allocate', ...PROC)
  returnApprove(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string, @Body() b: ApproveReturnDto) {
    return this.returns.approve(eid, u, id, b.toVendor, b.storeId);
  }
  @Post('returns/:id/reject') @Perm('execution.allocate', ...PROC)
  returnReject(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string) {
    return this.returns.reject(eid, u, id);
  }
  @Post('returns/:id/receive') @Perm(...STORE_HAND, 'execution.procure', ...PROC)
  returnReceive(@Eid() eid: string, @CurrentUser() u: AuthUser, @Param('id') id: string, @Body() b: ReceiveReturnDto) {
    return this.returns.receive(eid, u, id, b.qty);
  }

  // ---- reports
  @Get('reports/purchases') @Perm('execution.reports')
  async purchaseReport(@Eid() eid: string, @Query() q: RangeQuery, @Res() res: Response) {
    return this.send(res, await this.reports.purchaseReport(eid, q.from, q.to), q.format);
  }
  @Get('reports/pending') @Perm('execution.reports')
  async pendingReport(@Eid() eid: string, @Query() q: RangeQuery, @Res() res: Response) {
    return this.send(res, await this.reports.pendingReport(eid), q.format);
  }
  /** everything not yet delivered, stage by stage */
  @Get('reports/undelivered') @Perm(...VIEW)
  async undelivered(@Eid() eid: string, @CurrentUser() u: AuthUser, @Query() q: ProjectReportQuery, @Res() res: Response) {
    const data = await this.insights.pipeline(eid, u, q);
    return q.format && q.format !== 'json' ? this.send(res, this.insights.pipelineTable(data, seesCosts(u)), q.format) : res.json(data);
  }

  private async send(res: Response, t: any, format: 'json' | 'csv' | 'xlsx' = 'json') {
    if (format === 'json') return res.json(t);
    const f = await tableFile(t, format);
    res.setHeader('Content-Type', f.contentType);
    res.setHeader('Content-Disposition', `attachment; filename="${f.filename}"`);
    return res.send(f.buffer);
  }
}
