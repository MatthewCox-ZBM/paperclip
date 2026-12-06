// Azure AI Foundry rate limits as Paperclip's Foundry proxy last saw them. Every Foundry response carries the
// deployment's per-minute limits (x-ratelimit-limit-tokens, -remaining-tokens, the same for requests, their renewal
// period, and the deployment in x-ratelimit-key), so the proxy records them for free and the Costs page shows them as
// quota windows. Observations live in this server process only; after a restart a deployment reads as not observed
// until its next request.
//
// Foundry refills an allowance continuously, at its limit per renewal period, not all at once when the period ends:
// measured on 2026-12-06, a deployment allowed 573 requests a minute regained about 9.4 requests a second after a
// 40-request burst and was full again about 4 seconds later. A reading is therefore projected forward at that rate,
// assuming nothing was admitted since: it reports what is left now and when the allowance is full again. Once the
// observed use has refilled it reports the limit only. Every request through the proxy records a new reading; requests
// from outside Paperclip are never seen, so the projection can understate a deployment's use.
import { AZURE_FOUNDRY_QUOTA_SOURCE, type AiConnectionUsage, type AiConnectionUsageLimit, type QuotaWindow } from "@paperclipai/shared";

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
  const limit = number("limit"), remaining = number("remaining"), renewal = number("renewalperiod");
  if (limit === undefined || remaining === undefined || limit <= 0) return undefined;
  return { limit, remaining: Math.min(remaining, limit), renewalSeconds: renewal && renewal > 0 ? renewal : 60 };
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

const UNITS = ["tokens", "requests"] as const;
type Unit = (typeof UNITS)[number];
interface Reading {
  unit: Unit;
  limit: number;
  renewalSeconds: number;
  /** Whole units left now, projected from the observation. */
  remaining: number;
  /** When the allowance is full again; absent once the observed use has refilled, when the reading says only the limit. */
  fullAt?: number;
}

/** An allowance `now`, refilled since its observation at its limit per renewal period, assuming nothing was admitted. */
function project(unit: Unit, allowance: Allowance, observedAt: number, now: number): Reading {
  const { limit, remaining, renewalSeconds } = allowance;
  const renewalMs = renewalSeconds * 1000;
  const fullAt = observedAt + ((limit - remaining) * renewalMs) / limit;
  if (remaining >= limit || now >= fullAt) return { unit, limit, renewalSeconds, remaining: limit };
  const refilled = (Math.max(0, now - observedAt) * limit) / renewalMs;
  return { unit, limit, renewalSeconds, remaining: Math.min(limit, Math.floor(remaining + refilled)), fullAt: Math.ceil(fullAt) };
}

/** Each deployment to show, configured ones first, with the readings of its latest observation (none if unseen). */
function deploymentReadings(connectionId: string, deployments: string[], now: number) {
  const seen = observations.get(connectionId);
  return [...new Set([...deployments, ...(seen?.keys() ?? [])])].map((deployment) => {
    const observation = seen?.get(deployment);
    const readings = observation ? UNITS.flatMap((unit): Reading[] => {
      const allowance = observation[unit];
      return allowance ? [project(unit, allowance, observation.observedAt, now)] : [];
    }) : [];
    return { deployment, observedAt: observation?.observedAt, readings };
  });
}

const count = (value: number) => Math.round(value).toLocaleString("en-US");
const percent = (part: number, whole: number) => Math.round((part / whole) * 1000) / 10;
const iso = (time: number) => new Date(time).toISOString();

/**
 * Quota windows for one connection: tokens and requests per minute for each configured deployment, projected from the
 * latest observation, and capturedAt as the latest observation's time. A window resets when its allowance is full
 * again. A deployment no request has reached yet appears with its name and no figures.
 */
export function foundryQuotaWindows(connectionId: string, deployments: string[], now = Date.now()): { windows: QuotaWindow[]; capturedAt?: string } {
  let latest: number | undefined;
  const windows = deploymentReadings(connectionId, deployments, now).flatMap(({ deployment, observedAt, readings }): QuotaWindow[] => {
    // Limits appear after an agent's first request to the deployment.
    if (observedAt === undefined) return [{ label: deployment, usedPercent: null, resetsAt: null, valueLabel: "Not observed yet" }];
    latest = Math.max(latest ?? 0, observedAt);
    return readings.map(({ unit, limit, remaining, fullAt }) => {
      const label = `${deployment} · ${unit}/min`;
      if (fullAt === undefined) return { label, usedPercent: null, resetsAt: null, valueLabel: `Limit ${count(limit)} ${unit}/min` };
      return { label, usedPercent: percent(limit - remaining, limit), resetsAt: iso(fullAt), valueLabel: `About ${count(remaining)} of ${count(limit)} ${unit} left` };
    });
  });
  return { windows, ...(latest !== undefined ? { capturedAt: new Date(latest).toISOString() } : {}) };
}

/**
 * Check usage for one connection: each observed deployment's per-minute token and request limits, scoped to the
 * deployment and projected from the latest observation. A limit resets when its allowance is full again, and reports
 * the limit only once the observed use has refilled. A deployment no request has reached yet is left out, so a
 * connection agents have not used reports no limits.
 */
export function foundryConnectionUsage(connectionId: string, deployments: string[], now = Date.now()):
  Pick<AiConnectionUsage, "status" | "checkedAt" | "source" | "planType" | "limits" | "overage"> {
  const limits = deploymentReadings(connectionId, deployments, now).flatMap(({ deployment, readings }) =>
    readings.map(({ unit, limit, renewalSeconds, remaining, fullAt }): AiConnectionUsageLimit => {
      const inUse = fullAt !== undefined;
      return {
        id: `${deployment}:${unit}`,
        label: `${deployment} · ${unit}`,
        scope: deployment,
        windowDurationSeconds: renewalSeconds,
        resetsAt: inUse ? iso(fullAt) : null,
        usedPercent: inUse ? percent(limit - remaining, limit) : null,
        remainingPercent: inUse ? percent(remaining, limit) : null,
        used: inUse ? limit - remaining : null,
        limit,
        remaining: inUse ? remaining : null,
        unit,
        limitReached: inUse ? remaining === 0 : null,
        allowed: null,
      };
    }));
  return { status: "ok", checkedAt: new Date(now).toISOString(), source: AZURE_FOUNDRY_QUOTA_SOURCE, planType: null, limits, overage: null };
}

/** Test hook: forget every observation. */
export function resetFoundryRateLimits(): void {
  observations.clear();
}
