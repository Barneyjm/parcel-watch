import { describe, expect, it } from "vitest";
import { DEFAULT_RULES_CONFIG, type RuntimeConfig } from "../src/config.js";
import { pollOnce } from "../src/poller.js";
import { FakeProvider, snapshot } from "../src/providers/index.js";
import { ParcelStore } from "../src/store.js";
import { ConsoleSink } from "../src/alerts/sinks.js";
import type { Alert, ParcelRecord, SummaryAlert } from "../src/types.js";
import { newRecord } from "../src/webhook/handler.js";
import { MemoryKV } from "./helpers/kv.js";

const RUNTIME: RuntimeConfig = {
  dryRun: true,
  maxAlertsPerRun: 20,
  deliveredRetentionDays: 7,
  batchSize: 10,
  failureAlertThreshold: 3,
};

class RecordingSink extends ConsoleSink {
  readonly alerts: Alert[] = [];
  readonly summaries: SummaryAlert[] = [];

  override async send(alert: Alert): Promise<void> {
    this.alerts.push(alert);
  }

  override async sendSummary(summary: SummaryAlert): Promise<void> {
    this.summaries.push(summary);
  }
}

function seed(store: ParcelStore, overrides: Partial<ParcelRecord> = {}) {
  const record = newRecord(
    {
      tracking_number: "TBA333038653351",
      carrier_code: "AMAZON",
      printify_order_id: "5a96f649b2439217d070f507",
      shop_id: 815256,
      external_order_id: "3891746205",
      buyer_first_name: "Dana",
      skus: ["6220"],
      shipped_at: "2026-07-23T04:16:00Z",
      last_status: "in_transit",
      ...overrides,
    },
    new Date("2026-07-23T04:20:11Z"),
  );
  return store.put(record).then(() => record);
}

function harness() {
  const kv = new MemoryKV();
  const store = new ParcelStore(kv.asNamespace());
  const provider = new FakeProvider();
  const sink = new RecordingSink();
  const run = (now: string) =>
    pollOnce({ store, provider, sink, rules: DEFAULT_RULES_CONFIG, runtime: RUNTIME, now: new Date(now) });
  return { kv, store, provider, sink, run };
}

describe("poll loop", () => {
  it("merges a snapshot and stays quiet when the parcel is moving", async () => {
    const { store, provider, sink, run } = harness();
    await seed(store);
    provider.set(
      "TBA333038653351",
      snapshot({
        status: "in_transit",
        lastScanAt: "2026-07-27T14:02:00Z",
        lastScanText: "Package has left the carrier facility",
        lastScanLocation: "Hebron, KY, US",
        estDelivery: "2026-07-28T00:00:00Z",
        providerRef: "trk_123",
      }),
    );

    const report = await run("2026-07-28T00:00:00Z");
    expect(report.polled).toBe(1);
    expect(sink.alerts).toHaveLength(0);

    const record = (await store.get("TBA333038653351"))!;
    expect(record.last_scan_at).toBe("2026-07-27T14:02:00.000Z");
    expect(record.last_scan_location).toBe("Hebron, KY, US");
    expect(record.provider_ref).toBe("trk_123");
    expect(record.poll_count).toBe(1);
    expect(record.state).toBe("open");
  });

  it("reuses the stored provider_ref instead of re-registering", async () => {
    const { store, provider, run } = harness();
    await seed(store, { provider_ref: "trk_existing" });
    let seenRef: string | null | undefined;
    provider.fetch = async (_t: string, ref?: string | null) => {
      seenRef = ref;
      return snapshot({ lastScanAt: "2026-07-27T14:02:00Z" });
    };
    await run("2026-07-28T00:00:00Z");
    expect(seenRef).toBe("trk_existing");
  });

  it("fires exactly one stalled_72h across three consecutive polls", async () => {
    const { store, provider, sink, run } = harness();
    await seed(store);
    provider.set(
      "TBA333038653351",
      snapshot({
        lastScanAt: "2026-07-27T14:02:00Z",
        lastScanText: "Package has left the carrier facility",
      }),
    );

    await run("2026-07-30T18:00:00Z");
    await run("2026-07-31T00:00:00Z");
    await run("2026-07-31T06:00:00Z");

    expect(sink.alerts.map((a) => a.ruleId)).toEqual(["stalled_72h"]);
    const record = (await store.get("TBA333038653351"))!;
    expect(record.alerts_sent).toEqual(["stalled_72h"]);
    expect(record.state).toBe("alerted");
  });

  it("escalates to stalled_120h on a later poll", async () => {
    const { provider, store, sink, run } = harness();
    await seed(store);
    provider.set("TBA333038653351", snapshot({ lastScanAt: "2026-07-27T14:02:00Z" }));

    await run("2026-07-30T18:00:00Z");
    await run("2026-08-01T18:00:00Z");

    expect(sink.alerts.map((a) => a.ruleId)).toEqual(["stalled_72h", "stalled_120h"]);
    expect((await store.get("TBA333038653351"))!.alerts_sent).toEqual([
      "stalled_72h",
      "stalled_120h",
    ]);
  });

  it("carries everything the operator needs into the alert payload", async () => {
    const { store, provider, sink, run } = harness();
    await seed(store);
    provider.set(
      "TBA333038653351",
      snapshot({
        lastScanAt: "2026-07-27T14:02:00Z",
        lastScanText: "Package has left the carrier facility",
        lastScanLocation: "Hebron, KY, US",
      }),
    );
    await run("2026-07-30T18:00:00Z");

    const alert = sink.alerts[0]!;
    expect(alert.parcel.external_order_id).toBe("3891746205");
    expect(alert.parcel.buyer_first_name).toBe("Dana");
    expect(alert.parcel.skus).toEqual(["6220"]);
    expect(alert.suggestedAction).toMatch(/carrier page/i);
    expect(Math.round(alert.daysSinceShip!)).toBe(8);
    expect(Math.round(alert.daysSinceLastScan!)).toBe(3);
  });

  it("closes the parcel and stops polling on delivery", async () => {
    const { store, provider, sink, run } = harness();
    await seed(store);
    provider.set("TBA333038653351", snapshot({ status: "delivered", lastScanAt: "2026-07-28T18:02:00Z" }));

    const report = await run("2026-07-28T19:00:00Z");
    expect(report.delivered).toBe(1);
    expect(sink.alerts).toHaveLength(0);

    const record = (await store.get("TBA333038653351"))!;
    expect(record.state).toBe("delivered");
    expect(record.delete_after).toBe("2026-08-04T19:00:00.000Z");

    const second = await run("2026-07-29T00:00:00Z");
    expect(second.polled).toBe(0);
  });

  it("purges records past their deletion timestamp", async () => {
    const { store, run } = harness();
    await seed(store, {
      state: "delivered",
      delivered_at: "2026-07-28T18:02:00Z",
      delete_after: "2026-08-04T18:02:00Z",
    });

    const report = await run("2026-08-05T00:00:00Z");
    expect(report.purged).toBe(1);
    expect(await store.get("TBA333038653351")).toBeNull();
  });

  it("closes a zombie parcel so it stops being polled", async () => {
    const { store, provider, run } = harness();
    await seed(store, { alerts_sent: ["stalled_72h", "stalled_120h"] });
    provider.set("TBA333038653351", snapshot({ lastScanAt: "2026-07-27T14:02:00Z" }));

    await run("2026-09-10T00:00:00Z");
    const record = (await store.get("TBA333038653351"))!;
    expect(record.state).toBe("closed_stale");
    expect(record.alerts_sent).toContain("zombie");

    expect((await run("2026-09-11T00:00:00Z")).polled).toBe(0);
  });

  it("treats a provider failure as a monitoring problem, not a parcel failure", async () => {
    const { store, provider, sink, run } = harness();
    await seed(store);
    provider.set("TBA333038653351", new Error("provider 503"));

    await run("2026-07-24T00:00:00Z");
    await run("2026-07-24T06:00:00Z");
    expect(sink.alerts).toHaveLength(0);
    expect((await store.get("TBA333038653351"))!.consecutive_failures).toBe(2);

    await run("2026-07-24T12:00:00Z");
    expect(sink.alerts.map((a) => a.ruleId)).toEqual(["monitor_failure"]);

    // Still one alert on the fourth straight failure.
    await run("2026-07-24T18:00:00Z");
    expect(sink.alerts).toHaveLength(1);
  });

  it("resets the failure counter and re-arms after a recovery", async () => {
    const { store, provider, sink, run } = harness();
    await seed(store);
    provider.set("TBA333038653351", new Error("provider 503"));
    await run("2026-07-24T00:00:00Z");
    await run("2026-07-24T06:00:00Z");
    await run("2026-07-24T12:00:00Z");
    expect(sink.alerts).toHaveLength(1);

    provider.set("TBA333038653351", snapshot({ lastScanAt: "2026-07-24T13:00:00Z" }));
    await run("2026-07-24T18:00:00Z");
    const recovered = (await store.get("TBA333038653351"))!;
    expect(recovered.consecutive_failures).toBe(0);
    expect(recovered.alerts_sent).not.toContain("monitor_failure");

    provider.set("TBA333038653351", new Error("provider 503 again"));
    await run("2026-07-25T00:00:00Z");
    await run("2026-07-25T06:00:00Z");
    await run("2026-07-25T12:00:00Z");
    expect(sink.alerts.map((a) => a.ruleId)).toEqual(["monitor_failure", "monitor_failure"]);
  });

  it("one bad parcel does not poison the batch", async () => {
    const { store, provider, sink, run } = harness();
    await seed(store, { tracking_number: "GOOD1" });
    await seed(store, { tracking_number: "BAD1" });
    provider.set("BAD1", new Error("provider 500"));
    provider.set("GOOD1", snapshot({ lastScanAt: "2026-07-27T14:02:00Z" }));

    const report = await run("2026-07-30T18:00:00Z");
    expect(report.polled).toBe(2);
    expect(report.failures).toBe(1);
    expect(sink.alerts.map((a) => a.parcel.tracking_number)).toEqual(["GOOD1"]);
  });

  it("sends one summary instead of a flood above the cap", async () => {
    const kv = new MemoryKV();
    const store = new ParcelStore(kv.asNamespace());
    const provider = new FakeProvider();
    const sink = new RecordingSink();

    for (let i = 0; i < 25; i++) {
      const tracking = `TBA${String(i).padStart(6, "0")}`;
      await seed(store, { tracking_number: tracking });
      provider.set(tracking, snapshot({ status: "exception", lastScanAt: "2026-07-27T14:02:00Z" }));
    }

    const report = await pollOnce({
      store,
      provider,
      sink,
      rules: DEFAULT_RULES_CONFIG,
      runtime: RUNTIME,
      now: new Date("2026-07-30T18:00:00Z"),
    });

    expect(report.suppressed).toBe(25);
    expect(sink.alerts).toHaveLength(0);
    expect(sink.summaries).toHaveLength(1);
    expect(sink.summaries[0]!.suppressed).toBe(25);
    expect(sink.summaries[0]!.sample).toHaveLength(5);

    // Dedupe state still persisted, so the next run does not re-alert.
    expect((await store.get("TBA000000"))!.alerts_sent).toEqual(["exception"]);
  });

  it("sends high severity first", async () => {
    const { store, provider, sink, run } = harness();
    await seed(store, { tracking_number: "MEDIUM1" });
    await seed(store, { tracking_number: "HIGH1" });
    provider.set("MEDIUM1", snapshot({ lastScanAt: "2026-07-27T00:00:00Z" }));
    provider.set("HIGH1", snapshot({ status: "exception", lastScanAt: "2026-07-30T00:00:00Z" }));

    await run("2026-07-30T18:00:00Z");
    expect(sink.alerts.map((a) => a.severity)).toEqual(["high", "medium"]);
  });

  it("keeps a scan we already have when the provider returns a blank", async () => {
    const { store, provider, run } = harness();
    await seed(store, { last_scan_at: "2026-07-27T14:02:00Z", last_scan_text: "Left facility" });
    provider.set("TBA333038653351", snapshot({ status: "unknown", lastScanAt: null }));

    await run("2026-07-28T00:00:00Z");
    const record = (await store.get("TBA333038653351"))!;
    expect(record.last_scan_at).toBe("2026-07-27T14:02:00Z");
    expect(record.last_scan_text).toBe("Left facility");
  });

  it("pages through more parcels than one KV list page holds", async () => {
    const { store, provider, run } = harness();
    for (let i = 0; i < 7; i++) {
      const tracking = `PAGED${i}`;
      await seed(store, { tracking_number: tracking });
      provider.set(tracking, snapshot({ lastScanAt: "2026-07-27T14:02:00Z" }));
    }
    const report = await run("2026-07-28T00:00:00Z");
    expect(report.scanned).toBe(7);
    expect(report.polled).toBe(7);
  });
});
