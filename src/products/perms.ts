import { AuthUser } from '../common/decorators';

/** The permissions of the Factory products module (see modules.catalog). */
export const PERM = {
  view: 'products.view',
  manage: 'products.manage',
  cost: 'products.view_cost',
  prodViewAll: 'production.view_all',
  prodCreate: 'production.create',
  stockRequest: 'product_stock.request',
  stockApprove: 'product_stock.approve',
  customers: 'customers.manage',
  salesView: 'sales.view',
  salesManage: 'sales.manage',
  dispatch: 'sales.dispatch',
  /** the floor in-charge (an existing Factory inventory permission) */
  incharge: 'inventory.production_incharge',
} as const;

/** everyone who takes part in products: may look up products and variants */
export const ANY_PRODUCTS = [PERM.view, PERM.manage, PERM.cost, PERM.prodViewAll, PERM.prodCreate, PERM.stockRequest, PERM.stockApprove, PERM.salesView, PERM.salesManage, PERM.dispatch, PERM.incharge];
export const ANY_PRODUCTION = [PERM.prodViewAll, PERM.prodCreate, PERM.incharge, PERM.manage];
export const ANY_SALES = [PERM.salesView, PERM.salesManage, PERM.dispatch];
export const ANY_PRODUCT_STOCK = [PERM.view, PERM.stockRequest, PERM.stockApprove, PERM.dispatch, PERM.prodCreate, PERM.incharge];

export const seesCost = (u: AuthUser) => u.permissions.has(PERM.cost);
