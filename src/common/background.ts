/**
 * Fire-and-forget work (audit writes, e-mails, event listeners) that must not delay the response.
 * On a long-running server it simply runs; on AWS Lambda the process is frozen as soon as the handler returns,
 * so lambda.ts awaits `drainBackground()` before returning to make sure the work actually completes.
 */
const pending = new Set<Promise<unknown>>();

export function track<T>(p: Promise<T>): Promise<T> {
  pending.add(p);
  p.finally(() => pending.delete(p)).catch(() => undefined);
  return p;
}

export async function drainBackground() {
  while (pending.size) await Promise.allSettled([...pending]);
}

export const onLambda = !!process.env.AWS_LAMBDA_FUNCTION_NAME;
