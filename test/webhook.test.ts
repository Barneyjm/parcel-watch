import { describe, expect, it } from "vitest";
import type { Env } from "../src/config.js";
import { ParcelStore } from "../src/store.js";
import { handleEvent, handleWebhook } from "../src/webhook/handler.js";
import { signBody } from "../src/webhook/verify.js";
import { MemoryKV } from "./helpers/kv.js";
import {
  printifyOrder,
  secondParcelCreated,
  shipmentCreated,
  shipmentDelivered,
} from "./fixtures/webhooks.js";

const SECRET = "7afa37fd47d7a52ea644382e04962a83c16aef62";
const NOW = new Date("2026-07-23T04:20:11Z");

function setup(overrides: Partial<Env> = {}) {
  const kv = new MemoryKV();
  const env: Env = {
    PARCELS: kv.asNamespace(),
    PRINTIFY_WEBHOOK_SECRET: SECRET,
    ...overrides,
  };
  return { kv, env, store: new ParcelStore(kv.asNamespace()) };
}

function request(body: unknown, signature: string | null) {
  const raw = JSON.stringify(body);
  const headers = new Headers({ "Content-Type": "application/json" });
  if (signature !== null) headers.set("X-Pfy-Signature", signature);
  return new Request("https://example.com/webhooks/printify", {
    method: "POST",
    headers,
    body: raw,
  });
}

describe("webhook ingest", () => {
  it("writes an open parcel on order:shipment:created", async () => {
    const { env, store } = setup();
    const result = await handleEvent(shipmentCreated, env, NOW);
    expect(result.status).toBe(200);

    const record = await store.get("TBA333038653351");
    expect(record).toMatchObject({
      tracking_number: "TBA333038653351",
      carrier_code: "AMAZON",
      tracking_url: "https://track.amazon.com/tracking/TBA333038653351",
      printify_order_id: "5a96f649b2439217d070f507",
      shop_id: 815256,
      skus: ["6220"],
      state: "open",
      alerts_sent: [],
      poll_count: 0,
    });
    // Printify's "2026-07-23 04:16:00+00:00" normalized to ISO 8601.
    expect(record!.shipped_at).toBe("2026-07-23T04:16:00.000Z");
  });

  it("indexes several parcels under one Printify order", async () => {
    const { env, store } = setup();
    await handleEvent(shipmentCreated, env, NOW);
    await handleEvent(secondParcelCreated, env, NOW);

    expect(await store.trackingNumbersForOrder("5a96f649b2439217d070f507")).toEqual([
      "TBA333038653351",
      "9400110200828911663274",
    ]);
  });

  it("marks delivered and schedules deletion 7 days out", async () => {
    const { env, store } = setup();
    await handleEvent(shipmentCreated, env, NOW);
    const deliveredAt = new Date("2026-07-28T18:02:00Z");
    await handleEvent(shipmentDelivered, env, deliveredAt);

    const record = await store.get("TBA333038653351");
    expect(record!.state).toBe("delivered");
    expect(record!.delivered_at).toBe("2026-07-28T18:02:00.000Z");
    expect(record!.delete_after).toBe("2026-08-04T18:02:00.000Z");
  });

  it("preserves enrichment and history across a redelivered create", async () => {
    const { env, store } = setup();
    await handleEvent(shipmentCreated, env, NOW);

    const first = (await store.get("TBA333038653351"))!;
    await store.put({
      ...first,
      external_order_id: "3891746205",
      buyer_first_name: "Dana",
      poll_count: 14,
      alerts_sent: ["stalled_72h"],
      state: "alerted",
    });

    await handleEvent(shipmentCreated, env, new Date("2026-07-30T06:00:04Z"));

    const record = (await store.get("TBA333038653351"))!;
    expect(record.external_order_id).toBe("3891746205");
    expect(record.buyer_first_name).toBe("Dana");
    expect(record.poll_count).toBe(14);
    expect(record.alerts_sent).toEqual(["stalled_72h"]); // never appended blindly
    expect(record.state).toBe("alerted");
    expect(record.created_at).toBe(first.created_at);
  });

  it("does not reopen a delivered parcel on a redelivered create", async () => {
    const { env, store } = setup();
    await handleEvent(shipmentCreated, env, NOW);
    await handleEvent(shipmentDelivered, env, new Date("2026-07-28T18:02:00Z"));
    await handleEvent(shipmentCreated, env, new Date("2026-07-28T18:05:00Z"));

    expect((await store.get("TBA333038653351"))!.state).toBe("delivered");
  });

  it("indexes the order link only once across redeliveries", async () => {
    const { env, store } = setup();
    await handleEvent(shipmentCreated, env, NOW);
    await handleEvent(shipmentCreated, env, NOW);
    expect(await store.trackingNumbersForOrder("5a96f649b2439217d070f507")).toEqual([
      "TBA333038653351",
    ]);
  });

  it("ignores unrelated topics", async () => {
    const { env, kv } = setup();
    const result = await handleEvent(
      { type: "order:created", resource: { id: "x", type: "order", data: { shop_id: 1 } } },
      env,
      NOW,
    );
    expect(result.status).toBe(200);
    expect(kv.data.size).toBe(0);
  });

  it("does not write when there is no tracking number", async () => {
    const { env, kv } = setup();
    const result = await handleEvent(
      {
        type: "order:shipment:created",
        resource: { id: "x", type: "order", data: { shop_id: 1, skus: ["6220"] } },
      },
      env,
      NOW,
    );
    expect(result.status).toBe(200);
    expect(kv.data.size).toBe(0);
  });

  it("resolves the Etsy order number via deferred enrichment", async () => {
    const { env, store } = setup({ PRINTIFY_API_TOKEN: "test-token" });
    const calls: string[] = [];
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      calls.push(String(input));
      return new Response(JSON.stringify(printifyOrder), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as typeof fetch;

    try {
      const result = await handleEvent(shipmentCreated, env, NOW);
      expect(result.deferred).toBeTypeOf("function");
      // The record already exists before enrichment runs — 200 comes first. §5.4
      expect((await store.get("TBA333038653351"))!.external_order_id).toBeNull();

      await result.deferred!();
    } finally {
      globalThis.fetch = originalFetch;
    }

    expect(calls[0]).toBe(
      "https://api.printify.com/v1/shops/815256/orders/5a96f649b2439217d070f507.json",
    );
    const record = (await store.get("TBA333038653351"))!;
    expect(record.external_order_id).toBe("3891746205");
    expect(record.buyer_first_name).toBe("Dana");
  });

  it("keeps the parcel when enrichment fails", async () => {
    const { env, store } = setup({ PRINTIFY_API_TOKEN: "test-token" });
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () => new Response("nope", { status: 500 })) as typeof fetch;

    try {
      const result = await handleEvent(shipmentCreated, env, NOW);
      await expect(result.deferred!()).resolves.toBeUndefined();
    } finally {
      globalThis.fetch = originalFetch;
    }

    expect((await store.get("TBA333038653351"))!.state).toBe("open");
  });
});

describe("webhook transport", () => {
  it("accepts a correctly signed request", async () => {
    const { env, store } = setup();
    const body = JSON.stringify(shipmentCreated);
    const req = new Request("https://example.com/webhooks/printify", {
      method: "POST",
      headers: { "X-Pfy-Signature": await signBody(body, SECRET) },
      body,
    });
    expect((await handleWebhook(req, env, NOW)).status).toBe(200);
    expect(await store.get("TBA333038653351")).not.toBeNull();
  });

  it("returns 401 and writes nothing on a bad signature", async () => {
    const { env, kv } = setup();
    const req = request(shipmentCreated, "sha256=deadbeef");
    const result = await handleWebhook(req, env, NOW);
    expect(result.status).toBe(401);
    expect(kv.data.size).toBe(0);
  });

  it("returns 401 and writes nothing when the header is absent", async () => {
    const { env, kv } = setup();
    const result = await handleWebhook(request(shipmentCreated, null), env, NOW);
    expect(result.status).toBe(401);
    expect(kv.data.size).toBe(0);
  });

  it("returns 401 when no secret is configured", async () => {
    const { env, kv } = setup({ PRINTIFY_WEBHOOK_SECRET: undefined });
    const body = JSON.stringify(shipmentCreated);
    const req = new Request("https://example.com/webhooks/printify", {
      method: "POST",
      headers: { "X-Pfy-Signature": await signBody(body, SECRET) },
      body,
    });
    expect((await handleWebhook(req, env, NOW)).status).toBe(401);
    expect(kv.data.size).toBe(0);
  });

  it("returns 400 on a signed but unparseable body", async () => {
    const { env } = setup();
    const body = "{not json";
    const req = new Request("https://example.com/webhooks/printify", {
      method: "POST",
      headers: { "X-Pfy-Signature": await signBody(body, SECRET) },
      body,
    });
    expect((await handleWebhook(req, env, NOW)).status).toBe(400);
  });
});
