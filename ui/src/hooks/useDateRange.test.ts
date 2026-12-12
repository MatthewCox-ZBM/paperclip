import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PRESET_KEYS, PRESET_LABELS, computeRange, reportPeriodKey } from "./useDateRange";

describe("computeRange", () => {
  const now = new Date(2026, 11, 12, 15, 42, 7, 123);

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(now);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("covers today from local midnight to now", () => {
    const { from, to } = computeRange("today");
    const start = new Date(from);
    expect([start.getFullYear(), start.getMonth(), start.getDate()]).toEqual([2026, 11, 12]);
    expect([start.getHours(), start.getMinutes(), start.getSeconds(), start.getMilliseconds()]).toEqual([0, 0, 0, 0]);
    expect(to).toBe(now.toISOString());
  });

  it("keeps the 7 day window starting at local midnight seven days back", () => {
    const start = new Date(computeRange("7d").from);
    expect([start.getMonth(), start.getDate(), start.getHours()]).toEqual([11, 5, 0]);
  });
});

describe("presets", () => {
  it("offers Today first", () => {
    expect(PRESET_KEYS[0]).toBe("today");
    expect(PRESET_LABELS.today).toBe("Today");
  });
});

describe("reportPeriodKey", () => {
  const from = "2026-12-12T08:00:00.000Z";
  const to = "2026-12-12T23:42:07.123Z";

  it("keys today, month and year to date by their start, so a new period gets its own report", () => {
    expect(reportPeriodKey("today", from, to)).toEqual({ from, to: "today" });
    expect(reportPeriodKey("mtd", from, to)).toEqual({ from, to: "mtd" });
    expect(reportPeriodKey("ytd", from, to)).toEqual({ from, to: "ytd" });
  });

  it("keys rolling windows by their name only", () => {
    expect(reportPeriodKey("7d", from, to)).toEqual({ from: undefined, to: "7d" });
    expect(reportPeriodKey("30d", from, to)).toEqual({ from: undefined, to: "30d" });
    expect(reportPeriodKey("all", "", "")).toEqual({ from: undefined, to: "all" });
  });

  it("keys a custom range by both dates, and leaves unset ones out", () => {
    expect(reportPeriodKey("custom", from, to)).toEqual({ from, to });
    expect(reportPeriodKey("custom", "", "")).toEqual({ from: undefined, to: undefined });
  });
});
