/**
 * §6 spike. Build order step 1 — run this before trusting the rules engine.
 *
 * Registers a live tracking number with each candidate provider and reports
 * whether it (a) resolves at all and (b) surfaces the failure event rather than
 * a bare "in transit".
 *
 *   TRACKING_API_KEY=ek_live... npx vite-node \
 *     scripts/spike-tracking.ts TBA333038653351 AMAZON
 *
 * Per-provider keys override the shared one:
 *   EASYPOST_API_KEY, SEVENTEENTRACK_API_KEY, AFTERSHIP_API_KEY
 *
 * What decides the build: if none of them surface Amazon Shipping detail
 * reliably, fall back to the stall rules alone — they need only `lastScanAt`.
 */
import { EasyPostProvider } from "../src/providers/easypost.js";
import type { TrackingSnapshot } from "../src/types.js";
import { KEYWORD_PATTERN } from "../src/rules.js";

const trackingNumber = process.argv[2] ?? "TBA333038653351";
const carrierCode = process.argv[3] ?? "AMAZON";

const shared = process.env.TRACKING_API_KEY;

interface Candidate {
  name: string;
  key: string | undefined;
  run: (key: string) => Promise<TrackingSnapshot>;
}

const candidates: Candidate[] = [
  {
    name: "easypost",
    key: process.env.EASYPOST_API_KEY ?? shared,
    run: async (key) => {
      const provider = new EasyPostProvider(key);
      const ref = await provider.register(trackingNumber, carrierCode).catch(() => null);
      return provider.fetch(trackingNumber, ref);
    },
  },
  {
    name: "17track",
    key: process.env.SEVENTEENTRACK_API_KEY,
    run: async (key) => {
      const headers = { "17token": key, "Content-Type": "application/json" };
      const body = JSON.stringify([{ number: trackingNumber }]);
      await fetch("https://api.17track.net/track/v2.2/register", { method: "POST", headers, body });
      const res = await fetch("https://api.17track.net/track/v2.2/gettrackinfo", {
        method: "POST",
        headers,
        body,
      });
      const json = (await res.json()) as Record<string, unknown>;
      // Raw only: no adapter is written until the spike says 17TRACK is the pick.
      return {
        status: "unknown",
        lastScanAt: null,
        lastScanText: null,
        lastScanLocation: null,
        estDelivery: null,
        raw: json,
      };
    },
  },
  {
    name: "aftership",
    key: process.env.AFTERSHIP_API_KEY,
    run: async (key) => {
      const headers = { "as-api-key": key, "Content-Type": "application/json" };
      await fetch("https://api.aftership.com/tracking/2024-04/trackings", {
        method: "POST",
        headers,
        body: JSON.stringify({ tracking: { tracking_number: trackingNumber } }),
      });
      const res = await fetch(
        `https://api.aftership.com/tracking/2024-04/trackings?tracking_numbers=${trackingNumber}`,
        { headers },
      );
      const json = (await res.json()) as Record<string, unknown>;
      return {
        status: "unknown",
        lastScanAt: null,
        lastScanText: null,
        lastScanLocation: null,
        estDelivery: null,
        raw: json,
      };
    },
  },
];

console.log(`Spiking ${trackingNumber} (${carrierCode}) against ${candidates.length} providers\n`);

for (const candidate of candidates) {
  if (!candidate.key) {
    console.log(`— ${candidate.name}: skipped, no API key in the environment\n`);
    continue;
  }

  try {
    const snap = await candidate.run(candidate.key);
    const rawText = JSON.stringify(snap.raw ?? {});
    const resolves = snap.lastScanAt !== null || /tracking_details|events|z0|checkpoints/.test(rawText);
    const surfacesFailure =
      snap.status === "exception" ||
      snap.status === "returned" ||
      (snap.lastScanText !== null && KEYWORD_PATTERN.test(snap.lastScanText)) ||
      KEYWORD_PATTERN.test(rawText);

    console.log(`— ${candidate.name}`);
    console.log(`  resolves at all:        ${resolves ? "YES" : "NO"}`);
    console.log(`  surfaces failure event: ${surfacesFailure ? "YES" : "NO"}`);
    console.log(`  normalized status:      ${snap.status}`);
    console.log(`  last scan:              ${snap.lastScanAt ?? "none"}`);
    console.log(`  last scan text:         ${snap.lastScanText ?? "none"}`);
    console.log(`  raw (first 800 chars):  ${rawText.slice(0, 800)}\n`);
  } catch (err) {
    console.log(`— ${candidate.name}: FAILED ${(err as Error).message}\n`);
  }
}

console.log(
  [
    "Decision rule:",
    "  Pick the provider that answers YES to both columns for a TBA number.",
    "  If none does, keep TRACKING_PROVIDER=easypost for lastScanAt alone and",
    "  rely on stalled_72h / stalled_120h / never_scanned. Silence is the most",
    "  dependable signal we have. (§7)",
  ].join("\n"),
);
