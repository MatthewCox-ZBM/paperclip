import { createHmac } from "node:crypto";
import type { PluginContext, PluginEvent, ScopeKey } from "@paperclipai/plugin-sdk";
import type { SecretSource, Webhook } from "./config.js";
import { fillSecrets } from "./secret-text.js";
import type { DeliveryRecord } from "./settings.js";

export type { DeliveryRecord };

/** Attempts per delivery, the first included; failures wait 1, 2, 4 and 8 minutes before the next. */
export const MAX_ATTEMPTS = 5;
export const REQUEST_TIMEOUT_MS = 10_000;
const LOG_LIMIT = 100;
const DELIVERED_LIMIT = 1_000;
const PENDING_LIMIT = 1_000;

/**
 * A failed delivery waiting for the retry job. The body is kept as rendered, so a retry sends the same payload; the
 * URL, headers and secrets are built again from the webhook at each attempt and never stored.
 */
export interface PendingDelivery {
  companyId: string;
  webhook: string;
  eventId: string;
  eventType: string;
  body: string;
  attempt: number;
  nextAt: string;
  /** The owner of a personal webhook; absent or null for a company webhook. */
  owner?: string | null;
  /** The event's issue: a personal webhook's retry checks again that its owner can read it. */
  issueId?: string | null;
}

export interface SendResult {
  ok: boolean;
  status: number | null;
  error: string | null;
  /** False when sending again can't help, such as a secret that isn't granted: no retry is queued. */
  retryable?: boolean;
}

/** The request couldn't be built: a secret couldn't be read, or a URL filled from one isn't a URL. Not retried. */
export class RequestNotBuiltError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RequestNotBuiltError";
  }
}

export const logKey = (companyId: string): ScopeKey => ({ scopeKind: "company", scopeId: companyId, stateKey: "delivery-log" });
/** One person's delivery log for their personal webhooks in a company: only their My webhooks page shows it. */
export const personalLogKey = (companyId: string, userId: string): ScopeKey =>
  ({ scopeKind: "company", scopeId: companyId, stateKey: `personal-log:${userId}` });
const logKeyFor = (companyId: string, owner: string | null | undefined): ScopeKey =>
  owner ? personalLogKey(companyId, owner) : logKey(companyId);
/** What a delivery is deduplicated under: a company webhook's name, or a personal webhook's owner and name. */
export const deliveryIdOf = (webhook: string, owner: string | null | undefined): string =>
  owner ? `personal:${owner}:${webhook}` : webhook;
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

/**
 * A reader of a personal webhook owner's secrets for one request: each slot is read once, at send time, and the value
 * lives only in this request. A failure names the slot, never a value.
 */
function personalSecretReader(ctx: PluginContext, companyId: string, owner: string): (key: string) => Promise<string> {
  const reads = new Map<string, Promise<string>>();
  return (key) => {
    let read = reads.get(key);
    if (!read) {
      read = ctx.secrets.resolveUserSecret({ companyId, userId: owner, key }).catch((error: unknown) => {
        throw new RequestNotBuiltError(`secret "${key}": ${(error as Error).message || String(error)}`);
      });
      reads.set(key, read);
    }
    return read;
  };
}

/**
 * The URL and request for one delivery: the plugin's own headers, the webhook's headers, its bearer token and
 * signature. A personal webhook's `{{ secrets.<key> }}` are filled in with its owner's values here, at each attempt.
 * Throws RequestNotBuiltError when a secret can't be read or a filled-in URL isn't an http(s) URL.
 */
export async function buildRequest(
  ctx: PluginContext,
  companyId: string,
  webhook: Webhook,
  event: { eventId: string; eventType: string },
  body: string,
): Promise<{ url: string; init: RequestInit }> {
  const readPersonal = webhook.owner ? personalSecretReader(ctx, companyId, webhook.owner) : null;
  const fill = (text: string) => (readPersonal ? fillSecrets(text, readPersonal) : Promise.resolve(text));
  const secret = (source: SecretSource) => {
    if (source.kind === "company") return ctx.secrets.resolve(source.ref, { companyId });
    if (!readPersonal) throw new RequestNotBuiltError("a company webhook can't use a personal secret");
    return readPersonal(source.key);
  };

  const url = await fill(webhook.url);
  if (url !== webhook.url) {
    let protocol = "";
    try {
      protocol = new URL(url).protocol;
    } catch {
      // Not a URL; refused below without echoing it, since it holds a secret.
    }
    if (protocol !== "https:" && protocol !== "http:") throw new RequestNotBuiltError("the url filled in from a secret isn't an http(s) URL");
  }
  const headers: Record<string, string> = {};
  for (const header of webhook.headers) headers[header.name] = await fill(header.value);
  headers["Content-Type"] = "application/json";
  headers["X-Paperclip-Event-Id"] = event.eventId;
  headers["X-Paperclip-Event-Type"] = event.eventType;
  if (webhook.authToken) headers.Authorization = `Bearer ${await secret(webhook.authToken)}`;
  if (webhook.signingSecret) headers["X-Paperclip-Signature"] = sign(await secret(webhook.signingSecret), body);
  return { url, init: { method: "POST", headers, body } };
}

/** Build and send one attempt. A request that can't be built is a failed attempt that isn't retried. */
export async function attemptDelivery(
  ctx: PluginContext,
  companyId: string,
  webhook: Webhook,
  event: { eventId: string; eventType: string },
  body: string,
): Promise<SendResult> {
  let request: { url: string; init: RequestInit };
  try {
    request = await buildRequest(ctx, companyId, webhook, event, body);
  } catch (error) {
    if (error instanceof RequestNotBuiltError) return { ok: false, status: null, error: error.message, retryable: false };
    throw error;
  }
  return send(ctx, request.url, request.init, companyId);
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

/**
 * Record an attempt in the log (the company's, or a personal webhook owner's); queue a retry for a failure that has
 * attempts left and can be retried.
 */
export async function recordAttempt(
  ctx: PluginContext,
  companyId: string,
  delivery: Omit<PendingDelivery, "nextAt">,
  result: SendResult,
  now = new Date(),
): Promise<DeliveryRecord> {
  const retryAt = !result.ok && result.retryable !== false && delivery.attempt < MAX_ATTEMPTS
    ? new Date(now.getTime() + retryDelayMs(delivery.attempt)).toISOString()
    : null;
  const record: DeliveryRecord = {
    at: now.toISOString(), webhook: delivery.webhook, eventType: delivery.eventType, eventId: delivery.eventId,
    attempt: delivery.attempt, ok: result.ok, status: result.status, error: result.error, retryAt,
  };
  await updateState<DeliveryRecord[]>(ctx, logKeyFor(companyId, delivery.owner), (log) => [record, ...log].slice(0, LOG_LIMIT), []);
  if (result.ok) {
    const id = `${delivery.eventId}|${deliveryIdOf(delivery.webhook, delivery.owner)}`;
    await updateState<string[]>(ctx, deliveredKey(companyId), (done) => [id, ...done].slice(0, DELIVERED_LIMIT), []);
  }
  if (retryAt) {
    await updateState<PendingDelivery[]>(ctx, pendingKey(companyId), (pending) => [...pending, { ...delivery, nextAt: retryAt }].slice(-PENDING_LIMIT), []);
  }
  return record;
}

/** Whether this event already reached this webhook: the host delivers events at least once. */
export async function alreadyDelivered(ctx: PluginContext, companyId: string, eventId: string, webhook: Webhook): Promise<boolean> {
  const done = ((await ctx.state.get(deliveredKey(companyId))) as string[] | null) ?? [];
  return done.includes(`${eventId}|${deliveryIdOf(webhook.name, webhook.owner)}`);
}

/** Send and record one event's first attempt for one webhook. `issueId` is kept for a personal webhook's retries. */
export async function deliver(
  ctx: PluginContext,
  event: PluginEvent,
  webhook: Webhook,
  body: string,
  issueId: string | null = null,
): Promise<DeliveryRecord> {
  const result = await attemptDelivery(ctx, event.companyId, webhook, event, body);
  return recordAttempt(ctx, event.companyId, {
    companyId: event.companyId, webhook: webhook.name, eventId: event.eventId, eventType: event.eventType, body, attempt: 1,
    ...(webhook.owner ? { owner: webhook.owner, issueId } : {}),
  }, result);
}
