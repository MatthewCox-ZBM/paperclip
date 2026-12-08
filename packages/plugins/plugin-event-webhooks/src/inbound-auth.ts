import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { PluginContext, ScopeKey } from "@paperclipai/plugin-sdk";
import { updateState } from "./delivery.js";
import { INBOUND_ENDPOINT_KEY, PLUGIN_ID } from "./manifest.js";

/** How far X-Paperclip-Timestamp may be from the worker's clock, in seconds. */
export const REQUEST_SIGNATURE_WINDOW_SECONDS = 300;

/**
 * The company's key for URL signatures: 32 random bytes, created the first time a URL is shown. Kept in company state,
 * never sent to the settings page. Replacing it changes every inbound URL of the company.
 */
export const signingKeyKey = (companyId: string): ScopeKey => ({ scopeKind: "company", scopeId: companyId, stateKey: "inbound-signing-key" });

export async function readSigningKey(ctx: PluginContext, companyId: string): Promise<string | null> {
  const key = await ctx.state.get(signingKeyKey(companyId));
  return typeof key === "string" && key ? key : null;
}

/** The company's signing key, created if it has none. */
export async function ensureSigningKey(ctx: PluginContext, companyId: string): Promise<string> {
  return updateState<string>(ctx, signingKeyKey(companyId), (current) => current || randomBytes(32).toString("base64url"), "");
}

export async function replaceSigningKey(ctx: PluginContext, companyId: string): Promise<void> {
  await ctx.state.set(signingKeyKey(companyId), randomBytes(32).toString("base64url"));
}

/** The `sig` of a webhook's URL: base64url HMAC-SHA256 of `<companyId>:<id>:<urlVersion>`. */
export function urlSignature(key: string, companyId: string, id: string, urlVersion: number): string {
  return createHmac("sha256", key).update(`${companyId}:${id}:${urlVersion}`).digest("base64url");
}

export function signedUrl(baseUrl: string, id: string, signature: string): string {
  return `${baseUrl}/api/plugins/${PLUGIN_ID}/webhooks/${INBOUND_ENDPOINT_KEY}?hook=${id}&sig=${signature}`;
}

/** Compares two secrets in constant time for equal lengths. */
export function sameSecret(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

/** `sha256=<hex HMAC-SHA256 of "<timestamp>.<raw body>">`, the X-Paperclip-Signature an integrator sends. */
export function requestSignature(secret: string, timestamp: string, rawBody: string): string {
  return `sha256=${createHmac("sha256", secret).update(`${timestamp}.${rawBody}`).digest("hex")}`;
}

function header(headers: Record<string, string | string[]>, name: string): string {
  const value = headers[name];
  return (Array.isArray(value) ? value[0] : value) ?? "";
}

/** Signatures accepted within the window, so the same signed request can't run twice. */
const seenSignatures = new Map<string, number>();

/**
 * Check a request's X-Paperclip-Timestamp (unix seconds) and X-Paperclip-Signature against the webhook's secret.
 * Returns null when they hold, else the reason to give the caller.
 */
export function checkRequestSignature(
  secret: string,
  headers: Record<string, string | string[]>,
  rawBody: string,
  nowMs = Date.now(),
): string | null {
  const timestamp = header(headers, "x-paperclip-timestamp");
  const signature = header(headers, "x-paperclip-signature");
  if (!timestamp || !signature) return "missing X-Paperclip-Timestamp or X-Paperclip-Signature";
  const seconds = /^\d{1,12}$/.test(timestamp) ? Number(timestamp) : Number.NaN;
  if (!Number.isFinite(seconds) || Math.abs(nowMs / 1000 - seconds) > REQUEST_SIGNATURE_WINDOW_SECONDS) {
    return `X-Paperclip-Timestamp must be within ${REQUEST_SIGNATURE_WINDOW_SECONDS} seconds of the server's time`;
  }
  if (!sameSecret(signature, requestSignature(secret, timestamp, rawBody))) return "X-Paperclip-Signature doesn't match the body";
  for (const [seen, expiresAt] of seenSignatures) {
    if (expiresAt <= nowMs) seenSignatures.delete(seen);
  }
  if (seenSignatures.has(signature)) return "this signed request was already received";
  seenSignatures.set(signature, nowMs + 2 * REQUEST_SIGNATURE_WINDOW_SECONDS * 1000);
  return null;
}
