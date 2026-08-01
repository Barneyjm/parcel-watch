import { describe, expect, it } from "vitest";
import {
  CARRIER_MAP,
  EASYPOST_STATUS_MAP,
  EasyPostProvider,
  easypostCarrier,
  latestDetail,
  toSnapshot,
} from "../src/providers/easypost.js";
import { createProvider } from "../src/providers/index.js";
import type { Env } from "../src/config.js";
import { toIso } from "../src/time.js";

const tracker = {
  id: "trk_abc123",
  status: "in_transit",
  status_detail: "arrived_at_facility",
  est_delivery_date: "2026-07-28T00:00:00Z",
  tracking_details: [
    {
      datetime: "2026-07-23T04:16:00Z",
      message: "Shipping label created",
      tracking_location: { city: "Hebron", state: "KY", country: "US", zip: "41048" },
    },
    {
      datetime: "2026-07-27T14:02:00Z",
      message: "Package has left the carrier facility",
      tracking_location: { city: "Hebron", state: "KY", country: "US", zip: null },
    },
  ],
};

describe("easypost adapter", () => {
  it("maps every documented status", () => {
    expect(EASYPOST_STATUS_MAP.delivered).toBe("delivered");
    expect(EASYPOST_STATUS_MAP.return_to_sender).toBe("returned");
    expect(EASYPOST_STATUS_MAP.failure).toBe("exception");
    expect(EASYPOST_STATUS_MAP.cancelled).toBe("exception");
    expect(EASYPOST_STATUS_MAP.error).toBe("unknown");
    // Deliberately not an exception — see the comment in easypost.ts.
    expect(EASYPOST_STATUS_MAP.available_for_pickup).toBe("in_transit");
  });

  it("falls back to unknown for a status the table does not cover", () => {
    expect(toSnapshot({ status: "some_new_status" }).status).toBe("unknown");
    expect(toSnapshot({}).status).toBe("unknown");
  });

  it("resolves Amazon TBA numbers to AmazonShipping", () => {
    expect(easypostCarrier("AMAZON")).toBe("AmazonShipping");
    expect(easypostCarrier("amazon logistics")).toBe("AmazonShipping");
    expect(easypostCarrier("AMZL")).toBe("AmazonShipping");
    expect(CARRIER_MAP.USPS).toBe("USPS");
  });

  it("returns undefined for an unmapped carrier so EasyPost auto-detects", () => {
    expect(easypostCarrier("SOME_REGIONAL_COURIER")).toBeUndefined();
    expect(easypostCarrier(null)).toBeUndefined();
  });

  it("builds a snapshot from the newest scan", () => {
    const snap = toSnapshot(tracker);
    expect(snap.status).toBe("in_transit");
    expect(snap.lastScanAt).toBe("2026-07-27T14:02:00.000Z");
    expect(snap.lastScanText).toBe("Package has left the carrier facility");
    expect(snap.lastScanLocation).toBe("Hebron, KY, US");
    expect(snap.estDelivery).toBe(toIso("2026-07-28T00:00:00Z"));
    expect(snap.providerRef).toBe("trk_abc123");
  });

  it("picks the newest scan even when the feed is out of order", () => {
    const detail = latestDetail([
      { datetime: "2026-07-27T14:02:00Z", message: "newest" },
      { datetime: "2026-07-23T04:16:00Z", message: "oldest" },
    ]);
    expect(detail?.message).toBe("newest");
  });

  it("survives an empty scan history", () => {
    const snap = toSnapshot({ status: "pre_transit", tracking_details: [] });
    expect(snap.status).toBe("pre_transit");
    expect(snap.lastScanAt).toBeNull();
    expect(snap.lastScanLocation).toBeNull();
  });

  it("names the carrier when registering a TBA number", async () => {
    let body: unknown;
    const provider = new EasyPostProvider("ek_test", (async (_url, init) => {
      body = JSON.parse(String((init as RequestInit).body));
      return new Response(JSON.stringify({ id: "trk_new" }), { status: 200 });
    }) as typeof fetch);

    expect(await provider.register("TBA333038653351", "AMAZON")).toBe("trk_new");
    expect(body).toEqual({
      tracker: { tracking_code: "TBA333038653351", carrier: "AmazonShipping" },
    });
  });

  it("fetches by stored ref rather than creating a second billable tracker", async () => {
    const urls: string[] = [];
    const provider = new EasyPostProvider("ek_test", (async (url, init) => {
      urls.push(String(url));
      expect((init as RequestInit).method).toBeUndefined();
      return new Response(JSON.stringify(tracker), { status: 200 });
    }) as typeof fetch);

    const snap = await provider.fetch("TBA333038653351", "trk_abc123");
    expect(urls).toEqual(["https://api.easypost.com/v2/trackers/trk_abc123"]);
    expect(snap.lastScanAt).toBe("2026-07-27T14:02:00.000Z");
  });

  it("looks for an existing tracker before creating one", async () => {
    const urls: string[] = [];
    const provider = new EasyPostProvider("ek_test", (async (url) => {
      urls.push(String(url));
      return new Response(JSON.stringify({ trackers: [tracker] }), { status: 200 });
    }) as typeof fetch);

    await provider.fetch("TBA333038653351");
    expect(urls).toHaveLength(1);
    expect(urls[0]).toContain("/trackers?tracking_code=TBA333038653351");
  });

  it("surfaces an API error rather than a silent empty snapshot", async () => {
    const provider = new EasyPostProvider("ek_test", (async () =>
      new Response("rate limited", { status: 429 })) as typeof fetch);
    await expect(provider.fetch("TBA333038653351", "trk_abc123")).rejects.toThrow(/429/);
  });
});

describe("provider selection", () => {
  const base = { PARCELS: {} as KVNamespace } satisfies Partial<Env> as Env;

  it("defaults to easypost when a key is present", () => {
    expect(createProvider({ ...base, TRACKING_API_KEY: "ek_test" }).name).toBe("easypost");
  });

  it("falls back to the fake provider when the key is missing", () => {
    expect(createProvider({ ...base }).name).toBe("fake");
  });

  it("honours an explicit fake selection", () => {
    expect(createProvider({ ...base, TRACKING_PROVIDER: "fake" }).name).toBe("fake");
  });

  it("throws on an unknown provider rather than silently doing nothing", () => {
    expect(() => createProvider({ ...base, TRACKING_PROVIDER: "aftership" })).toThrow(/Unknown/);
  });
});
