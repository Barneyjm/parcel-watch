import { describe, expect, it } from "vitest";
import { DEFAULT_RULES_CONFIG } from "../src/config.js";
import { evaluateMonitorFailure, evaluateRules, KEYWORD_PATTERN } from "../src/rules.js";
import type { ParcelRecord } from "../src/types.js";
import { newRecord } from "../src/webhook/handler.js";

const CFG = DEFAULT_RULES_CONFIG;

function parcel(overrides: Partial<ParcelRecord> = {}): ParcelRecord {
  return newRecord(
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
}

const at = (iso: string) => new Date(iso);

describe("rules engine", () => {
  it("stays quiet on a healthy in-transit parcel", () => {
    const r = parcel({ last_scan_at: "2026-07-25T14:02:00Z" });
    expect(evaluateRules(r, CFG, at("2026-07-26T00:00:00Z")).fired).toBeNull();
  });

  it("fires exception on a carrier exception status", () => {
    const r = parcel({ last_status: "exception", last_scan_at: "2026-07-25T14:02:00Z" });
    const out = evaluateRules(r, CFG, at("2026-07-26T00:00:00Z"));
    expect(out.fired?.ruleId).toBe("exception");
    expect(out.fired?.severity).toBe("high");
  });

  it("fires exception on a returned status", () => {
    const r = parcel({ last_status: "returned", last_scan_at: "2026-07-25T14:02:00Z" });
    expect(evaluateRules(r, CFG, at("2026-07-26T00:00:00Z")).fired?.ruleId).toBe("exception");
  });

  it("fires keyword on damage prose even while the status stays in_transit", () => {
    const r = parcel({
      last_scan_at: "2026-07-27T14:02:00Z",
      last_scan_text: "Package was damaged in transit and will not be delivered",
    });
    const out = evaluateRules(r, CFG, at("2026-07-28T00:00:00Z"));
    expect(out.fired?.ruleId).toBe("keyword");
    expect(out.fired?.severity).toBe("high");
  });

  it("matches every keyword the spec lists", () => {
    for (const text of [
      "Damaged in transit",
      "Parcel destroyed",
      "Undeliverable as addressed",
      "Recipient refused delivery",
      "Return to sender",
      "Item disposed of by carrier",
    ]) {
      expect(KEYWORD_PATTERN.test(text)).toBe(true);
    }
    expect(KEYWORD_PATTERN.test("Package has left the carrier facility")).toBe(false);
  });

  it("orders exception ahead of keyword when both hold", () => {
    const r = parcel({ last_status: "exception", last_scan_text: "damaged in transit" });
    expect(evaluateRules(r, CFG, at("2026-07-28T00:00:00Z")).fired?.ruleId).toBe("exception");
  });

  it("does not fire stalled_72h at exactly 72h, only past it", () => {
    const r = parcel({ last_scan_at: "2026-07-27T00:00:00Z" });
    expect(evaluateRules(r, CFG, at("2026-07-30T00:00:00Z")).fired).toBeNull();
    expect(evaluateRules(r, CFG, at("2026-07-30T00:01:00Z")).fired?.ruleId).toBe("stalled_72h");
  });

  it("escalates to stalled_120h once stalled_72h is already recorded", () => {
    const r = parcel({ last_scan_at: "2026-07-27T00:00:00Z", alerts_sent: ["stalled_72h"] });
    const quiet = evaluateRules(r, CFG, at("2026-07-31T00:00:00Z"));
    expect(quiet.fired).toBeNull(); // 96h: 72h deduped, 120h not reached

    const loud = evaluateRules(r, CFG, at("2026-08-01T01:00:00Z")); // 121h
    expect(loud.fired?.ruleId).toBe("stalled_120h");
    expect(loud.fired?.severity).toBe("high");
  });

  it("fires past_eta only 48h beyond the estimate", () => {
    const r = parcel({
      last_scan_at: "2026-07-29T00:00:00Z",
      est_delivery: "2026-07-28T00:00:00Z",
    });
    expect(evaluateRules(r, CFG, at("2026-07-29T12:00:00Z")).fired).toBeNull();
    expect(evaluateRules(r, CFG, at("2026-07-30T01:00:00Z")).fired?.ruleId).toBe("past_eta");
  });

  it("fires never_scanned when the carrier never took possession", () => {
    const r = parcel({ last_scan_at: null, last_status: "pre_transit" });
    expect(evaluateRules(r, CFG, at("2026-07-24T00:00:00Z")).fired).toBeNull();
    expect(evaluateRules(r, CFG, at("2026-07-25T06:00:00Z")).fired?.ruleId).toBe("never_scanned");
  });

  it("never_scanned yields to stalled rules once a scan exists", () => {
    const r = parcel({ last_scan_at: "2026-07-23T10:00:00Z" });
    const out = evaluateRules(r, CFG, at("2026-07-27T00:00:00Z"));
    expect(out.fired?.ruleId).toBe("stalled_72h");
    expect(out.matched.map((m) => m.ruleId)).not.toContain("never_scanned");
  });

  it("marks a 45-day-old parcel closeAsStale even when a louder rule fires", () => {
    const r = parcel({ last_scan_at: "2026-07-24T00:00:00Z" });
    const out = evaluateRules(r, CFG, at("2026-09-10T00:00:00Z"));
    expect(out.fired?.ruleId).toBe("stalled_72h");
    expect(out.closeAsStale).toBe(true);
  });

  it("goes quiet entirely once delivered", () => {
    const r = parcel({
      state: "delivered",
      last_status: "delivered",
      last_scan_at: "2026-07-24T00:00:00Z",
    });
    const out = evaluateRules(r, CFG, at("2026-09-10T00:00:00Z"));
    expect(out.fired).toBeNull();
    expect(out.matched).toEqual([]);
    expect(out.closeAsStale).toBe(false);
  });

  it("honours overridden thresholds", () => {
    const r = parcel({ last_scan_at: "2026-07-27T00:00:00Z" });
    const tight = { ...CFG, stallHoursWarn: 12 };
    expect(evaluateRules(r, tight, at("2026-07-27T13:00:00Z")).fired?.ruleId).toBe("stalled_72h");
  });
});

describe("regression: TBA333038653351", () => {
  // Shipped 23 Jul, last scan 27 Jul 14:02, never delivered. The failure was
  // found manually on 5 Aug. The engine must fire on 30 Jul. §11
  const incident = parcel({
    shipped_at: "2026-07-23T04:16:00Z",
    last_scan_at: "2026-07-27T14:02:00Z",
    last_scan_text: "Package has left the carrier facility",
    last_status: "in_transit",
  });

  it("is quiet on the 29th", () => {
    expect(evaluateRules(incident, CFG, at("2026-07-29T18:00:00Z")).fired).toBeNull();
  });

  it("fires stalled_72h on the 30th, 6 days before manual discovery", () => {
    const out = evaluateRules(incident, CFG, at("2026-07-30T18:00:00Z"));
    expect(out.fired?.ruleId).toBe("stalled_72h");
    expect(out.fired?.severity).toBe("medium");
  });

  it("escalates to stalled_120h on 1 Aug", () => {
    const escalated = { ...incident, alerts_sent: ["stalled_72h"] };
    const out = evaluateRules(escalated, CFG, at("2026-08-01T18:00:00Z"));
    expect(out.fired?.ruleId).toBe("stalled_120h");
    expect(out.fired?.severity).toBe("high");
  });
});

describe("monitor failure", () => {
  it("stays quiet below the threshold", () => {
    expect(evaluateMonitorFailure(parcel({ consecutive_failures: 2 }), 3)).toBeNull();
  });

  it("fires at the threshold", () => {
    const match = evaluateMonitorFailure(parcel({ consecutive_failures: 3 }), 3);
    expect(match?.ruleId).toBe("monitor_failure");
  });

  it("does not repeat within one streak", () => {
    const r = parcel({ consecutive_failures: 5, alerts_sent: ["monitor_failure"] });
    expect(evaluateMonitorFailure(r, 3)).toBeNull();
  });
});
