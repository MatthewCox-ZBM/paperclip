import { afterEach, describe, expect, it } from "vitest";
import { foundryQuotaWindows, recordFoundryRateLimits, resetFoundryRateLimits } from "../services/foundry-rate-limits.js";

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
