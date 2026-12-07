// Azure AI Foundry for the tools a run starts (browser-testing's typing and judgments, for example), authenticated by
// the Azure CLI sign-in of the account that runs this Paperclip server. A run on a Foundry connection receives this
// route's URL and a per-run token; a tool appends its own name to the URL and uses the result as its Foundry resource
// root. Every request is admitted only while the run is running and its connection selection is unchanged, forwarded
// with an Entra token this process holds, and recorded as a cost event on the run, naming the tool.
//
// The harness's own calls keep the inference proxy (foundry-inference-proxy.ts): its usage is already recorded by the
// run's usage receipt, so that route records nothing, and its token, stable across runs, names no run.
import { randomUUID } from "node:crypto";
import { StringDecoder } from "node:string_decoder";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream as NodeReadableStream } from "node:stream/web";
import type { Request, Response } from "express";
import { and, eq } from "drizzle-orm";
import { heartbeatRuns, type Db } from "@paperclipai/db";
import { COST_EVENT_TOOL_PATTERN, aiRoutingBaseUrl, unitsToCents, usdToUnits, type AiProviderRouting, type CreateCostEvent } from "@paperclipai/shared";
import { logger } from "../middleware/logger.js";
import { priceAnthropicReceipt } from "./anthropic-pricing.js";
import { AzureCliTokenError, getDefaultAzureCliTokenSource, type AzureCliTokenSource } from "./azure-cli-token.js";
import { costService } from "./costs.js";
import { FOUNDRY_DECISION_PATH } from "./foundry-decision-model.js";
import {
  createFoundryProxyAdmission,
  foundryProxyServiceSelection,
  foundryProxySigningKey,
  foundryProxyUrl,
  parseFoundryProxyGrant,
  presentedFoundryProxyToken,
  readFoundryProxyBody,
  sendFoundryProxyError,
  signFoundryProxyToken,
  verifyFoundryProxyToken,
  type FoundryProxyGrant,
  type FoundryProxySelection,
} from "./foundry-inference-proxy.js";
import { recordFoundryRateLimits } from "./foundry-rate-limits.js";
import { foundryServerAuth } from "./foundry-server-auth.js";
import { priceMicrosoftDecision } from "./microsoft-decision-pricing.js";

/** Mounted before actor authentication: its bearer is a tools token, not an agent API key. */
export const FOUNDRY_TOOLS_PROXY_PATH = "/api/internal/foundry-tools";
const TOOLS_TOKEN_PREFIX = "pcfoundrytools_v1.";
const MAX_RESPONSE_BYTES = 16 * 1024 * 1024;
const MAX_PENDING_EVENT_BYTES = 1024 * 1024;
const REQUEST_TIMEOUT_MS = 10 * 60_000;
const FORWARDED_REQUEST_HEADERS = ["anthropic-version", "anthropic-beta", "accept", "content-type"] as const;
const FORWARDED_RESPONSE_HEADERS = ["content-type", "retry-after"] as const;

/** The run environment a tool reads. */
export const FOUNDRY_TOOLS_ENV = {
  /** This route's URL; a tool appends `/<its name>` and uses the result as its Foundry resource root. */
  url: "PAPERCLIP_FOUNDRY_TOOLS_URL",
  /** The run's tools token. A secret. */
  token: "PAPERCLIP_FOUNDRY_TOOLS_TOKEN",
  /** The connection's real resource root, so a tool can refuse a resource other than the one it was approved for. */
  resource: "PAPERCLIP_FOUNDRY_RESOURCE",
} as const;

/** The calls a tool may make, by the path below `/<tool>/`. */
type FoundryToolCall = "messages" | "decision";
const TOOL_CALL_PATHS: Readonly<Record<string, FoundryToolCall>> = Object.freeze({
  "anthropic/v1/messages": "messages",
  [FOUNDRY_DECISION_PATH.replace(/^\/+/, "")]: "decision",
});

export interface FoundryToolsAccess {
  url: string;
  token: string;
  resource: string;
}

/**
 * A token for one run's tools: the run's connection selection, as the harness token carries it, plus the run. It is
 * signed under its own key, so it is not accepted by the harness route, nor the harness token here.
 */
export function issueFoundryToolsAccess(
  input: { grant: FoundryProxyGrant; runId: string; routing: Pick<AiProviderRouting, "baseUrl"> },
  env: NodeJS.ProcessEnv = process.env,
): FoundryToolsAccess {
  return {
    url: foundryProxyUrl(env, FOUNDRY_TOOLS_PROXY_PATH),
    token: signFoundryProxyToken(TOOLS_TOKEN_PREFIX, foundryProxySigningKey(env, "tools"), { ...input.grant, runId: input.runId }),
    resource: (input.routing.baseUrl ?? "").replace(/\/+$/, ""),
  };
}

/** The three variables a run on a Foundry connection receives. */
export function foundryToolsEnv(access: FoundryToolsAccess): Record<string, string> {
  return {
    [FOUNDRY_TOOLS_ENV.url]: access.url,
    [FOUNDRY_TOOLS_ENV.token]: access.token,
    [FOUNDRY_TOOLS_ENV.resource]: access.resource,
  };
}

export function readFoundryToolsGrant(token: string, env: NodeJS.ProcessEnv = process.env): { grant: FoundryProxyGrant; runId: string } | null {
  const value = verifyFoundryProxyToken(token, TOOLS_TOKEN_PREFIX, foundryProxySigningKey(env, "tools"));
  if (!value || typeof value.runId !== "string" || !value.runId) return null;
  const grant = parseFoundryProxyGrant(value);
  return grant ? { grant, runId: value.runId } : null;
}

/** The run a tools token names, as the route reads it. */
export interface FoundryToolsRun {
  status: string;
  issueId: string | null;
  projectId: string | null;
  billingCode: string | null;
}

/** The fields of a cost event this route writes; the rest are the cost service's defaults. */
export type FoundryToolCostEvent = CreateCostEvent & { agentId: string; heartbeatRunId: string; tool: string; idempotencyKey: string };

export interface FoundryToolsProxyOptions {
  db: Db;
  env?: NodeJS.ProcessEnv;
  tokens?: AzureCliTokenSource;
  fetchImpl?: typeof fetch;
  now?: () => number;
  /** Re-runs the run's AI connection selection; the AI connection service's own selection by default. */
  select?: (grant: FoundryProxyGrant) => Promise<FoundryProxySelection>;
  /** Reads the run a token names; the heartbeat_runs row by default. */
  findRun?: (input: { companyId: string; agentId: string; runId: string }) => Promise<FoundryToolsRun | null>;
  /** Writes a tool call's cost event; the cost service by default. */
  recordCost?: (companyId: string, event: FoundryToolCostEvent) => Promise<void>;
}

const text = (value: unknown) => (typeof value === "string" && value ? value : null);
const count = (value: unknown) => (typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null);
const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};

function serviceRunLookup(db: Db) {
  return async (input: { companyId: string; agentId: string; runId: string }): Promise<FoundryToolsRun | null> => {
    const [run] = await db.select({ status: heartbeatRuns.status, usageJson: heartbeatRuns.usageJson }).from(heartbeatRuns)
      .where(and(eq(heartbeatRuns.id, input.runId), eq(heartbeatRuns.companyId, input.companyId), eq(heartbeatRuns.agentId, input.agentId)));
    if (!run) return null;
    // Written at run start (heartbeat run preparation), the scope the run's own receipt is charged to.
    const scope = record(record(run.usageJson).ledgerScope);
    return { status: run.status, issueId: text(scope.issueId), projectId: text(scope.projectId), billingCode: text(scope.billingCode) };
  };
}

function serviceCostRecorder(db: Db) {
  const costs = costService(db);
  return async (companyId: string, event: FoundryToolCostEvent) => {
    await costs.createEvent(companyId, { ...event, occurredAt: new Date(event.occurredAt) },
      { actorType: "agent", actorId: event.agentId, agentId: event.agentId });
  };
}

/** What a Foundry answer reports about itself; usage counters are absent when the answer carried none. */
export interface FoundryToolAnswer {
  id: string | null;
  model: string | null;
  usage: Record<string, unknown> | null;
}

/** The charge for one answered call, or null when the answer reports no usage. */
export function foundryToolCharge(call: FoundryToolCall, answer: FoundryToolAnswer, deployment: string) {
  const usage = answer.usage;
  const input = count(usage?.input_tokens), output = count(usage?.output_tokens);
  if (input === null || output === null) return null;
  const model = answer.model ?? deployment;
  if (call === "decision") {
    const priced = priceMicrosoftDecision({ modelId: answer.model, inputTokens: input, outputTokens: output });
    return { provider: "microsoft", model, inputTokens: input, cachedInputTokens: 0, outputTokens: output, ...priced };
  }
  const cacheWrite = count(usage?.cache_creation_input_tokens) ?? 0;
  const cacheRead = count(usage?.cache_read_input_tokens) ?? 0;
  // As the Claude adapter counts them: input is uncached input plus cache writes; cache reads are counted apart.
  const tokens = { inputTokens: input + cacheWrite, cachedInputTokens: cacheRead, outputTokens: output };
  const priced = priceAnthropicReceipt({
    complete: true, usageBasis: "per_run", provider: "anthropic", biller: "azure_foundry", billingType: "metered_api", model,
    usage: { ...tokens, cacheWriteTokens: cacheWrite },
  });
  return priced.costUsdExact
    ? { provider: "anthropic", model, ...tokens, costCents: unitsToCents(usdToUnits(priced.costUsdExact)), costStatus: "estimated" as const,
      pricingProvenance: priced.pricingProvenance ?? { source: "unknown" as const } }
    : { provider: "anthropic", model, ...tokens, costCents: "0", costStatus: "unpriced" as const, pricingProvenance: { source: "unknown" as const } };
}

/** The usage a JSON answer reports. */
export function foundryJsonAnswer(body: Buffer): FoundryToolAnswer | null {
  try {
    const value = record(JSON.parse(body.toString("utf8")));
    return { id: text(value.id), model: text(value.model), usage: Object.keys(record(value.usage)).length ? record(value.usage) : null };
  } catch {
    return null;
  }
}

/**
 * Reads the usage of a streamed Messages answer as it passes: `message_start` carries the message's id, model and
 * input usage; each `message_delta` carries the cumulative output usage.
 */
export class AnthropicStreamUsage {
  private readonly decoder = new StringDecoder("utf8");
  private pending = "";
  private message: { id: string | null; model: string | null; usage: Record<string, unknown> } | null = null;

  push(chunk: Buffer) {
    this.pending += this.decoder.write(chunk);
    const events = this.pending.split(/\r?\n\r?\n/);
    this.pending = events.pop() ?? "";
    // An event larger than any Messages event is not one; stop reading rather than hold it.
    if (this.pending.length > MAX_PENDING_EVENT_BYTES) this.pending = "";
    for (const event of events) this.read(event);
  }

  private read(event: string) {
    const data = event.split(/\r?\n/).filter((line) => line.startsWith("data:")).map((line) => line.slice(5).trimStart()).join("\n");
    if (!data) return;
    let value: Record<string, unknown>;
    try {
      value = record(JSON.parse(data));
    } catch {
      return;
    }
    if (value.type === "message_start") {
      const message = record(value.message);
      this.message = { id: text(message.id), model: text(message.model), usage: { ...record(message.usage) } };
    } else if (value.type === "message_delta" && this.message) {
      Object.assign(this.message.usage, record(value.usage));
    }
  }

  answer(): FoundryToolAnswer | null {
    return this.message ? { id: this.message.id, model: this.message.model, usage: this.message.usage } : null;
  }
}

async function readBounded(body: ReadableStream<Uint8Array>): Promise<Buffer | "too_large"> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of Readable.fromWeb(body as unknown as NodeReadableStream)) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
    total += buffer.length;
    if (total > MAX_RESPONSE_BYTES) return "too_large";
    chunks.push(buffer);
  }
  return Buffer.concat(chunks);
}

export interface FoundryToolsProxy {
  handle(req: Request, res: Response, tool: string, subpath: string): Promise<void>;
}

export function createFoundryToolsProxy(options: FoundryToolsProxyOptions): FoundryToolsProxy {
  const env = options.env ?? process.env;
  const tokens = options.tokens ?? getDefaultAzureCliTokenSource();
  const fetchImpl = options.fetchImpl ?? fetch;
  const admit = createFoundryProxyAdmission({
    select: options.select ?? foundryProxyServiceSelection(options.db),
    now: options.now ?? Date.now,
  });
  const findRun = options.findRun ?? serviceRunLookup(options.db);
  const recordCost = options.recordCost ?? serviceCostRecorder(options.db);
  const sendError = sendFoundryProxyError;

  return {
    async handle(req, res, tool, subpath) {
      if ((req.method ?? "").toUpperCase() !== "POST") return sendError(res, 405, "invalid_request_error", "Only POST requests are supported.");
      const call = Object.hasOwn(TOOL_CALL_PATHS, subpath) ? TOOL_CALL_PATHS[subpath] : undefined;
      if (!COST_EVENT_TOOL_PATTERN.test(tool) || !call) {
        return sendError(res, 404, "not_found_error", "Use /<tool>/anthropic/v1/messages or /<tool>/providers/microsoft/v1/systemone, where <tool> names the calling tool in lowercase letters, digits, '.', '_' or '-'.");
      }
      const token = presentedFoundryProxyToken(req);
      const access = token ? readFoundryToolsGrant(token, env) : null;
      if (!token || !access) return sendError(res, 401, "authentication_error", "Invalid Paperclip Foundry tools token.");
      const { grant, runId } = access;
      const run = await findRun({ companyId: grant.companyId, agentId: grant.agentId, runId });
      if (!run || run.status !== "running") {
        return sendError(res, 403, "permission_error", "This run has ended. A tool reaches Azure AI Foundry through Paperclip only while its run is running.");
      }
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
      if (typeof model !== "string") return sendError(res, 400, "invalid_request_error", "The request body names no deployment as model.");
      if (call === "messages" && !routing.models.some((entry) => entry.id === model)) {
        return sendError(res, 403, "permission_error", `The Azure AI Foundry connection does not list the Claude deployment ${model}.`);
      }
      if (call === "decision" && routing.decisionDeployment !== model) {
        return sendError(res, 403, "permission_error", routing.decisionDeployment
          ? `The Azure AI Foundry connection's decision deployment is not ${model}.`
          : "The Azure AI Foundry connection has no decision deployment. Set one on the connection.");
      }

      const query = req.originalUrl.includes("?") ? req.originalUrl.slice(req.originalUrl.indexOf("?")) : "";
      const resource = (routing.baseUrl ?? "").replace(/\/+$/, "");
      const upstreamUrl = call === "messages"
        ? `${aiRoutingBaseUrl(routing, "claude_local")}/v1/messages${query}`
        : `${resource}${FOUNDRY_DECISION_PATH}${query}`;
      const abort = new AbortController();
      res.on("close", () => {
        if (!res.writableEnded) abort.abort();
      });
      const headers: Record<string, string> = {};
      for (const name of FORWARDED_REQUEST_HEADERS) {
        const value = req.headers[name];
        if (typeof value === "string") headers[name] = value;
      }
      headers["content-type"] ??= "application/json";

      let upstream: globalThis.Response;
      try {
        const auth = await foundryServerAuth(routing, { tokens, fetch: fetchImpl });
        upstream = await auth.fetch(upstreamUrl, {
          method: "POST",
          headers: { ...headers, authorization: `Bearer ${auth.token}` },
          body: new Uint8Array(body),
          redirect: "manual",
          signal: AbortSignal.any([abort.signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]),
        });
      } catch (error) {
        if (abort.signal.aborted) return;
        if (error instanceof AzureCliTokenError) {
          logger.warn({ code: error.code, companyId: grant.companyId, agentId: grant.agentId, runId, tool }, "Foundry tools route could not get an Azure CLI token");
          return sendError(res, 503, "api_error", error.message);
        }
        logger.warn({ companyId: grant.companyId, agentId: grant.agentId, runId, tool }, "Foundry tools route could not reach the Foundry resource");
        return sendError(res, 502, "api_error", "Paperclip could not reach the Azure AI Foundry resource.");
      }
      if (upstream.status >= 300 && upstream.status < 400) {
        await upstream.body?.cancel().catch(() => undefined);
        return sendError(res, 502, "api_error", "The Azure AI Foundry resource answered with a redirect, which this route does not follow.");
      }
      // Every answer, a 429 included, reports the deployment's per-minute limits; the Quota card and pools read them.
      recordFoundryRateLimits(grant.connectionId, model, upstream.headers);

      const deployment = model;
      const charge = async (answer: FoundryToolAnswer | null) => {
        if (!answer || upstream.status < 200 || upstream.status >= 300) return;
        const fields = foundryToolCharge(call, answer, deployment);
        if (!fields) return;
        const providerRequestId = (answer.id ?? upstream.headers.get("x-request-id"))?.slice(0, 250) ?? null;
        try {
          await recordCost(grant.companyId, {
            ...fields, agentId: grant.agentId, heartbeatRunId: runId, tool,
            issueId: run.issueId, projectId: run.projectId, billingCode: run.billingCode,
            biller: "azure_foundry", billingType: "metered_api", providerRequestId,
            idempotencyKey: `foundry-tools:${runId}:${randomUUID()}`, occurredAt: new Date().toISOString(),
          });
        } catch (error) {
          // Foundry has already charged for the answer, so the caller still receives it; the gap is in the log.
          logger.error({ err: error, companyId: grant.companyId, agentId: grant.agentId, runId, tool, providerRequestId },
            "foundry_tools_cost_write_failed");
        }
      };

      res.status(upstream.status);
      for (const name of FORWARDED_RESPONSE_HEADERS) {
        const value = upstream.headers.get(name);
        if (value) res.setHeader(name, value);
      }
      if (!upstream.body) {
        res.end();
        return;
      }
      if ((upstream.headers.get("content-type") ?? "").includes("text/event-stream")) {
        const usage = new AnthropicStreamUsage();
        const tap = new Transform({
          transform(chunk: Buffer, _encoding, done) {
            usage.push(chunk);
            done(null, chunk);
          },
        });
        try {
          await pipeline(Readable.fromWeb(upstream.body as unknown as NodeReadableStream), tap, res);
        } catch {
          // The caller went away or the stream failed mid-way; nothing more can be sent.
          if (!res.writableEnded) res.end();
        }
        // Whatever usage the stream reported is charged, even when the caller left early: Foundry bills what it sent.
        await charge(usage.answer());
        return;
      }
      const answer = await readBounded(upstream.body as ReadableStream<Uint8Array>).catch(() => null);
      if (answer === null) {
        if (!res.writableEnded) res.end();
        return;
      }
      if (answer === "too_large") return sendError(res, 502, "api_error", "The Azure AI Foundry answer is larger than this route forwards.");
      await charge(foundryJsonAnswer(answer));
      res.end(answer);
    },
  };
}
