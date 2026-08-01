import { describe, expect, it } from "vitest";
import { plainTextBody, subjectLine, trackingLink } from "../src/alerts/format.js";
import { ConsoleSink, MultiSink, ResendSink, WebhookSink, createSink } from "../src/alerts/sinks.js";
import { SUGGESTED_ACTIONS } from "../src/rules.js";
import type { Alert, AlertSink, ParcelRecord } from "../src/types.js";
import type { Env } from "../src/config.js";
import { newRecord } from "../src/webhook/handler.js";

function parcel(overrides: Partial<ParcelRecord> = {}): ParcelRecord {
  return newRecord(
    {
      tracking_number: "TBA333038653351",
      carrier_code: "AMAZON",
      printify_order_id: "5a96f649b2439217d070f507",
      external_order_id: "3891746205",
      buyer_first_name: "Dana",
      skus: ["6220"],
      shipped_at: "2026-07-23T04:16:00Z",
      last_scan_at: "2026-07-27T14:02:00Z",
      last_scan_text: "Package has left the carrier facility",
      last_scan_location: "Hebron, KY, US",
      last_status: "in_transit",
      ...overrides,
    },
    new Date("2026-07-23T04:20:11Z"),
  );
}

const alert: Alert = {
  ruleId: "stalled_72h",
  severity: "medium",
  parcel: parcel(),
  reason: "No carrier scan for 76.0h (threshold 72h).",
  suggestedAction: SUGGESTED_ACTIONS.stalled_72h,
  daysSinceShip: 7.6,
  daysSinceLastScan: 3.2,
};

describe("alert payload", () => {
  it("carries every field §8 requires", () => {
    const body = plainTextBody(alert);
    for (const fragment of [
      "3891746205",
      "Dana",
      "TBA333038653351",
      "6220",
      "AMAZON",
      "Hebron, KY, US",
      "Package has left the carrier facility",
      "stalled_72h",
      "medium",
      "3.2d",
      "7.6d",
      SUGGESTED_ACTIONS.stalled_72h,
    ]) {
      expect(body).toContain(fragment);
    }
  });

  it("puts the rule, order and tracking number in the subject", () => {
    expect(subjectLine(alert)).toBe(
      "⚠️ stalled_72h — order 3891746205 (Dana) — TBA333038653351",
    );
  });

  it("prefers the tracking URL Printify supplied", () => {
    const p = parcel({ tracking_url: "https://track.amazon.com/tracking/TBA333038653351" });
    expect(trackingLink(p)).toBe("https://track.amazon.com/tracking/TBA333038653351");
  });

  it("falls back to a per-carrier deep link", () => {
    expect(trackingLink(parcel({ tracking_url: null }))).toBe(
      "https://track.amazon.com/tracking/TBA333038653351",
    );
    expect(trackingLink(parcel({ tracking_url: null, carrier_code: "USPS" }))).toContain(
      "tools.usps.com",
    );
  });

  it("degrades readably when enrichment never resolved", () => {
    const body = plainTextBody({
      ...alert,
      parcel: parcel({ external_order_id: null, buyer_first_name: null, skus: [] }),
      daysSinceLastScan: null,
    });
    expect(body).toContain("Etsy order:      unknown");
    expect(body).toContain("printify:5a96f649b2439217d070f507");
    expect(body).not.toContain("undefined");
    expect(body).not.toContain("NaN");
  });

  it("has a suggested action for every rule", () => {
    for (const action of Object.values(SUGGESTED_ACTIONS)) {
      expect(action.length).toBeGreaterThan(20);
    }
  });
});

describe("alert sinks", () => {
  it("posts both text and content so Slack and Discord both work", async () => {
    let body: Record<string, string> | undefined;
    const sink = new WebhookSink("https://hooks.example.com/x", (async (_url, init) => {
      body = JSON.parse(String((init as RequestInit).body));
      return new Response("ok", { status: 200 });
    }) as typeof fetch);

    await sink.send(alert);
    expect(body!.text).toContain("TBA333038653351");
    expect(body!.content).toBe(body!.text);
  });

  it("clips to Discord's 2000 character limit", async () => {
    let body: Record<string, string> | undefined;
    const sink = new WebhookSink("https://hooks.example.com/x", (async (_url, init) => {
      body = JSON.parse(String((init as RequestInit).body));
      return new Response("ok", { status: 200 });
    }) as typeof fetch);

    await sink.send({
      ...alert,
      parcel: parcel({ last_scan_text: "x".repeat(4000) }),
    });
    expect(body!.text!.length).toBeLessThanOrEqual(1900);
    expect(body!.text!.endsWith("...")).toBe(true);
  });

  it("throws on a non-2xx webhook response", async () => {
    const sink = new WebhookSink("https://hooks.example.com/x", (async () =>
      new Response("no", { status: 500 })) as typeof fetch);
    await expect(sink.send(alert)).rejects.toThrow(/500/);
  });

  it("splits a comma-separated recipient list for Resend", async () => {
    let body: Record<string, unknown> | undefined;
    const sink = new ResendSink("re_test", "a@example.com, b@example.com", "bot@example.com", (async (
      _url,
      init,
    ) => {
      body = JSON.parse(String((init as RequestInit).body));
      return new Response("{}", { status: 200 });
    }) as typeof fetch);

    await sink.send(alert);
    expect(body!.to).toEqual(["a@example.com", "b@example.com"]);
    expect(body!.subject).toContain("stalled_72h");
  });

  it("one failing sink does not silence the other", async () => {
    const good = new ConsoleSink();
    const bad: AlertSink = {
      name: "bad",
      send: async () => {
        throw new Error("down");
      },
      sendSummary: async () => {
        throw new Error("down");
      },
    };
    await new MultiSink([bad, good]).send(alert);
    expect(good.sent).toHaveLength(1);
  });

  it("throws only when every sink fails", async () => {
    const bad: AlertSink = {
      name: "bad",
      send: async () => {
        throw new Error("down");
      },
      sendSummary: async () => {
        throw new Error("down");
      },
    };
    await expect(new MultiSink([bad]).send(alert)).rejects.toThrow(/every alert sink failed/);
  });
});

describe("sink selection", () => {
  const base = { PARCELS: {} as KVNamespace } satisfies Partial<Env> as Env;

  it("DRY_RUN short-circuits to console even with a webhook configured", () => {
    expect(createSink({ ...base, ALERT_WEBHOOK_URL: "https://x" }, true).name).toBe("console");
  });

  it("uses the webhook when one is configured", () => {
    expect(createSink({ ...base, ALERT_WEBHOOK_URL: "https://x" }, false).name).toBe("webhook");
  });

  it("fans out when both email and webhook are configured", () => {
    const sink = createSink(
      {
        ...base,
        ALERT_WEBHOOK_URL: "https://x",
        RESEND_API_KEY: "re_test",
        ALERT_EMAIL_TO: "a@example.com",
      },
      false,
    );
    expect(sink.name).toBe("multi");
  });

  it("never throws when nothing is configured — logs instead", () => {
    expect(createSink({ ...base }, false).name).toBe("console");
  });
});
