import type { RuntimeConfig } from "./config.js";
import type { RulesConfig } from "./rules.js";
import type { Alert, AlertSink, ParcelRecord, TrackingProvider, TrackingSnapshot } from "./types.js";
import { ParcelStore } from "./store.js";
import { evaluateMonitorFailure, evaluateRules, SUGGESTED_ACTIONS, type RuleMatch } from "./rules.js";
import { addDays, daysSince, toIso } from "./time.js";

export interface PollOptions {
  store: ParcelStore;
  provider: TrackingProvider;
  sink: AlertSink;
  rules: RulesConfig;
  runtime: RuntimeConfig;
  now: Date;
}

export interface PollReport {
  scanned: number;
  polled: number;
  delivered: number;
  failures: number;
  alerts: Alert[];
  suppressed: number;
  purged: number;
}

function chunk<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

function toAlert(record: ParcelRecord, match: RuleMatch, now: Date): Alert {
  return {
    ruleId: match.ruleId,
    severity: match.severity,
    parcel: record,
    reason: match.reason,
    suggestedAction: SUGGESTED_ACTIONS[match.ruleId],
    daysSinceShip: daysSince(record.shipped_at, now),
    daysSinceLastScan: daysSince(record.last_scan_at, now),
  };
}

function mergeSnapshot(record: ParcelRecord, snap: TrackingSnapshot, now: Date): ParcelRecord {
  // Normalize here rather than trusting each adapter: the record's timestamps
  // are contractually ISO 8601, and the rules engine compares them as such.
  return {
    ...record,
    last_status: snap.status,
    // Never let a provider blank out a scan we have already seen.
    last_scan_at: toIso(snap.lastScanAt) ?? record.last_scan_at,
    last_scan_text: snap.lastScanText ?? record.last_scan_text,
    last_scan_location: snap.lastScanLocation ?? record.last_scan_location,
    est_delivery: toIso(snap.estDelivery) ?? record.est_delivery,
    provider_ref: snap.providerRef ?? record.provider_ref,
    poll_count: record.poll_count + 1,
    consecutive_failures: 0,
    // A recovered fetch clears the monitoring alert so a later streak re-fires.
    alerts_sent: record.alerts_sent.filter((id) => id !== "monitor_failure"),
    updated_at: now.toISOString(),
  };
}

/**
 * One cron pass. §9
 *
 * Alerts are collected across the whole run and dispatched at the end so the
 * volume guard can see the total before anything is sent. Records are written
 * either way — dedupe state must persist even when the guard suppresses.
 */
export async function pollOnce(opts: PollOptions): Promise<PollReport> {
  const { store, provider, sink, rules, runtime, now } = opts;
  const report: PollReport = {
    scanned: 0,
    polled: 0,
    delivered: 0,
    failures: 0,
    alerts: [],
    suppressed: 0,
    purged: 0,
  };

  const listed = await store.listParcels();
  report.scanned = listed.length;

  const due: string[] = [];
  for (const entry of listed) {
    const meta = entry.meta;
    if (meta?.delete_after && new Date(meta.delete_after) <= now) {
      await store.delete(entry.trackingNumber);
      report.purged += 1;
      continue;
    }
    // Missing metadata means the record predates metadata writes; read it to be safe.
    if (!meta || meta.state === "open" || meta.state === "alerted") due.push(entry.trackingNumber);
  }

  for (const batch of chunk(due, runtime.batchSize)) {
    const records = await Promise.all(batch.map((t) => store.get(t)));
    const live = records.filter(
      (r): r is ParcelRecord => r !== null && (r.state === "open" || r.state === "alerted"),
    );
    if (live.length === 0) continue;

    // One failure must not poison the batch. §9
    const results = await Promise.allSettled(
      live.map((r) => provider.fetch(r.tracking_number, r.provider_ref)),
    );

    for (let i = 0; i < live.length; i++) {
      const record = live[i]!;
      const result = results[i]!;
      report.polled += 1;

      if (result.status === "rejected") {
        report.failures += 1;
        const failed: ParcelRecord = {
          ...record,
          consecutive_failures: record.consecutive_failures + 1,
          updated_at: now.toISOString(),
        };
        console.error(`fetch failed for ${record.tracking_number}`, result.reason);

        const monitorMatch = evaluateMonitorFailure(failed, runtime.failureAlertThreshold);
        if (monitorMatch) {
          failed.alerts_sent = [...failed.alerts_sent, monitorMatch.ruleId];
          report.alerts.push(toAlert(failed, monitorMatch, now));
        }
        await store.put(failed);
        continue;
      }

      let updated = mergeSnapshot(record, result.value, now);

      if (updated.last_status === "delivered") {
        updated = {
          ...updated,
          state: "delivered",
          delivered_at: updated.delivered_at ?? now.toISOString(),
          delete_after: addDays(now, runtime.deliveredRetentionDays),
        };
        report.delivered += 1;
        await store.put(updated);
        continue;
      }

      const evaluation = evaluateRules(updated, rules, now);
      if (evaluation.fired) {
        updated = {
          ...updated,
          alerts_sent: [...updated.alerts_sent, evaluation.fired.ruleId],
          state: "alerted",
        };
        report.alerts.push(toAlert(updated, evaluation.fired, now));
      }
      if (evaluation.closeAsStale) {
        updated = { ...updated, state: "closed_stale" };
      }

      await store.put(updated);
    }
  }

  await dispatch(report, sink, runtime, now);
  return report;
}

/** Volume guard: above the cap, one summary instead of a flood. §8 */
async function dispatch(
  report: PollReport,
  sink: AlertSink,
  runtime: RuntimeConfig,
  now: Date,
): Promise<void> {
  if (report.alerts.length === 0) return;

  if (report.alerts.length > runtime.maxAlertsPerRun) {
    report.suppressed = report.alerts.length;
    await sink.sendSummary({
      kind: "summary",
      suppressed: report.alerts.length,
      sample: report.alerts.slice(0, 5),
      runAt: now.toISOString(),
    });
    return;
  }

  // Highest severity first, so the loud ones land before any rate limiting bites.
  const order = { high: 0, medium: 1, low: 2 } as const;
  const sorted = [...report.alerts].sort((a, b) => order[a.severity] - order[b.severity]);
  for (const alert of sorted) {
    try {
      await sink.send(alert);
    } catch (err) {
      console.error(`alert send failed for ${alert.parcel.tracking_number}`, err);
    }
  }
}
