import type { ParcelRecord, Severity } from "./types.js";
import { hoursSince, round1 } from "./time.js";

/** Thresholds the rules read. Owned here rather than in `config.ts` so this
 *  module stays free of Worker bindings and testable in plain Node. §11 */
export interface RulesConfig {
  stallHoursWarn: number;
  stallHoursCrit: number;
  pastEtaHours: number;
  neverScannedHours: number;
  zombieDays: number;
}

export const DEFAULT_RULES_CONFIG: RulesConfig = {
  stallHoursWarn: 72,
  stallHoursCrit: 120,
  pastEtaHours: 48,
  neverScannedHours: 48,
  zombieDays: 45,
};

export type RuleId =
  | "exception"
  | "keyword"
  | "stalled_72h"
  | "stalled_120h"
  | "past_eta"
  | "never_scanned"
  | "zombie"
  | "monitor_failure";

/** §7 keyword rule. Carriers only bury the truth in prose when they write any. */
export const KEYWORD_PATTERN = /damag|destroy|undeliverable|refus|return to sender|disposed/i;

export interface RuleMatch {
  ruleId: RuleId;
  severity: Severity;
  reason: string;
}

export interface RuleEvaluation {
  /** The single rule to alert on this poll, after dedupe. Null when quiet. */
  fired: RuleMatch | null;
  /** Every rule whose condition currently holds, deduped or not. Diagnostics. */
  matched: RuleMatch[];
  /** The zombie condition holds: stop polling this parcel. */
  closeAsStale: boolean;
}

/** One-line suggested action per rule. §8 */
export const SUGGESTED_ACTIONS: Record<RuleId, string> = {
  exception:
    "Submit issue in Printify, request reprint, do not wait out the 30-day window.",
  keyword:
    "Read the scan text, then submit issue in Printify and request a reprint. Do not wait out the 30-day window.",
  stalled_72h:
    "Open the carrier page and confirm the silence. If nothing moves by 120h, treat it as lost.",
  stalled_120h:
    "Treat as lost. Submit issue in Printify, request reprint, and message the buyer before they message you.",
  past_eta:
    "Check the carrier page. If there is no movement, file with Printify rather than waiting for the buyer.",
  never_scanned:
    "The label exists but the carrier never took possession. Ask Printify to confirm handoff or reprint.",
  zombie:
    "Ancient and undelivered. Close it out — file with Printify now if the 30-day window is still open.",
  monitor_failure:
    "Monitoring problem, not necessarily a parcel problem. Check the tracking provider's status and API key.",
};

/**
 * Evaluate every rule against a parcel. Pure: `now` is injected so time-based
 * rules are testable. §7, §11
 *
 * Rules are checked in the table's order and the first *undeduped* match wins.
 * That is what makes escalation work: at 121h `stalled_72h` is already in
 * `alerts_sent`, so it is skipped and the louder `stalled_120h` fires as a
 * second alert.
 */
export function evaluateRules(
  record: ParcelRecord,
  config: RulesConfig,
  now: Date,
): RuleEvaluation {
  const matched: RuleMatch[] = [];
  const delivered = record.state === "delivered" || record.last_status === "delivered";

  const sinceScan = hoursSince(record.last_scan_at, now);
  const sinceShip = hoursSince(record.shipped_at, now);
  const pastEta = hoursSince(record.est_delivery, now);

  if (!delivered) {
    if (record.last_status === "exception" || record.last_status === "returned") {
      matched.push({
        ruleId: "exception",
        severity: "high",
        reason: `Carrier reports status "${record.last_status}".`,
      });
    }

    if (record.last_scan_text && KEYWORD_PATTERN.test(record.last_scan_text)) {
      matched.push({
        ruleId: "keyword",
        severity: "high",
        reason: `Scan text matches a failure keyword: "${record.last_scan_text}".`,
      });
    }

    if (sinceScan !== null && sinceScan > config.stallHoursWarn) {
      matched.push({
        ruleId: "stalled_72h",
        severity: "medium",
        reason: `No carrier scan for ${round1(sinceScan)}h (threshold ${config.stallHoursWarn}h).`,
      });
    }

    if (sinceScan !== null && sinceScan > config.stallHoursCrit) {
      matched.push({
        ruleId: "stalled_120h",
        severity: "high",
        reason: `No carrier scan for ${round1(sinceScan)}h (threshold ${config.stallHoursCrit}h).`,
      });
    }

    if (pastEta !== null && pastEta > config.pastEtaHours) {
      matched.push({
        ruleId: "past_eta",
        severity: "medium",
        reason: `${round1(pastEta)}h past the estimated delivery date of ${record.est_delivery}.`,
      });
    }

    if (
      record.last_scan_at === null &&
      sinceShip !== null &&
      sinceShip > config.neverScannedHours
    ) {
      matched.push({
        ruleId: "never_scanned",
        severity: "medium",
        reason: `Shipped ${round1(sinceShip)}h ago and the carrier has never scanned it.`,
      });
    }
  }

  // The zombie condition governs a state transition, so it is evaluated even
  // when a louder rule fires — a 45-day-old parcel stops being polled either
  // way. Its *alert* still goes through the normal dedupe path below.
  const zombie = !delivered && sinceShip !== null && sinceShip > config.zombieDays * 24;
  if (zombie) {
    matched.push({
      ruleId: "zombie",
      severity: "low",
      reason: `Shipped ${round1(sinceShip! / 24)} days ago and still not delivered. Closing.`,
    });
  }

  const fired = matched.find((m) => !record.alerts_sent.includes(m.ruleId)) ?? null;
  return { fired, matched, closeAsStale: zombie };
}

/**
 * Monitoring failures are tracked separately from parcel failures. §9
 * Fires once per failure streak; the counter resets on the next success.
 */
export function evaluateMonitorFailure(
  record: ParcelRecord,
  threshold: number,
): RuleMatch | null {
  if (record.consecutive_failures < threshold) return null;
  if (record.alerts_sent.includes("monitor_failure")) return null;
  return {
    ruleId: "monitor_failure",
    severity: "medium",
    reason: `Tracking provider has failed ${record.consecutive_failures} times in a row for this parcel.`,
  };
}
