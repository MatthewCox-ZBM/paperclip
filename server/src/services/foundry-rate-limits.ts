// Azure AI Foundry rate limits as Paperclip's Foundry proxy last saw them. Every Foundry response carries the
// deployment's per-minute limits (x-ratelimit-limit-tokens, -remaining-tokens, the same for requests, their renewal
// period, and the deployment in x-ratelimit-key), so the proxy records them for free and the Costs page shows them as
// quota windows. Observations live in this server process only; after a restart a deployment reads as not observed
// until its next request.
import type { QuotaWindow } from "@paperclipai/shared";

interface Allowance {
  limit: number;
  remaining: number;
  /** Seconds in one limit window, 60 for Foundry's per-minute limits. */
  renewalSeconds: number;
}

export interface FoundryRateLimitObservation {
  deployment: string;
  observedAt: number;
  tokens?: Allowance;
  requests?: Allowance;
}

const observations = new Map<string, Map<string, FoundryRateLimitObservation>>();
const MAX_CONNECTIONS = 1_000;

function allowance(headers: Headers, kind: "tokens" | "requests"): Allowance | undefined {
  const number = (name: string) => {
    const raw = headers.get(`x-ratelimit-${name}-${kind}`);
    const value = raw === null || raw.trim() === "" ? Number.NaN : Number(raw);
    return Number.isFinite(value) && value >= 0 ? value : undefined;
  };
  const limit = number("limit"), remaining = number("remaining");
  if (limit === undefined || remaining === undefined || limit <= 0) return undefined;
  return { limit, remaining: Math.min(remaining, limit), renewalSeconds: number("renewalperiod") ?? 60 };
}

/** Records the limits a Foundry response reported for one connection's deployment. Responses without them change nothing. */
export function recordFoundryRateLimits(connectionId: string, requestedDeployment: string, headers: Headers, now = Date.now()): void {
  const tokens = allowance(headers, "tokens"), requests = allowance(headers, "requests");
  if (!tokens && !requests) return;
  const deployment = headers.get("x-ratelimit-key")?.trim() || requestedDeployment;
  let byDeployment = observations.get(connectionId);
  if (!byDeployment) {
    if (observations.size >= MAX_CONNECTIONS) observations.delete(observations.keys().next().value!);
    byDeployment = new Map();
    observations.set(connectionId, byDeployment);
  }
  byDeployment.set(deployment, { deployment, observedAt: now, ...(tokens ? { tokens } : {}), ...(requests ? { requests } : {}) });
}

const count = (value: number) => Math.round(value).toLocaleString("en-US");

function window(deployment: string, unit: "tokens" | "requests", seen: Allowance | undefined, observedAt: number, now: number): QuotaWindow | null {
  if (!seen) return null;
  const label = `${deployment} · ${unit}/min`;
  // A reading older than its window says nothing about this window's use; show only the limit.
  if (now - observedAt > seen.renewalSeconds * 1000) {
    return { label, usedPercent: null, resetsAt: null, valueLabel: `Limit ${count(seen.limit)} ${unit}/min` };
  }
  return {
    label,
    usedPercent: Math.round(((seen.limit - seen.remaining) / seen.limit) * 1000) / 10,
    resetsAt: new Date(observedAt + seen.renewalSeconds * 1000).toISOString(),
    valueLabel: `${count(seen.remaining)} of ${count(seen.limit)} ${unit} left`,
  };
}

/**
 * Quota windows for one connection: tokens and requests per minute for each configured deployment, from the latest
 * observation, and capturedAt as the latest observation's time. A deployment no request has reached yet appears with
 * its name and no figures.
 */
export function foundryQuotaWindows(connectionId: string, deployments: string[], now = Date.now()): { windows: QuotaWindow[]; capturedAt?: string } {
  const seen = observations.get(connectionId);
  const names = [...new Set([...deployments, ...(seen?.keys() ?? [])])];
  let latest: number | undefined;
  const windows = names.flatMap((deployment): QuotaWindow[] => {
    const observation = seen?.get(deployment);
    // Limits appear after an agent's first request to the deployment.
    if (!observation) return [{ label: deployment, usedPercent: null, resetsAt: null, valueLabel: "Not observed yet" }];
    latest = Math.max(latest ?? 0, observation.observedAt);
    return [window(deployment, "tokens", observation.tokens, observation.observedAt, now), window(deployment, "requests", observation.requests, observation.observedAt, now)]
      .filter((entry): entry is QuotaWindow => entry !== null);
  });
  return { windows, ...(latest !== undefined ? { capturedAt: new Date(latest).toISOString() } : {}) };
}

/** Test hook: forget every observation. */
export function resetFoundryRateLimits(): void {
  observations.clear();
}
