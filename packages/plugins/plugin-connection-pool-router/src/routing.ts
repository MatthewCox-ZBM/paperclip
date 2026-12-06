// Which pool member serves a task. Paperclip has already authorized every candidate, chosen its harness and model, and
// (in usage-aware mode) attached its latest usage observation; this only orders the candidates and applies the pool's
// usage threshold. Nothing here sees a credential.
import type { AiConnectionRouterRequest, AiConnectionRouterResult } from "@paperclipai/plugin-sdk";

type Candidate = AiConnectionRouterRequest["candidates"][number];
type Usage = NonNullable<Candidate["usage"]>;
type UsageLimit = Usage["limits"][number];

/** When nothing says when a skipped member frees up, ask again after the host's usage cache expires. */
const UNKNOWN_RESET_RETRY_MS = 60_000;

/**
 * The candidates in rotation order: the member after the last selection first, wrapping around the pool's order.
 * A pinned task has only its pinned member. Unauthorized members are never candidates, so they never appear.
 */
export function rotation(request: Pick<AiConnectionRouterRequest, "candidates" | "memberOrder" | "lastMemberId" | "pinnedMemberId">): Candidate[] {
  const byId = new Map(request.candidates.map((candidate) => [candidate.member.id, candidate] as const));
  if (request.pinnedMemberId) {
    const pinned = byId.get(request.pinnedMemberId);
    return pinned ? [pinned] : [];
  }
  const start = request.lastMemberId ? request.memberOrder.indexOf(request.lastMemberId) + 1 : 0;
  const ordered = [...request.memberOrder.slice(start), ...request.memberOrder.slice(0, start)];
  // A candidate missing from the pool's order (the host should never send one) goes last, in the order given.
  const ids = [...ordered, ...request.candidates.map((candidate) => candidate.member.id).filter((id) => !request.memberOrder.includes(id))];
  return ids.flatMap((id) => {
    const candidate = byId.get(id);
    return candidate ? [candidate] : [];
  });
}

/** The model the candidate would run, which scoped limits are matched against. */
function candidateModel(candidate: Candidate): string {
  const model = candidate.runtimeConfig.model;
  return (typeof model === "string" && model ? model : candidate.member.profile.model).toLowerCase();
}

/**
 * Whether a limit governs this candidate: an account-wide limit (no scope) always does; a scoped one does when the
 * candidate's model names it, such as an Azure AI Foundry deployment's own per-minute limits, or a "sonnet" allowance
 * for a Sonnet model.
 */
function governs(limit: UsageLimit, model: string): boolean {
  return limit.scope === null || model.includes(limit.scope.toLowerCase());
}

export type Standing =
  | { kind: "clear" }
  | { kind: "over_threshold" | "exhausted"; reason: string; availableAt: number | null };

function percent(value: number): string {
  return `${Math.round(value * 10) / 10}%`;
}

/**
 * How the candidate's latest observation stands against the pool's threshold. No observation, or a failed one, is
 * clear: an unknown is never treated as exhausted. A limit the provider reports as allowed never blocks. A limit is
 * exhausted when the provider refuses admission, or when it is reached and no overage is available.
 */
export function standing(candidate: Candidate, thresholdPercent: number): Standing {
  const usage = candidate.usage;
  if (!usage || usage.status !== "ok") return { kind: "clear" };
  const model = candidateModel(candidate);
  const overage = usage.overage?.available === true;
  const exhausted: UsageLimit[] = [];
  const over: UsageLimit[] = [];
  for (const limit of usage.limits) {
    if (!governs(limit, model) || limit.allowed === true) continue;
    const used = limit.usedPercent;
    if (limit.allowed === false || (!overage && (limit.limitReached === true || (used !== null && used >= 100)))) exhausted.push(limit);
    else if (used !== null && used >= thresholdPercent) over.push(limit);
  }
  const blocking = exhausted.length ? exhausted : over;
  if (!blocking.length) return { kind: "clear" };
  // The member frees up when every blocking limit has reset; unknown if any of them has no reset time.
  const resets = blocking.map((limit) => (limit.resetsAt ? Date.parse(limit.resetsAt) : Number.NaN));
  const availableAt = resets.every(Number.isFinite) ? Math.max(...resets) : null;
  const first = blocking[0]!;
  const reason = exhausted.length
    ? `${first.label}: limit reached`
    : `${first.label}: ${percent(first.usedPercent!)} used, at or over the ${thresholdPercent}% threshold`;
  return { kind: exhausted.length ? "exhausted" : "over_threshold", reason, availableAt };
}

/**
 * Round robin picks the next candidate in rotation. Usage-aware selection skips candidates at or over the pool's
 * threshold; a task already pinned to a member keeps it until that member is known exhausted. When every candidate is
 * skipped, the pool waits until the first of them frees up.
 */
export function routeAiConnection(request: AiConnectionRouterRequest): AiConnectionRouterResult {
  const ordered = rotation(request);
  if (!ordered.length) return { kind: "unavailable", skipped: {} };
  if (request.pool.mode !== "usage_aware") return { kind: "selected", memberId: ordered[0]!.member.id };
  const pinned = Boolean(request.pinnedMemberId);
  const skipped: Record<string, string> = {};
  const availability: number[] = [];
  let unknownAvailability = false;
  for (const candidate of ordered) {
    const current = standing(candidate, request.pool.thresholdPercent);
    if (current.kind === "clear" || (pinned && current.kind === "over_threshold")) {
      return { kind: "selected", memberId: candidate.member.id, ...(Object.keys(skipped).length ? { skipped } : {}) };
    }
    skipped[candidate.member.id] = current.reason;
    if (current.availableAt === null) unknownAvailability = true;
    else availability.push(current.availableAt);
  }
  const now = Date.parse(request.now);
  const known = availability.length ? Math.min(...availability) : Number.POSITIVE_INFINITY;
  const retryAt = Math.min(known, unknownAvailability ? now + UNKNOWN_RESET_RETRY_MS : Number.POSITIVE_INFINITY);
  return { kind: "exhausted", retryAt: new Date(Number.isFinite(retryAt) ? retryAt : now + UNKNOWN_RESET_RETRY_MS).toISOString(), skipped };
}
