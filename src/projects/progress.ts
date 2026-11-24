import { r2 } from '../common/utils/num';

type ProgressFields = { statusCategory?: string; progressDone?: number | null; progressTotal?: number | null; weight?: number | null };

/**
 * A deliverable's progress, 0-100: done counts as 100; otherwise the manual "m of n" when it has one; otherwise 0.
 * Cancelled deliverables have none - they are left out of their project's progress (null).
 */
export function deliverablePct(d: ProgressFields): number | null {
  if (d.statusCategory === 'cancelled') return null;
  if (d.statusCategory === 'done') return 100;
  if (d.progressTotal && d.progressTotal > 0) return r2(Math.min(100, Math.max(0, ((d.progressDone ?? 0) / d.progressTotal) * 100)));
  return 0;
}

/** Relative weight (1 unless set); only the ratios between a project's deliverables matter. */
export const weightOf = (d: ProgressFields) => (d.weight && d.weight > 0 ? d.weight : 1);

/** A project's progress: the weighted average of its deliverables' progress, cancelled ones left out. */
export function projectPct(ds: ProgressFields[]) {
  let w = 0, wp = 0;
  for (const d of ds) {
    const pct = deliverablePct(d);
    if (pct === null) continue;
    w += weightOf(d);
    wp += weightOf(d) * pct;
  }
  return w ? Math.round(wp / w) : 0;
}

/** The same weighted progress as a MongoDB expression, for aggregations over many projects' deliverables. */
export const PCT_EXPR = {
  $cond: [{ $eq: ['$statusCategory', 'done'] }, 100, { $cond: [{ $gt: [{ $ifNull: ['$progressTotal', 0] }, 0] }, { $min: [100, { $multiply: [{ $divide: [{ $ifNull: ['$progressDone', 0] }, '$progressTotal'] }, 100] }] }, 0] }],
};
export const WEIGHT_EXPR = { $cond: [{ $gt: [{ $ifNull: ['$weight', 0] }, 0] }, '$weight', 1] };
