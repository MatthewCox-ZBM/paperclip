import { afterEach, describe, expect, it } from "vitest";
import { foundryConnectionUsage, foundryQuotaWindows, recordFoundryRateLimits, resetFoundryRateLimits } from "../services/foundry-rate-limits.js";

// The header set an Azure AI Foundry Claude deployment returned on 2026-12-05.
const foundryHeaders = (overrides: Record<string, string> = {}) => new Headers({
  "x-ratelimit-key": "claude-haiku-5-5",
  "x-ratelimit-limit-requests": "573",
  "x-ratelimit-remaining-requests": "572",
  "x-ratelimit-renewalperiod-requests": "60",
  "x-ratelimit-reset-requests": "0",
  "x-ratelimit-limit-tokens": "573000",
  "x-ratelimit-remaining-tokens": "429750",
  "x-ratelimit-renewalperiod-tokens": "60",
  "x-ratelimit-reset-tokens": "0",
  ...overrides,
});
const at = Date.parse("2026-12-05T12:00:00.000Z");

afterEach(() => resetFoundryRateLimits());

describe("Foundry rate limits", () => {
  it("shows each configured deployment as not observed until a response reports its limits", () => {
    expect(foundryQuotaWindows("conn-1", ["claude-haiku-5-5", "claude-sonnet-5-5"], at)).toEqual({
      windows: [
        { label: "claude-haiku-5-5", usedPercent: null, resetsAt: null, valueLabel: "Not observed yet" },
        { label: "claude-sonnet-5-5", usedPercent: null, resetsAt: null, valueLabel: "Not observed yet" },
      ],
    });
  });

  it("turns a fresh observation into tokens and requests per minute windows", () => {
    recordFoundryRateLimits("conn-1", "claude-haiku-5-5", foundryHeaders(), at);

    expect(foundryQuotaWindows("conn-1", ["claude-haiku-5-5", "claude-sonnet-5-5"], at + 10_000)).toEqual({
      capturedAt: "2026-12-05T12:00:00.000Z",
      windows: [
        { label: "claude-haiku-5-5 · tokens/min", usedPercent: 25, resetsAt: "2026-12-05T12:01:00.000Z", valueLabel: "429,750 of 573,000 tokens left" },
        { label: "claude-haiku-5-5 · requests/min", usedPercent: 0.2, resetsAt: "2026-12-05T12:01:00.000Z", valueLabel: "572 of 573 requests left" },
        { label: "claude-sonnet-5-5", usedPercent: null, resetsAt: null, valueLabel: "Not observed yet" },
      ],
    });
  });

  it("shows only the limits once the observation is older than its renewal period", () => {
    recordFoundryRateLimits("conn-1", "claude-haiku-5-5", foundryHeaders(), at);

    expect(foundryQuotaWindows("conn-1", ["claude-haiku-5-5"], at + 61_000).windows).toEqual([
      { label: "claude-haiku-5-5 · tokens/min", usedPercent: null, resetsAt: null, valueLabel: "Limit 573,000 tokens/min" },
      { label: "claude-haiku-5-5 · requests/min", usedPercent: null, resetsAt: null, valueLabel: "Limit 573 requests/min" },
    ]);
  });

  it("names the deployment from x-ratelimit-key, falling back to the requested model", () => {
    recordFoundryRateLimits("conn-1", "requested", foundryHeaders({ "x-ratelimit-key": "" }), at);
    recordFoundryRateLimits("conn-1", "requested", foundryHeaders({ "x-ratelimit-key": "claude-sonnet-5-5" }), at);

    const labels = foundryQuotaWindows("conn-1", [], at).windows.map(window => window.label);
    expect(labels).toEqual([
      "requested · tokens/min", "requested · requests/min",
      "claude-sonnet-5-5 · tokens/min", "claude-sonnet-5-5 · requests/min",
    ]);
  });

  it("ignores responses without usable limits and keeps connections apart", () => {
    recordFoundryRateLimits("conn-1", "claude-haiku-5-5", new Headers({ "content-type": "application/json" }), at);
    recordFoundryRateLimits("conn-1", "claude-haiku-5-5", foundryHeaders({
      "x-ratelimit-limit-tokens": "0", "x-ratelimit-limit-requests": "not-a-number",
    }), at);
    expect(foundryQuotaWindows("conn-1", ["claude-haiku-5-5"], at).windows[0]?.valueLabel).toBe("Not observed yet");

    // Only the token limit reported: only a token window.
    recordFoundryRateLimits("conn-2", "claude-haiku-5-5", foundryHeaders({ "x-ratelimit-limit-requests": "" }), at);
    expect(foundryQuotaWindows("conn-2", ["claude-haiku-5-5"], at).windows.map(window => window.label))
      .toEqual(["claude-haiku-5-5 · tokens/min"]);
    expect(foundryQuotaWindows("conn-1", ["claude-haiku-5-5"], at).windows[0]?.valueLabel).toBe("Not observed yet");
  });

  it("caps remaining at the limit and defaults a missing renewal period to one minute", () => {
    recordFoundryRateLimits("conn-1", "claude-haiku-5-5", foundryHeaders({
      "x-ratelimit-remaining-tokens": "900000", "x-ratelimit-renewalperiod-tokens": "",
    }), at);

    expect(foundryQuotaWindows("conn-1", ["claude-haiku-5-5"], at).windows[0]).toEqual({
      label: "claude-haiku-5-5 · tokens/min", usedPercent: 0, resetsAt: "2026-12-05T12:01:00.000Z", valueLabel: "573,000 of 573,000 tokens left",
    });
  });
});

describe("Foundry usage for Check usage", () => {
  it("reports each observed deployment's per-minute limits, scoped to the deployment, and leaves out unseen ones", () => {
    recordFoundryRateLimits("conn-1", "claude-haiku-5-5", foundryHeaders(), at);

    expect(foundryConnectionUsage("conn-1", ["claude-haiku-5-5", "claude-sonnet-5-5"], at + 10_000)).toEqual({
      status: "ok",
      checkedAt: "2026-12-05T12:00:10.000Z",
      source: "azure-foundry-rate-limits",
      planType: null,
      overage: null,
      limits: [
        {
          id: "claude-haiku-5-5:tokens", label: "claude-haiku-5-5 · tokens", scope: "claude-haiku-5-5", windowDurationSeconds: 60,
          resetsAt: "2026-12-05T12:01:00.000Z", usedPercent: 25, remainingPercent: 75,
          used: 143_250, limit: 573_000, remaining: 429_750, unit: "tokens", limitReached: false, allowed: null,
        },
        {
          id: "claude-haiku-5-5:requests", label: "claude-haiku-5-5 · requests", scope: "claude-haiku-5-5", windowDurationSeconds: 60,
          resetsAt: "2026-12-05T12:01:00.000Z", usedPercent: 0.2, remainingPercent: 99.8,
          used: 1, limit: 573, remaining: 572, unit: "requests", limitReached: false, allowed: null,
        },
      ],
    });
  });

  it("marks an exhausted allowance as reached, and keeps only the limit of a reading older than its window", () => {
    recordFoundryRateLimits("conn-1", "claude-haiku-5-5", foundryHeaders({ "x-ratelimit-remaining-tokens": "0" }), at);
    expect(foundryConnectionUsage("conn-1", [], at).limits[0]).toMatchObject({ usedPercent: 100, remaining: 0, limitReached: true });

    expect(foundryConnectionUsage("conn-1", [], at + 61_000).limits[0]).toMatchObject({
      limit: 573_000, used: null, remaining: null, usedPercent: null, remainingPercent: null, limitReached: null, resetsAt: null,
    });
  });

  it("reports no limits for a connection no agent has used", () => {
    expect(foundryConnectionUsage("conn-1", ["claude-haiku-5-5"], at)).toMatchObject({ status: "ok", limits: [] });
  });
});
