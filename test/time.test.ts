import { describe, expect, it } from "vitest";
import { addDays, daysSince, hoursSince, toIso } from "../src/time.js";

describe("timestamp normalization", () => {
  it("parses the Printify space-separated form", () => {
    expect(toIso("2026-07-23 04:16:00+00:00")).toBe("2026-07-23T04:16:00.000Z");
  });

  it("parses plain ISO 8601", () => {
    expect(toIso("2026-07-23T04:16:00Z")).toBe("2026-07-23T04:16:00.000Z");
  });

  it("treats a zoneless timestamp as UTC", () => {
    expect(toIso("2026-07-23 04:16:00")).toBe("2026-07-23T04:16:00.000Z");
    expect(toIso("2026-07-23T04:16:00")).toBe("2026-07-23T04:16:00.000Z");
  });

  it("respects a non-UTC offset", () => {
    expect(toIso("2026-07-23 00:16:00-04:00")).toBe("2026-07-23T04:16:00.000Z");
  });

  it("returns null instead of Invalid Date", () => {
    expect(toIso(null)).toBeNull();
    expect(toIso(undefined)).toBeNull();
    expect(toIso("")).toBeNull();
    expect(toIso("not a date")).toBeNull();
  });
});

describe("elapsed time", () => {
  const now = new Date("2026-07-30T18:00:00Z");

  it("measures hours across the Printify format", () => {
    expect(hoursSince("2026-07-27 14:02:00+00:00", now)).toBeCloseTo(75.97, 1);
  });

  it("returns null for an absent timestamp so rules can skip", () => {
    expect(hoursSince(null, now)).toBeNull();
    expect(daysSince("nonsense", now)).toBeNull();
  });

  it("adds days for the deletion timestamp", () => {
    expect(addDays(now, 7)).toBe("2026-08-06T18:00:00.000Z");
  });
});
