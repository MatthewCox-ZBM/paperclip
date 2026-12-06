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

  it("turns an observation into tokens and requests per minute windows that reset when the allowance is full again", () => {
    recordFoundryRateLimits("conn-1", "claude-haiku-5-5", foundryHeaders(), at);

    // A quarter of the tokens in use refills in a quarter of the minute; one request in use, in 60/573 of a second.
    expect(foundryQuotaWindows("conn-1", ["claude-haiku-5-5", "claude-sonnet-5-5"], at)).toEqual({
      capturedAt: "2026-12-05T12:00:00.000Z",
      windows: [
        { label: "claude-haiku-5-5 · tokens/min", usedPercent: 25, resetsAt: "2026-12-05T12:00:15.000Z", valueLabel: "About 429,750 of 573,000 tokens left" },
        { label: "claude-haiku-5-5 · requests/min", usedPercent: 0.2, resetsAt: "2026-12-05T12:00:00.105Z", valueLabel: "About 572 of 573 requests left" },
        { label: "claude-sonnet-5-5", usedPercent: null, resetsAt: null, valueLabel: "Not observed yet" },
      ],
    });
  });

  it("refills each allowance continuously at its limit per minute, and shows only the limit once the observed use has refilled", () => {
    recordFoundryRateLimits("conn-1", "claude-haiku-5-5", foundryHeaders(), at);

    // Ten seconds refill 95,500 of the 143,250 tokens in use; the one request refilled long before.
    expect(foundryQuotaWindows("conn-1", ["claude-haiku-5-5"], at + 10_000)).toEqual({
      capturedAt: "2026-12-05T12:00:00.000Z",
      windows: [
        { label: "claude-haiku-5-5 · tokens/min", usedPercent: 8.3, resetsAt: "2026-12-05T12:00:15.000Z", valueLabel: "About 525,250 of 573,000 tokens left" },
        { label: "claude-haiku-5-5 · requests/min", usedPercent: null, resetsAt: null, valueLabel: "Limit 573 requests/min" },
      ],
    });
    expect(foundryQuotaWindows("conn-1", ["claude-haiku-5-5"], at + 15_000).windows).toEqual([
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

  it("caps remaining at the limit and defaults a missing or zero renewal period to one minute", () => {
    recordFoundryRateLimits("conn-1", "claude-haiku-5-5", foundryHeaders({
      "x-ratelimit-remaining-tokens": "900000", "x-ratelimit-renewalperiod-requests": "",
    }), at);
    // Nothing in use: only the limit.
    expect(foundryQuotaWindows("conn-1", ["claude-haiku-5-5"], at).windows[0]).toEqual({
      label: "claude-haiku-5-5 · tokens/min", usedPercent: null, resetsAt: null, valueLabel: "Limit 573,000 tokens/min",
    });

    // Half the tokens in use refill in half a minute.
    recordFoundryRateLimits("conn-2", "claude-haiku-5-5", foundryHeaders({
      "x-ratelimit-remaining-tokens": "286500", "x-ratelimit-renewalperiod-tokens": "0",
    }), at);
    expect(foundryConnectionUsage("conn-2", [], at).limits[0]).toMatchObject({ windowDurationSeconds: 60, resetsAt: "2026-12-05T12:00:30.000Z" });
  });
});

describe("Foundry usage for Check usage", () => {
  it("reports each observed deployment's per-minute limits, scoped to the deployment, and leaves out unseen ones", () => {
    recordFoundryRateLimits("conn-1", "claude-haiku-5-5", foundryHeaders(), at);

    expect(foundryConnectionUsage("conn-1", ["claude-haiku-5-5", "claude-sonnet-5-5"], at + 50)).toEqual({
      status: "ok",
      checkedAt: "2026-12-05T12:00:00.050Z",
      source: "azure-foundry-rate-limits",
      planType: null,
      overage: null,
      limits: [
        {
          id: "claude-haiku-5-5:tokens", label: "claude-haiku-5-5 · tokens", scope: "claude-haiku-5-5", windowDurationSeconds: 60,
          // 50 ms refill 477.5 tokens.
          resetsAt: "2026-12-05T12:00:15.000Z", usedPercent: 24.9, remainingPercent: 75.1,
          used: 142_773, limit: 573_000, remaining: 430_227, unit: "tokens", limitReached: false, allowed: null,
        },
        {
          id: "claude-haiku-5-5:requests", label: "claude-haiku-5-5 · requests", scope: "claude-haiku-5-5", windowDurationSeconds: 60,
          resetsAt: "2026-12-05T12:00:00.105Z", usedPercent: 0.2, remainingPercent: 99.8,
          used: 1, limit: 573, remaining: 572, unit: "requests", limitReached: false, allowed: null,
        },
      ],
    });
  });

  it("marks an exhausted allowance as reached until it starts refilling, and keeps only the limit once it is full", () => {
    recordFoundryRateLimits("conn-1", "claude-haiku-5-5", foundryHeaders({ "x-ratelimit-remaining-tokens": "0" }), at);
    expect(foundryConnectionUsage("conn-1", [], at).limits[0]).toMatchObject({
      usedPercent: 100, remaining: 0, limitReached: true, resetsAt: "2026-12-05T12:01:00.000Z",
    });
    expect(foundryConnectionUsage("conn-1", [], at + 30_000).limits[0]).toMatchObject({ usedPercent: 50, remaining: 286_500, limitReached: false });

    expect(foundryConnectionUsage("conn-1", [], at + 60_000).limits[0]).toMatchObject({
      limit: 573_000, used: null, remaining: null, usedPercent: null, remainingPercent: null, limitReached: null, resetsAt: null,
    });
  });

  it("reports no limits for a connection no agent has used", () => {
    expect(foundryConnectionUsage("conn-1", ["claude-haiku-5-5"], at)).toMatchObject({ status: "ok", limits: [] });
  });
});
