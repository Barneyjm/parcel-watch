import type { TrackingProvider, TrackingSnapshot } from "../types.js";

/**
 * Scripted provider so every rule can be driven without live carrier data. §11
 * Also the safe default when TRACKING_API_KEY is unset.
 */
export class FakeProvider implements TrackingProvider {
  readonly name = "fake";
  readonly registered: string[] = [];
  readonly fetched: string[] = [];

  constructor(
    /** Per-tracking-number script. A thrown value simulates a provider error. */
    private readonly script: Record<string, TrackingSnapshot | Error> = {},
    private readonly fallback: TrackingSnapshot = {
      status: "unknown",
      lastScanAt: null,
      lastScanText: null,
      lastScanLocation: null,
      estDelivery: null,
      raw: null,
    },
  ) {}

  set(trackingNumber: string, snapshot: TrackingSnapshot | Error): void {
    this.script[trackingNumber] = snapshot;
  }

  async register(trackingNumber: string): Promise<string | null> {
    this.registered.push(trackingNumber);
    return `fake_${trackingNumber}`;
  }

  async fetch(trackingNumber: string): Promise<TrackingSnapshot> {
    this.fetched.push(trackingNumber);
    const scripted = this.script[trackingNumber];
    if (scripted instanceof Error) throw scripted;
    return scripted ?? this.fallback;
  }
}

export function snapshot(partial: Partial<TrackingSnapshot> = {}): TrackingSnapshot {
  return {
    status: "in_transit",
    lastScanAt: null,
    lastScanText: null,
    lastScanLocation: null,
    estDelivery: null,
    raw: null,
    ...partial,
  };
}
