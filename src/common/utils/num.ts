/** Quantities and money are stored as JS numbers rounded to 4 dp (no float drift in sums). */
export const r4 = (n: number) => Math.round((n + Number.EPSILON) * 10000) / 10000;
export const r2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;
export const clamp = (n: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, n));
