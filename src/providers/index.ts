import type { Env } from "../config.js";
import type { TrackingProvider } from "../types.js";
import { EasyPostProvider } from "./easypost.js";
import { FakeProvider } from "./fake.js";

export { EasyPostProvider } from "./easypost.js";
export { FakeProvider, snapshot } from "./fake.js";

/**
 * Adapter selection. §10 `TRACKING_PROVIDER`.
 *
 * The provider spike (§6) has not been run against a live TBA number yet — see
 * `scripts/spike-tracking.ts`. Until it is, `easypost` is the configured
 * default and the stall rules, which need only `lastScanAt`, carry the load.
 */
export function createProvider(env: Env): TrackingProvider {
  const name = (env.TRACKING_PROVIDER ?? "easypost").trim().toLowerCase();

  if (name === "fake" || name === "none") return new FakeProvider();

  if (name === "easypost") {
    if (!env.TRACKING_API_KEY) {
      console.warn("TRACKING_API_KEY unset; falling back to the fake provider");
      return new FakeProvider();
    }
    return new EasyPostProvider(env.TRACKING_API_KEY);
  }

  throw new Error(`Unknown TRACKING_PROVIDER: ${name}`);
}
