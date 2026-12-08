import { createHmac } from "node:crypto";
import type { PluginContext, PluginEvent, ScopeKey } from "@paperclipai/plugin-sdk";
import type { Webhook } from "./config.js";

/** Attempts per delivery, the first included; failures wait 1, 2, 4 and 8 minutes before the next. */
export const MAX_ATTEMPTS = 5;
export const REQUEST_TIMEOUT_MS = 10_000;
const LOG_LIMIT = 100;
const DELIVERED_LIMIT = 1_000;
const PENDING_LIMIT = 1_000;

/** One send of one event to one webhook, as the delivery log keeps it. */
export interface DeliveryRecord {
  at: string;
  webhook: string;
  eventType: string;
  eventId: string;
  attempt: number;
  ok: boolean;
  status: number | null;
  error: string | null;
  /** Set when a failed attempt will be retried. */
  retryAt: string | null;
}

/** A failed delivery waiting for the retry job. The body is kept as rendered, so a retry sends the same payload. */
export interface PendingDelivery {
  companyId: string;
  webhook: string;
  eventId: string;
  eventType: string;
  body: string;
  attempt: number;
  nextAt: string;
}

export interface SendResult {
  ok: boolean;
  status: number | null;
  error: string | null;
}

export const logKey = (companyId: string): ScopeKey => ({ scopeKind: "company", scopeId: companyId, stateKey: "delivery-log" });
export const deliveredKey = (companyId: string): ScopeKey => ({ scopeKind: "company", scopeId: companyId, stateKey: "delivered" });
/**
 * A company's failed deliveries waiting for the retry job. Company-scoped, like all this plugin's state: the job runs
 * outside any host invocation, and the host admits such a call only for a company the plugin is configured for.
 */
export const pendingKey = (companyId: string): ScopeKey => ({ scopeKind: "company", scopeId: companyId, stateKey: "pending-deliveries" });

/** Serialises read-modify-write of one state key within this worker, so concurrent events don't drop each other's writes. */
const locks = new Map<string, Promise<unknown>>();
export async function updateState<T>(ctx: PluginContext, key: ScopeKey, change: (current: T) => T, empty: T): Promise<T> {
  const id = JSON.stringify(key);
  const run = (locks.get(id) ?? Promise.resolve()).catch(() => undefined).then(async () => {
    const current = ((await ctx.state.get(key)) as T | null) ?? empty;
    const next = change(current);
    await ctx.state.set(key, next);
    return next;
  });
  locks.set(id, run);
  try {
    return await run;
  } finally {
    if (locks.get(id) === run) locks.delete(id);
  }
}

export function sign(secret: string, body: string): string {
  return `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;
}

/** The request for one delivery: the plugin's own headers, the webhook's headers, its bearer token and signature. */
export async function buildRequest(
  ctx: PluginContext,
  companyId: string,
  webhook: Webhook,
  event: { eventId: string; eventType: string },
  body: string,
): Promise<RequestInit> {
  const headers: Record<string, string> = {};
  for (const header of webhook.headers) headers[header.name] = header.value;
  headers["Content-Type"] = "application/json";
  headers["X-Paperclip-Event-Id"] = event.eventId;
  headers["X-Paperclip-Event-Type"] = event.eventType;
  if (webhook.authToken) headers.Authorization = `Bearer ${await ctx.secrets.resolve(webhook.authToken, { companyId })}`;
  if (webhook.signingSecret) headers["X-Paperclip-Signature"] = sign(await ctx.secrets.resolve(webhook.signingSecret, { companyId }), body);
  return { method: "POST", headers, body };
}

/**
 * POST through the host's outbound HTTP, which refuses private and loopback addresses. A 2xx answer is success.
 * `companyId` lets the host admit the call from the retry job, which runs outside any host invocation. The signal
 * can't reach the host process, so `timeoutMs` makes the host abort its request too; the SDK rejects on the signal.
 */
export async function send(ctx: PluginContext, url: string, init: RequestInit, companyId: string): Promise<SendResult> {
  try {
    const response = await ctx.http.fetch(url, { ...init, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) },
      { companyId, timeoutMs: REQUEST_TIMEOUT_MS });
    if (response.ok) return { ok: true, status: response.status, error: null };
    const text = (await response.text().catch(() => "")).slice(0, 200);
    return { ok: false, status: response.status, error: `HTTP ${response.status}${text ? `: ${text}` : ""}` };
  } catch (error) {
    return { ok: false, status: null, error: (error as Error).message || String(error) };
  }
}

export function retryDelayMs(attempt: number): number {
  return 60_000 * 2 ** (attempt - 1);
}

/** Record an attempt in the company's log; queue a retry for a failure that has attempts left. */
export async function recordAttempt(
  ctx: PluginContext,
  companyId: string,
  delivery: Omit<PendingDelivery, "nextAt">,
  result: SendResult,
  now = new Date(),
): Promise<DeliveryRecord> {
  const retryAt = !result.ok && delivery.attempt < MAX_ATTEMPTS
    ? new Date(now.getTime() + retryDelayMs(delivery.attempt)).toISOString()
    : null;
  const record: DeliveryRecord = {
    at: now.toISOString(), webhook: delivery.webhook, eventType: delivery.eventType, eventId: delivery.eventId,
    attempt: delivery.attempt, ok: result.ok, status: result.status, error: result.error, retryAt,
  };
  await updateState<DeliveryRecord[]>(ctx, logKey(companyId), (log) => [record, ...log].slice(0, LOG_LIMIT), []);
  if (result.ok) {
    await updateState<string[]>(ctx, deliveredKey(companyId), (done) => [`${delivery.eventId}|${delivery.webhook}`, ...done].slice(0, DELIVERED_LIMIT), []);
  }
  if (retryAt) {
    await updateState<PendingDelivery[]>(ctx, pendingKey(companyId), (pending) => [...pending, { ...delivery, nextAt: retryAt }].slice(-PENDING_LIMIT), []);
  }
  return record;
}

/** Whether this event already reached this webhook: the host delivers events at least once. */
export async function alreadyDelivered(ctx: PluginContext, companyId: string, eventId: string, webhook: string): Promise<boolean> {
  const done = ((await ctx.state.get(deliveredKey(companyId))) as string[] | null) ?? [];
  return done.includes(`${eventId}|${webhook}`);
}

/** Render, send and record one event for one webhook. */
export async function deliver(
  ctx: PluginContext,
  event: PluginEvent,
  webhook: Webhook,
  body: string,
): Promise<DeliveryRecord> {
  const init = await buildRequest(ctx, event.companyId, webhook, event, body);
  const result = await send(ctx, webhook.url, init, event.companyId);
  return recordAttempt(ctx, event.companyId, {
    companyId: event.companyId, webhook: webhook.name, eventId: event.eventId, eventType: event.eventType, body, attempt: 1,
  }, result);
}
