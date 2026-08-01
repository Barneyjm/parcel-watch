export const HOUR_MS = 3_600_000;
export const DAY_MS = 86_400_000;

/**
 * Printify emits `"2022-05-17 15:00:00+00:00"` — a space instead of the `T`,
 * which `Date.parse` treats as implementation-defined. Normalize to ISO 8601
 * UTC, and return null rather than "Invalid Date" for anything unparseable.
 */
export function toIso(value: string | number | Date | null | undefined): string | null {
  if (value === null || value === undefined || value === "") return null;
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.toISOString();

  let candidate: string | number = value;
  if (typeof candidate === "string") {
    candidate = candidate.trim();
    // "YYYY-MM-DD HH:MM:SS..." -> "YYYY-MM-DDTHH:MM:SS..."
    if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}/.test(candidate)) {
      candidate = candidate.replace(" ", "T");
    }
    // A bare "YYYY-MM-DDTHH:MM:SS" with no zone is UTC as far as we care.
    if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/.test(candidate)) {
      candidate = `${candidate}Z`;
    }
  }

  const parsed = new Date(candidate);
  return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString();
}

/** Hours elapsed from `iso` to `now`. Null when `iso` is absent/unparseable. */
export function hoursSince(iso: string | null | undefined, now: Date): number | null {
  const normalized = toIso(iso);
  if (normalized === null) return null;
  return (now.getTime() - new Date(normalized).getTime()) / HOUR_MS;
}

export function daysSince(iso: string | null | undefined, now: Date): number | null {
  const hours = hoursSince(iso, now);
  return hours === null ? null : hours / 24;
}

export function addDays(now: Date, days: number): string {
  return new Date(now.getTime() + days * DAY_MS).toISOString();
}

/** Rounded for display in alert bodies. */
export function round1(value: number | null): number | null {
  return value === null ? null : Math.round(value * 10) / 10;
}
