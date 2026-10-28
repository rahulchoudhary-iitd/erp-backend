import serverlessExpress from '@codegenie/serverless-express';
import type { Context } from 'aws-lambda';
import { drainBackground } from './common/background';
import { ContentService } from './content/content.service';
import { ExecInsightsService } from './execution/insights.service';
import { RealtimeService } from './realtime/realtime.service';
import { TimeService } from './timetracking/time.service';
import { createApp } from './create-app';

type App = Awaited<ReturnType<typeof createApp>>;
// PROMISE resolution mode (the default): the handler resolves with the Lambda response
type HttpHandler = (event: unknown, context: Context) => Promise<unknown>;

const TEXTUAL = /^(text\/|application\/(json|xml|javascript|x-www-form-urlencoded)|image\/svg\+xml)/;

// Built once per container and reused by every warm invocation (Mongo connection included).
let ready: Promise<{ app: App; http: HttpHandler }> | undefined;

function boot() {
  ready ??= (async () => {
    const app = await createApp();
    await app.init();
    const http = serverlessExpress({
      app: app.getHttpAdapter().getInstance(),
      // XLSX exports, gzip'd JSON etc. must be base64 encoded for Lambda; only plain text passes through as-is.
      binarySettings: {
        isBinary: ({ headers }: { headers: Record<string, string> }) =>
          !!headers['content-encoding'] || !TEXTUAL.test(String(headers['content-type'] || 'text/plain')),
      },
    }) as unknown as HttpHandler;
    return { app, http };
  })().catch((e) => {
    ready = undefined; // let the next invocation retry instead of caching a failed boot
    throw e;
  });
  return ready;
}

export const handler = async (event: any, context: Context) => {
  context.callbackWaitsForEmptyEventLoop = false;
  const { app, http } = await boot();
  try {
    // EventBridge schedule (template.yaml) replaces the setInterval used on a long-running server
    if (event?.source === 'aws.events' || event?.task === 'content-checks') {
      await app.get(ContentService).runChecks();
      // timers still running from a day that is over pause at that day's last out
      await app.get(TimeService).closeDays();
      // execution approvals waiting longer than the enterprise's reminder days
      await app.get(ExecInsightsService).remind();
      return { ok: true };
    }
    // WebSocket API (template.yaml): connect / disconnect / browser frames
    const ws = event?.requestContext?.eventType as string | undefined;
    if (ws && event.requestContext.connectionId) {
      const rt = app.get(RealtimeService);
      const id = event.requestContext.connectionId as string;
      if (ws === 'CONNECT') return { statusCode: (await rt.connect(id, event.queryStringParameters?.token)) ? 200 : 401 };
      if (ws === 'DISCONNECT') await rt.disconnect(id);
      else await rt.message(id, event.body);
      return { statusCode: 200 };
    }
    return await http(event, context);
  } finally {
    // the container is frozen once we return: finish audit writes, e-mails and event listeners first
    await drainBackground();
  }
};
