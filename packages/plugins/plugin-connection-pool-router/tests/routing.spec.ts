import { describe, expect, it } from "vitest";
import type { AiConnectionRouterRequest } from "@paperclipai/plugin-sdk";
import { routeAiConnection, rotation, standing } from "../src/routing.js";

type Candidate = AiConnectionRouterRequest["candidates"][number];
type Usage = NonNullable<Candidate["usage"]>;
type Limit = Usage["limits"][number];

const NOW = "2026-12-06T12:00:00.000Z";
const at = (seconds: number) => new Date(Date.parse(NOW) + seconds * 1000).toISOString();

function candidate(id: string, model: string, limits?: Partial<Limit>[], extra: Partial<Usage> = {}): Candidate {
  return {
    member: { id, binding: { mode: "shared", provider: "anthropic", method: "api_key", connectionId: `c-${id}`, grantId: `g-${id}` },
      profile: { provider: "acpx", acpxAgent: "claude", model } },
    runtimeConfig: { provider: "acpx", acpxAgent: "claude", model },
    notes: [],
    ...(limits ? { usage: {
      connectionId: `c-${id}`, grantId: `g-${id}`, provider: "anthropic", method: "api_key", status: "ok", checkedAt: NOW,
      source: "test", planType: null, overage: null, ...extra,
      limits: limits.map((limit, index) => ({
        id: `${id}-${index}`, label: `${id} limit ${index}`, scope: null, windowDurationSeconds: 60, resetsAt: null,
        usedPercent: null, remainingPercent: null, used: null, limit: null, remaining: null, unit: null,
        limitReached: null, allowed: null, ...limit,
      })),
    } } : {}),
  } as Candidate;
}

function request(candidates: Candidate[], overrides: Partial<AiConnectionRouterRequest> = {}, mode: "round_robin" | "usage_aware" = "usage_aware"): AiConnectionRouterRequest {
  return {
    companyId: "company-1", agentId: "agent-1", taskKey: "task-1", lastMemberId: null, cursorVersion: 1,
    memberOrder: candidates.map((entry) => entry.member.id), candidates, now: NOW,
    pool: { id: "pool-1", companyId: "company-1", pluginKey: "paperclip.connection-pool-router", revision: 1,
      name: "Pool", enabled: true, mode, thresholdPercent: 90, members: candidates.map((entry) => entry.member) },
    ...overrides,
  };
}

describe("rotation", () => {
  const [a, b, c] = ["a", "b", "c"].map((id) => candidate(id, "claude-sonnet-5-5"));
  it("starts after the last selection and wraps around the pool's order", () => {
    expect(rotation(request([a!, b!, c!], { lastMemberId: "b" })).map((entry) => entry.member.id)).toEqual(["c", "a", "b"]);
    expect(rotation(request([a!, b!, c!], { lastMemberId: "c" })).map((entry) => entry.member.id)).toEqual(["a", "b", "c"]);
    expect(rotation(request([a!, b!, c!], { lastMemberId: "gone" })).map((entry) => entry.member.id)).toEqual(["a", "b", "c"]);
  });

  it("offers only members the host authorized, and only the pinned member for a pinned task", () => {
    const authorized = request([a!, c!], { memberOrder: ["a", "b", "c"], lastMemberId: "a" });
    expect(rotation(authorized).map((entry) => entry.member.id)).toEqual(["c", "a"]);
    expect(rotation(request([a!, b!, c!], { pinnedMemberId: "b" })).map((entry) => entry.member.id)).toEqual(["b"]);
    expect(rotation(request([a!, c!], { pinnedMemberId: "b" }))).toEqual([]);
  });
});

describe("usage standing", () => {
  it("counts account-wide limits, and scoped limits only for the model they name", () => {
    // An Azure AI Foundry connection reports each deployment's own per-minute limits.
    const foundry = candidate("f", "claude-sonnet-5-5", [
      { scope: "claude-haiku-5-5", label: "claude-haiku-5-5 · tokens", usedPercent: 100, limitReached: true },
      { scope: "claude-sonnet-5-5", label: "claude-sonnet-5-5 · tokens", usedPercent: 40 },
    ]);
    expect(standing(foundry, 90)).toEqual({ kind: "clear" });
    expect(standing(candidate("s", "claude-sonnet-5", [{ scope: "Sonnet", label: "Sonnet weekly", usedPercent: 95, resetsAt: at(600) }]), 90))
      .toEqual({ kind: "over_threshold", reason: "Sonnet weekly: 95% used, at or over the 90% threshold", availableAt: Date.parse(at(600)) });
  });

  it("never treats an unknown as exhausted, and respects an explicit allowance or available overage", () => {
    expect(standing(candidate("n", "m"), 90)).toEqual({ kind: "clear" });
    expect(standing(candidate("e", "m", [{ usedPercent: 100 }], { status: "error" }), 90)).toEqual({ kind: "clear" });
    expect(standing(candidate("y", "m", [{ usedPercent: 100, limitReached: true, allowed: true }]), 90)).toEqual({ kind: "clear" });
    // Overage keeps a reached limit usable, but the member is still over the operator's threshold.
    expect(standing(candidate("o", "m", [{ usedPercent: 100, limitReached: true }], { overage: {
      enabled: true, available: true, unlimited: null, used: null, limit: null, remaining: null, balance: null, unit: null,
    } }), 90)).toMatchObject({ kind: "over_threshold" });
    expect(standing(candidate("r", "m", [{ allowed: false, label: "Weekly" }]), 90)).toMatchObject({ kind: "exhausted", reason: "Weekly: limit reached" });
  });

  it("frees a member when all its blocking limits have reset, or at an unknown time if any lacks one", () => {
    expect(standing(candidate("t", "m", [{ usedPercent: 95, resetsAt: at(60) }, { usedPercent: 92, resetsAt: at(300) }]), 90))
      .toMatchObject({ availableAt: Date.parse(at(300)) });
    expect(standing(candidate("u", "m", [{ usedPercent: 95, resetsAt: at(60) }, { usedPercent: 92 }]), 90)).toMatchObject({ availableAt: null });
  });
});

describe("routing", () => {
  it("rotates in order in round-robin mode without reading usage", () => {
    const busy = candidate("a", "m", [{ usedPercent: 100, limitReached: true }]);
    expect(routeAiConnection(request([busy, candidate("b", "m")], {}, "round_robin"))).toEqual({ kind: "selected", memberId: "a" });
    expect(routeAiConnection(request([busy, candidate("b", "m")], { lastMemberId: "a" }, "round_robin"))).toEqual({ kind: "selected", memberId: "b" });
    expect(routeAiConnection(request([], {}, "round_robin"))).toEqual({ kind: "unavailable", skipped: {} });
  });

  it("skips members at or over the threshold for new tasks, saying why", () => {
    const result = routeAiConnection(request([
      candidate("a", "m", [{ label: "5-hour", usedPercent: 91 }]),
      candidate("b", "m", [{ label: "5-hour", usedPercent: 20 }]),
    ]));
    expect(result).toEqual({ kind: "selected", memberId: "b", skipped: { a: "5-hour: 91% used, at or over the 90% threshold" } });
  });

  it("keeps a pinned task on its member until that member is exhausted", () => {
    const over = candidate("a", "m", [{ usedPercent: 95 }]);
    expect(routeAiConnection(request([over], { pinnedMemberId: "a" }))).toEqual({ kind: "selected", memberId: "a" });
    const spent = candidate("a", "m", [{ usedPercent: 100, limitReached: true, resetsAt: at(120) }]);
    expect(routeAiConnection(request([spent], { pinnedMemberId: "a" }))).toEqual({
      kind: "exhausted", retryAt: at(120), skipped: { a: "a limit 0: limit reached" },
    });
  });

  it("waits until the first skipped member frees up when every member is skipped", () => {
    const result = routeAiConnection(request([
      candidate("a", "m", [{ usedPercent: 95, resetsAt: at(600) }]),
      candidate("b", "m", [{ usedPercent: 100, limitReached: true, resetsAt: at(90) }]),
    ]));
    expect(result).toMatchObject({ kind: "exhausted", retryAt: at(90) });
    expect(Object.keys((result as { skipped: Record<string, string> }).skipped)).toEqual(["a", "b"]);
    // With no reset time known, ask again after a minute.
    expect(routeAiConnection(request([candidate("c", "m", [{ usedPercent: 99 }])]))).toMatchObject({ kind: "exhausted", retryAt: at(60) });
  });
});
