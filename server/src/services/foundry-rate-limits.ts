// Azure AI Foundry rate limits as Paperclip's Foundry proxy last saw them. Every Foundry response carries the
// deployment's per-minute limits (x-ratelimit-limit-tokens, -remaining-tokens, the same for requests, their renewal
// period, and the deployment in x-ratelimit-key), so the proxy records them for free and the Costs page shows them as
// quota windows. Observations live in this server process only; after a restart a deployment reads as not observed
// until its next request.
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

const UNITS = ["tokens", "requests"] as const;
type Unit = (typeof UNITS)[number];
interface Reading {
  unit: Unit;
  allowance: Allowance;
  observedAt: number;
  /** False once the reading is older than its window: it then says nothing about this window's use. */
  current: boolean;
}

/** Each deployment to show, configured ones first, with the readings of its latest observation (none if unseen). */
function deploymentReadings(connectionId: string, deployments: string[], now: number) {
  const seen = observations.get(connectionId);
  return [...new Set([...deployments, ...(seen?.keys() ?? [])])].map((deployment) => {
    const observation = seen?.get(deployment);
    const readings = observation ? UNITS.flatMap((unit): Reading[] => {
      const allowance = observation[unit];
      return allowance ? [{ unit, allowance, observedAt: observation.observedAt, current: now - observation.observedAt <= allowance.renewalSeconds * 1000 }] : [];
    }) : [];
    return { deployment, observedAt: observation?.observedAt, readings };
  });
}

const count = (value: number) => Math.round(value).toLocaleString("en-US");
const percent = (part: number, whole: number) => Math.round((part / whole) * 1000) / 10;
const resetsAt = (reading: Reading) => new Date(reading.observedAt + reading.allowance.renewalSeconds * 1000).toISOString();

/**
 * Quota windows for one connection: tokens and requests per minute for each configured deployment, from the latest
 * observation, and capturedAt as the latest observation's time. A deployment no request has reached yet appears with
 * its name and no figures.
 */
export function foundryQuotaWindows(connectionId: string, deployments: string[], now = Date.now()): { windows: QuotaWindow[]; capturedAt?: string } {
  let latest: number | undefined;
  const windows = deploymentReadings(connectionId, deployments, now).flatMap(({ deployment, observedAt, readings }): QuotaWindow[] => {
    // Limits appear after an agent's first request to the deployment.
    if (observedAt === undefined) return [{ label: deployment, usedPercent: null, resetsAt: null, valueLabel: "Not observed yet" }];
    latest = Math.max(latest ?? 0, observedAt);
    return readings.map((reading) => {
      const { unit, allowance, current } = reading;
      const label = `${deployment} · ${unit}/min`;
      if (!current) return { label, usedPercent: null, resetsAt: null, valueLabel: `Limit ${count(allowance.limit)} ${unit}/min` };
      return {
        label,
        usedPercent: percent(allowance.limit - allowance.remaining, allowance.limit),
        resetsAt: resetsAt(reading),
        valueLabel: `${count(allowance.remaining)} of ${count(allowance.limit)} ${unit} left`,
      };
    });
  });
  return { windows, ...(latest !== undefined ? { capturedAt: new Date(latest).toISOString() } : {}) };
}

/**
 * Check usage for one connection: each observed deployment's per-minute token and request limits, scoped to the
 * deployment. A reading older than its window reports the limit only; a deployment no request has reached yet is
 * left out, so a connection agents have not used reports no limits.
 */
export function foundryConnectionUsage(connectionId: string, deployments: string[], now = Date.now()):
  Pick<AiConnectionUsage, "status" | "checkedAt" | "source" | "planType" | "limits" | "overage"> {
  const limits = deploymentReadings(connectionId, deployments, now).flatMap(({ deployment, readings }) =>
    readings.map((reading): AiConnectionUsageLimit => {
      const { unit, allowance, current } = reading;
      return {
        id: `${deployment}:${unit}`,
        label: `${deployment} · ${unit}`,
        scope: deployment,
        windowDurationSeconds: allowance.renewalSeconds,
        resetsAt: current ? resetsAt(reading) : null,
        usedPercent: current ? percent(allowance.limit - allowance.remaining, allowance.limit) : null,
        remainingPercent: current ? percent(allowance.remaining, allowance.limit) : null,
        used: current ? allowance.limit - allowance.remaining : null,
        limit: allowance.limit,
        remaining: current ? allowance.remaining : null,
        unit,
        limitReached: current ? allowance.remaining === 0 : null,
        allowed: null,
      };
    }));
  return { status: "ok", checkedAt: new Date(now).toISOString(), source: AZURE_FOUNDRY_QUOTA_SOURCE, planType: null, limits, overage: null };
}

/** Test hook: forget every observation. */
export function resetFoundryRateLimits(): void {
  observations.clear();
}
