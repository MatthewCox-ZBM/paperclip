// Claude on Azure AI Foundry for agents, authenticated by the Azure CLI sign-in of the account that runs this
// Paperclip server. The sign-in never leaves this process: a run receives only this proxy's URL and a Paperclip-
// signed token, as ANTHROPIC_BASE_URL and ANTHROPIC_AUTH_TOKEN. Each request is re-admitted with the run's own AI
// connection selection, limited to the connection's deployments, and forwarded to the Foundry resource with an Entra
// token this process mints, caches, and renews.
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { Readable } from "node:stream";
import type { ReadableStream as NodeReadableStream } from "node:stream/web";
import type { Request, Response } from "express";
import type { Db } from "@paperclipai/db";
import {
  aiConnectionBindingSchema,
  aiConnectionMetadataSchema,
  aiRoutingBaseUrl,
  type AiConnectionBinding,
  type AiProviderRouting,
} from "@paperclipai/shared";
import { unprocessable } from "../errors.js";
import { pipelineToResponse } from "../http/response-pipeline.js";
import { logger } from "../middleware/logger.js";
import { aiConnectionService } from "./ai-connections.js";
import { AzureCliTokenError, getDefaultAzureCliTokenSource, type AzureCliTokenSource } from "./azure-cli-token.js";
import { recordFoundryRateLimits } from "./foundry-rate-limits.js";

/** Mounted before actor authentication: its bearer is a proxy token, not an agent API key. */
export const FOUNDRY_INFERENCE_PROXY_PATH = "/api/internal/foundry-inference";
/** Only the Messages API. Claude Code calls `POST /v1/messages`; token counting is allowed for its other modes. */
const ALLOWED_SUBPATHS = new Set(["messages", "messages/count_tokens"]);
const TOKEN_PREFIX = "pcfoundry_v1.";
const MAX_REQUEST_BYTES = 16 * 1024 * 1024;
const REQUEST_TIMEOUT_MS = 10 * 60_000;
/** A successful re-admission is reused this long, so a burst of requests does not re-read every connection. */
const ADMISSION_CACHE_MS = 30_000;
const FORWARDED_REQUEST_HEADERS = ["anthropic-version", "anthropic-beta", "accept", "content-type"] as const;
const FORWARDED_RESPONSE_HEADERS = ["content-type", "retry-after"] as const;

/** The run's AI connection selection, signed into its proxy token and re-checked on every request. */
export interface FoundryProxyGrant {
  companyId: string;
  agentId: string;
  responsibleUserId: string | null;
  adapterType: string;
  runnerProvider?: string;
  acpxAgent?: string;
  binding: AiConnectionBinding;
  allowUninstalledPersonal?: boolean;
  allowUninstalledShared?: boolean;
  /** The connection and grant selected when the run was prepared; a different selection later is refused. */
  connectionId: string;
  grantId: string;
}

export interface FoundryProxyAccess {
  /** Claude Code's ANTHROPIC_BASE_URL; it appends `/v1/messages`. */
  baseUrl: string;
  /** Claude Code's ANTHROPIC_AUTH_TOKEN. Valid only at this proxy. */
  token: string;
}

let processSigningKey: Buffer | undefined;

/**
 * The key proxy tokens are signed with: derived from the instance's own secrets, so tokens survive a restart, and
 * labelled for this proxy alone. A process without any of those secrets uses a random key, as the cloud-trial proxy does.
 */
function signingKey(env: NodeJS.ProcessEnv): Buffer {
  const seed = env.PAPERCLIP_CLOUD_CONNECTOR_SIGN_PRIVATE_KEY?.trim()
    || env.PAPERCLIP_CLOUD_TENANT_SERVER_TOKEN?.trim()
    || env.PAPERCLIP_AGENT_JWT_SECRET?.trim()
    || env.BETTER_AUTH_SECRET?.trim();
  if (seed) return createHash("sha256").update("paperclip-foundry-inference-proxy-token-v1:").update(seed).digest();
  processSigningKey ??= randomBytes(32);
  return processSigningKey;
}

/**
 * The key for one kind of Foundry proxy token. Harness tokens keep the key they always had; tools tokens use a key
 * derived from it under their own label, so neither kind verifies as the other.
 */
export function foundryProxySigningKey(env: NodeJS.ProcessEnv, purpose: "harness" | "tools"): Buffer {
  const harness = signingKey(env);
  return purpose === "harness" ? harness : createHash("sha256").update("paperclip-foundry-tools-token-v1:").update(harness).digest();
}

/** `<the API URL runs already use><path>`: where runs reach this server. */
export function foundryProxyUrl(env: NodeJS.ProcessEnv, path: string): string {
  const port = env.PAPERCLIP_LISTEN_PORT ?? env.PORT ?? "3100";
  const origin = env.PAPERCLIP_API_URL?.trim() || env.PAPERCLIP_RUNTIME_API_URL?.trim() || `http://127.0.0.1:${port}`;
  return `${origin.replace(/\/+$/, "")}${path}`;
}

/** `<prefix><base64url JSON>.<HMAC-SHA256 of that payload>`. */
export function signFoundryProxyToken(prefix: string, key: Buffer, value: object): string {
  const payload = Buffer.from(JSON.stringify(value), "utf8").toString("base64url");
  return `${prefix}${payload}.${createHmac("sha256", key).update(payload).digest("base64url")}`;
}

/** The signed JSON object of a token with this prefix and key, or null when the token is anything else. */
export function verifyFoundryProxyToken(token: string, prefix: string, key: Buffer): Record<string, unknown> | null {
  if (!token.startsWith(prefix)) return null;
  const [payload, signature, extra] = token.slice(prefix.length).split(".");
  if (!payload || !signature || extra !== undefined) return null;
  const expected = Buffer.from(createHmac("sha256", key).update(payload).digest("base64url"), "utf8");
  const presented = Buffer.from(signature, "utf8");
  if (expected.length !== presented.length || !timingSafeEqual(expected, presented)) return null;
  try {
    const value = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as unknown;
    return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

/** A signed token's run selection, or null when a field is missing or malformed. */
export function parseFoundryProxyGrant(value: Record<string, unknown>): FoundryProxyGrant | null {
  const binding = aiConnectionBindingSchema.safeParse(value.binding);
  const text = (key: string) => (typeof value[key] === "string" && value[key] ? value[key] as string : undefined);
  const companyId = text("companyId"), agentId = text("agentId"), adapterType = text("adapterType");
  const connectionId = text("connectionId"), grantId = text("grantId");
  if (!binding.success || !companyId || !agentId || !adapterType || !connectionId || !grantId) return null;
  return {
    companyId, agentId, adapterType, connectionId, grantId, binding: binding.data,
    responsibleUserId: text("responsibleUserId") ?? null,
    runnerProvider: text("runnerProvider"),
    acpxAgent: text("acpxAgent"),
    allowUninstalledPersonal: value.allowUninstalledPersonal === true,
    allowUninstalledShared: value.allowUninstalledShared === true,
  };
}

/**
 * A token for one run's selection. It is stable for that selection, so a warm harness session resumed by a later run
 * keeps working, and it grants nothing the selection itself does not: every request re-runs the selection.
 */
export function issueFoundryProxyAccess(grant: FoundryProxyGrant, env: NodeJS.ProcessEnv = process.env): FoundryProxyAccess {
  return {
    baseUrl: foundryProxyUrl(env, FOUNDRY_INFERENCE_PROXY_PATH),
    token: signFoundryProxyToken(TOKEN_PREFIX, foundryProxySigningKey(env, "harness"), grant),
  };
}

function readGrant(token: string, env: NodeJS.ProcessEnv): FoundryProxyGrant | null {
  const value = verifyFoundryProxyToken(token, TOKEN_PREFIX, foundryProxySigningKey(env, "harness"));
  return value ? parseFoundryProxyGrant(value) : null;
}

type AnthropicErrorType = "authentication_error" | "permission_error" | "invalid_request_error" | "not_found_error" | "request_too_large" | "api_error";

/** Errors in the Anthropic API's shape, so Claude Code and the Anthropic SDK report them as the API's own. */
export function sendFoundryProxyError(res: Response, status: number, type: AnthropicErrorType, message: string) {
  if (res.headersSent) {
    res.end();
    return;
  }
  res.status(status).json({ type: "error", error: { type, message } });
}

/** The proxy token a request presents: a Bearer token, or the Anthropic SDK's `x-api-key`. */
export function presentedFoundryProxyToken(req: Request): string {
  const authorization = typeof req.headers.authorization === "string" ? req.headers.authorization : "";
  if (/^bearer\s+/i.test(authorization)) return authorization.replace(/^bearer\s+/i, "").trim();
  return typeof req.headers["x-api-key"] === "string" ? req.headers["x-api-key"].trim() : "";
}

/** The request bytes: re-serialized when a body parser already ran, as the cloud-trial proxy does, else read. */
export async function readFoundryProxyBody(req: Request): Promise<Buffer | "too_large"> {
  if (req.body !== undefined && req.body !== null) {
    const serialized = typeof req.body === "string" ? req.body : JSON.stringify(req.body);
    const body = Buffer.from(serialized, "utf8");
    return body.length > MAX_REQUEST_BYTES ? "too_large" : body;
  }
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buffer.length;
    if (total > MAX_REQUEST_BYTES) return "too_large";
    chunks.push(buffer);
  }
  return Buffer.concat(chunks);
}

/** Checks Azure AI Foundry routing with one token: the account's sign-in, the resource, and the first deployment. */
export async function verifyFoundryConnection(
  routing: AiProviderRouting,
  tokens: AzureCliTokenSource = getDefaultAzureCliTokenSource(),
  fetchImpl: typeof fetch = fetch,
): Promise<void> {
  const model = routing.models[0]?.id;
  if (routing.kind !== "azure_foundry" || !model) throw unprocessable("List at least one Foundry deployment.", { code: "foundry_deployment_missing" });
  let token: string;
  try {
    token = await tokens.getToken(routing.tenantId);
  } catch (error) {
    if (error instanceof AzureCliTokenError) throw unprocessable(error.message, { code: error.code });
    throw error;
  }
  let response: globalThis.Response;
  try {
    response = await fetchImpl(`${aiRoutingBaseUrl(routing, "claude_local")}/v1/messages`, {
      method: "POST",
      redirect: "manual",
      signal: AbortSignal.timeout(30_000),
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json", "anthropic-version": "2023-06-01" },
      body: JSON.stringify({ model, max_tokens: 1, messages: [{ role: "user", content: "ping" }] }),
    });
  } catch {
    throw unprocessable("Paperclip could not reach the Foundry resource. Check the resource endpoint.", { code: "foundry_unreachable" });
  }
  await response.body?.cancel().catch(() => undefined);
  if (response.ok) return;
  const messages: Record<number, [string, string]> = {
    401: ["foundry_token_rejected", "Foundry refused the Azure CLI sign-in's token. Check that the signed-in account and tenant can reach this resource."],
    403: ["foundry_role_missing", "The Azure CLI sign-in lacks access to this resource. Grant it the Cognitive Services User role on the resource."],
    404: ["foundry_not_found", `Foundry has no Claude deployment named ${model} at this endpoint. Check the resource endpoint and deployment name.`],
  };
  const [code, message] = messages[response.status] ?? ["foundry_unavailable", `Foundry answered HTTP ${response.status}. Try again later.`];
  throw unprocessable(message, { code });
}

/** The parts of a connection selection the proxy reads. */
export interface FoundryProxySelection {
  connection: { id: string; config: Record<string, unknown> };
  grant: { id: string };
}

export interface FoundryInferenceProxyOptions {
  db: Db;
  env?: NodeJS.ProcessEnv;
  tokens?: AzureCliTokenSource;
  fetchImpl?: typeof fetch;
  now?: () => number;
  /** Re-runs the run's AI connection selection; the AI connection service's own selection by default. */
  select?: (grant: FoundryProxyGrant) => Promise<FoundryProxySelection>;
}

/** The selection runtime preparation made, re-run with the same inputs and the same permission checks. */
export function foundryProxyServiceSelection(db: Db) {
  return (grant: FoundryProxyGrant): Promise<FoundryProxySelection> => aiConnectionService(db).select({
    companyId: grant.companyId,
    userId: grant.responsibleUserId,
    agentId: grant.agentId,
    adapterType: grant.adapterType,
    runnerProvider: grant.runnerProvider,
    acpxAgent: grant.acpxAgent,
    allowUninstalledPersonal: grant.allowUninstalledPersonal,
    allowUninstalledShared: grant.allowUninstalledShared,
    binding: grant.binding,
  });
}

/**
 * Re-admits a token's run selection: the selection, re-run now, must still be the token's Foundry connection and grant.
 * A successful admission is reused for 30 s per token, so a burst of requests does not re-read every connection.
 */
export function createFoundryProxyAdmission(options: { select: (grant: FoundryProxyGrant) => Promise<FoundryProxySelection>; now: () => number }) {
  const admissions = new Map<string, { routing: AiProviderRouting; until: number }>();
  return async function admit(token: string, grant: FoundryProxyGrant): Promise<AiProviderRouting | null> {
    const cached = admissions.get(token);
    if (cached && cached.until > options.now()) return cached.routing;
    let selection: FoundryProxySelection;
    try {
      selection = await options.select(grant);
    } catch {
      return null;
    }
    if (selection.connection.id !== grant.connectionId || selection.grant.id !== grant.grantId) return null;
    const routing = aiConnectionMetadataSchema.safeParse(selection.connection.config.ai);
    if (!routing.success || routing.data.routing?.kind !== "azure_foundry") return null;
    if (admissions.size > 1_000) admissions.clear();
    admissions.set(token, { routing: routing.data.routing, until: options.now() + ADMISSION_CACHE_MS });
    return routing.data.routing;
  };
}

export interface FoundryInferenceProxy {
  handle(req: Request, res: Response, subpath: string): Promise<void>;
}

export function createFoundryInferenceProxy(options: FoundryInferenceProxyOptions): FoundryInferenceProxy {
  const env = options.env ?? process.env;
  const tokens = options.tokens ?? getDefaultAzureCliTokenSource();
  const fetchImpl = options.fetchImpl ?? fetch;
  const admit = createFoundryProxyAdmission({
    select: options.select ?? foundryProxyServiceSelection(options.db),
    now: options.now ?? Date.now,
  });
  const sendError = sendFoundryProxyError;

  return {
    async handle(req, res, subpath) {
      if ((req.method ?? "").toUpperCase() !== "POST") return sendError(res, 405, "invalid_request_error", "Only POST requests are supported.");
      if (!ALLOWED_SUBPATHS.has(subpath)) return sendError(res, 404, "not_found_error", "Only the Messages API is available through this proxy.");
      const token = presentedFoundryProxyToken(req);
      const grant = token ? readGrant(token, env) : null;
      if (!token || !grant) return sendError(res, 401, "authentication_error", "Invalid Paperclip Foundry proxy token.");
      const routing = await admit(token, grant);
      if (!routing) return sendError(res, 403, "permission_error", "This agent can no longer use the selected Azure AI Foundry connection. Start a new run.");

      const body = await readFoundryProxyBody(req);
      if (body === "too_large") return sendError(res, 413, "request_too_large", "Request body too large.");
      let model: unknown;
      try {
        model = (JSON.parse(body.toString("utf8") || "{}") as Record<string, unknown>).model;
      } catch {
        return sendError(res, 400, "invalid_request_error", "The request body is not valid JSON.");
      }
      if (typeof model !== "string" || !routing.models.some((entry) => entry.id === model)) {
        return sendError(res, 403, "permission_error", `The Azure AI Foundry connection does not list the deployment ${typeof model === "string" ? model : "requested"}.`);
      }

      const query = req.originalUrl.includes("?") ? req.originalUrl.slice(req.originalUrl.indexOf("?")) : "";
      const upstreamUrl = `${aiRoutingBaseUrl(routing, "claude_local")}/v1/${subpath}${query}`;
      const abort = new AbortController();
      res.on("close", () => {
        if (!res.writableEnded) abort.abort();
      });
      const send = async (entraToken: string) => {
        const headers: Record<string, string> = { authorization: `Bearer ${entraToken}` };
        for (const name of FORWARDED_REQUEST_HEADERS) {
          const value = req.headers[name];
          if (typeof value === "string") headers[name] = value;
        }
        headers["content-type"] ??= "application/json";
        return fetchImpl(upstreamUrl, {
          method: "POST",
          headers,
          // A fresh copy each time, so the retry after a 401 sends the same bytes.
          body: new Uint8Array(body),
          redirect: "manual",
          signal: AbortSignal.any([abort.signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]),
        });
      };

      let upstream: globalThis.Response;
      try {
        let entraToken = await tokens.getToken(routing.tenantId);
        upstream = await send(entraToken);
        if (upstream.status === 401) {
          // A revoked or rotated token: drop it and try once more with a new one.
          await upstream.body?.cancel().catch(() => undefined);
          tokens.forget(entraToken, routing.tenantId);
          entraToken = await tokens.getToken(routing.tenantId);
          upstream = await send(entraToken);
        }
      } catch (error) {
        if (abort.signal.aborted) return;
        if (error instanceof AzureCliTokenError) {
          logger.warn({ code: error.code, companyId: grant.companyId, agentId: grant.agentId }, "Foundry proxy could not get an Azure CLI token");
          return sendError(res, 503, "api_error", error.message);
        }
        logger.warn({ companyId: grant.companyId, agentId: grant.agentId }, "Foundry proxy could not reach the Foundry resource");
        return sendError(res, 502, "api_error", "Paperclip could not reach the Azure AI Foundry resource.");
      }
      if (upstream.status >= 300 && upstream.status < 400) {
        await upstream.body?.cancel().catch(() => undefined);
        return sendError(res, 502, "api_error", "The Azure AI Foundry resource answered with a redirect, which this proxy does not follow.");
      }

      // Every Foundry answer, a 429 included, reports the deployment's per-minute limits; the Costs page shows them.
      recordFoundryRateLimits(grant.connectionId, model, upstream.headers);
      res.status(upstream.status);
      for (const name of FORWARDED_RESPONSE_HEADERS) {
        const value = upstream.headers.get(name);
        if (value) res.setHeader(name, value);
      }
      if (!upstream.body) {
        res.end();
        return;
      }
      try {
        await pipelineToResponse(Readable.fromWeb(upstream.body as unknown as NodeReadableStream), res);
      } catch {
        // The caller went away or the stream failed mid-way; nothing more can be sent.
        if (!res.writableEnded) res.end();
      }
    },
  };
}
