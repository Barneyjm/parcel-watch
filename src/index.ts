import type { Env } from "./config.js";
import { rulesConfig, runtimeConfig } from "./config.js";
import { createSink } from "./alerts/sinks.js";
import { pollOnce } from "./poller.js";
import { createProvider } from "./providers/index.js";
import { ParcelStore } from "./store.js";
import { handleWebhook } from "./webhook/handler.js";

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);

    if (request.method === "GET" && url.pathname === "/health") {
      return Response.json({ ok: true, provider: env.TRACKING_PROVIDER ?? "easypost" });
    }

    if (url.pathname === "/webhooks/printify") {
      if (request.method !== "POST") {
        return new Response("method not allowed", { status: 405 });
      }
      const result = await handleWebhook(request, env, new Date());
      if (result.deferred) ctx.waitUntil(result.deferred());
      return new Response(result.body, { status: result.status });
    }

    return new Response("not found", { status: 404 });
  },

  async scheduled(event: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil(runPoll(env, new Date(event.scheduledTime)));
  },
};

async function runPoll(env: Env, now: Date): Promise<void> {
  const runtime = runtimeConfig(env);
  const report = await pollOnce({
    store: new ParcelStore(env.PARCELS),
    provider: createProvider(env),
    sink: createSink(env, runtime.dryRun),
    rules: rulesConfig(env),
    runtime,
    now,
  });

  console.log(
    JSON.stringify({
      msg: "poll complete",
      at: now.toISOString(),
      dry_run: runtime.dryRun,
      scanned: report.scanned,
      polled: report.polled,
      delivered: report.delivered,
      failures: report.failures,
      alerts: report.alerts.length,
      suppressed: report.suppressed,
      purged: report.purged,
    }),
  );
}
