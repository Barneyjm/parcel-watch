/** Worker bindings. §10 */
export interface Env {
  PARCELS: KVNamespace;

  // Secrets
  PRINTIFY_API_TOKEN?: string;
  PRINTIFY_WEBHOOK_SECRET?: string;
  TRACKING_API_KEY?: string;
  ALERT_WEBHOOK_URL?: string;
  RESEND_API_KEY?: string;

  // Vars
  TRACKING_PROVIDER?: string;
  ALERT_EMAIL_TO?: string;
  ALERT_EMAIL_FROM?: string;
  STALL_HOURS_WARN?: string;
  STALL_HOURS_CRIT?: string;
  PAST_ETA_HOURS?: string;
  NEVER_SCANNED_HOURS?: string;
  ZOMBIE_DAYS?: string;
  MAX_ALERTS_PER_RUN?: string;
  DELIVERED_RETENTION_DAYS?: string;
  DRY_RUN?: string;
}

import { DEFAULT_RULES_CONFIG, type RulesConfig } from "./rules.js";

export { DEFAULT_RULES_CONFIG, type RulesConfig } from "./rules.js";

function num(value: string | undefined, fallback: number): number {
  if (value === undefined || value.trim() === "") return fallback;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function bool(value: string | undefined, fallback: boolean): boolean {
  if (value === undefined || value.trim() === "") return fallback;
  return /^(1|true|yes|on)$/i.test(value.trim());
}

export function rulesConfig(env: Env): RulesConfig {
  return {
    stallHoursWarn: num(env.STALL_HOURS_WARN, DEFAULT_RULES_CONFIG.stallHoursWarn),
    stallHoursCrit: num(env.STALL_HOURS_CRIT, DEFAULT_RULES_CONFIG.stallHoursCrit),
    pastEtaHours: num(env.PAST_ETA_HOURS, DEFAULT_RULES_CONFIG.pastEtaHours),
    neverScannedHours: num(env.NEVER_SCANNED_HOURS, DEFAULT_RULES_CONFIG.neverScannedHours),
    zombieDays: num(env.ZOMBIE_DAYS, DEFAULT_RULES_CONFIG.zombieDays),
  };
}

export interface RuntimeConfig {
  dryRun: boolean;
  maxAlertsPerRun: number;
  deliveredRetentionDays: number;
  batchSize: number;
  /** Consecutive provider failures before we alert about monitoring itself. §9 */
  failureAlertThreshold: number;
}

export function runtimeConfig(env: Env): RuntimeConfig {
  return {
    dryRun: bool(env.DRY_RUN, false),
    maxAlertsPerRun: num(env.MAX_ALERTS_PER_RUN, 20),
    deliveredRetentionDays: num(env.DELIVERED_RETENTION_DAYS, 7),
    batchSize: 10,
    failureAlertThreshold: 3,
  };
}
