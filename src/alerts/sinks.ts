import type { Env } from "../config.js";
import type { Alert, AlertSink, SummaryAlert } from "../types.js";
import { htmlBody, plainTextBody, subjectLine, summaryText, trackingLink } from "./format.js";

/**
 * Slack or Discord incoming webhook. Both accept `{ content }` / `{ text }`,
 * so one sink covers the pair — send both keys and let the receiver pick.
 */
export class WebhookSink implements AlertSink {
  readonly name = "webhook";

  constructor(
    private readonly url: string,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  private async post(text: string): Promise<void> {
    // Discord truncates at 2000 characters and rejects anything longer.
    const clipped = text.length > 1900 ? `${text.slice(0, 1897)}...` : text;
    const res = await this.fetchImpl(this.url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: clipped, content: clipped }),
    });
    if (!res.ok) {
      throw new Error(`Alert webhook -> ${res.status} ${await res.text().catch(() => "")}`);
    }
  }

  async send(alert: Alert): Promise<void> {
    await this.post(`${plainTextBody(alert)}\n\n<${trackingLink(alert.parcel)}>`);
  }

  async sendSummary(summary: SummaryAlert): Promise<void> {
    await this.post(summaryText(summary));
  }
}

/** Resend. MailChannels' free Workers integration ended in 2024. §8 */
export class ResendSink implements AlertSink {
  readonly name = "resend";

  constructor(
    private readonly apiKey: string,
    private readonly to: string,
    private readonly from: string,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  private async post(subject: string, text: string, html: string): Promise<void> {
    const res = await this.fetchImpl("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${this.apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        from: this.from,
        to: this.to.split(",").map((s) => s.trim()).filter(Boolean),
        subject,
        text,
        html,
      }),
    });
    if (!res.ok) {
      throw new Error(`Resend -> ${res.status} ${await res.text().catch(() => "")}`);
    }
  }

  async send(alert: Alert): Promise<void> {
    await this.post(subjectLine(alert), plainTextBody(alert), htmlBody(alert));
  }

  async sendSummary(summary: SummaryAlert): Promise<void> {
    const text = summaryText(summary);
    await this.post(
      `🚨 parcel-watch: ${summary.suppressed} alerts suppressed`,
      text,
      `<pre>${text}</pre>`,
    );
  }
}

/** DRY_RUN=true, or no sink configured: log and send nothing. §10 */
export class ConsoleSink implements AlertSink {
  readonly name = "console";
  readonly sent: (Alert | SummaryAlert)[] = [];

  async send(alert: Alert): Promise<void> {
    this.sent.push(alert);
    console.log(`[DRY_RUN alert]\n${plainTextBody(alert)}`);
  }

  async sendSummary(summary: SummaryAlert): Promise<void> {
    this.sent.push(summary);
    console.log(`[DRY_RUN summary]\n${summaryText(summary)}`);
  }
}

/** Fans out to every configured sink; one failing sink must not silence the others. */
export class MultiSink implements AlertSink {
  readonly name = "multi";

  constructor(private readonly sinks: AlertSink[]) {}

  private async fanOut(fn: (sink: AlertSink) => Promise<void>): Promise<void> {
    const results = await Promise.allSettled(this.sinks.map(fn));
    const failures = results.filter((r) => r.status === "rejected");
    for (const failure of failures) {
      console.error("alert sink failed", (failure as PromiseRejectedResult).reason);
    }
    if (failures.length === this.sinks.length && this.sinks.length > 0) {
      throw new Error("every alert sink failed");
    }
  }

  send(alert: Alert): Promise<void> {
    return this.fanOut((sink) => sink.send(alert));
  }

  sendSummary(summary: SummaryAlert): Promise<void> {
    return this.fanOut((sink) => sink.sendSummary(summary));
  }
}

export function createSink(env: Env, dryRun: boolean): AlertSink {
  if (dryRun) return new ConsoleSink();

  const sinks: AlertSink[] = [];
  if (env.ALERT_WEBHOOK_URL) sinks.push(new WebhookSink(env.ALERT_WEBHOOK_URL));
  if (env.RESEND_API_KEY && env.ALERT_EMAIL_TO) {
    sinks.push(
      new ResendSink(
        env.RESEND_API_KEY,
        env.ALERT_EMAIL_TO,
        env.ALERT_EMAIL_FROM || "parcel-watch@localhost",
      ),
    );
  }

  if (sinks.length === 0) {
    console.warn("no alert sink configured; falling back to console output");
    return new ConsoleSink();
  }
  return sinks.length === 1 ? sinks[0]! : new MultiSink(sinks);
}
