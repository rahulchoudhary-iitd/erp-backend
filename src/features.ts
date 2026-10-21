/** Feature modules are appended here as they are built; each one is switchable per enterprise via modules.catalog. */
import { HrModule } from './hr/hr.module';

export const FEATURE_MODULES: any[] = [HrModule];
