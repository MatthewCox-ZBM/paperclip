import type { PluginContext, PluginWebhookInput, PluginWebhookResponse, ScopeKey } from "@paperclipai/plugin-sdk";
import { updateState } from "./delivery.js";
import { checkRequestSignature, ensureSigningKey, readSigningKey, sameSecret, signedUrl, urlSignature } from "./inbound-auth.js";
import { readInbound, type InboundShell, type InboundWebhook, type ReadInbound } from "./inbound-config.js";
import { runScript, type ScriptRequest, type ScriptResult } from "./inbound-script.js";
import { INBOUND_ENDPOINT_KEY } from "./manifest.js";

/** Runs at a time for one webhook, and for the whole worker; a request over either gets 429. */
export const RUNS_PER_WEBHOOK = 2;
export const RUNS_PER_WORKER = 8;
/** Runs kept per webhook for the settings page. */
export const RUN_HISTORY = 10;
const CONFIG_TTL_MS = 60_000;

/** One finished run, as the settings page shows it. */
export interface InboundRun extends ScriptResult {
  requestId: string;
  startedAt: string;
}

/** The Inbound tab's data for one company (`inbound.webhooks`). */
export interface InboundOverview {
  baseUrl: string | null;
  errors: string[];
  webhooks: Array<{
    id: string;
    name: string;
    enabled: boolean;
    shell: InboundShell;
    /** The signed URL; null until the public base URL is set. */
    url: string | null;
    requestSigned: boolean;
    runs: InboundRun[];
  }>;
}

export const runsKey = (companyId: string): ScopeKey => ({ scopeKind: "company", scopeId: companyId, stateKey: "inbound-runs" });

const cache = new Map<string, { at: number; inbound: ReadInbound }>();

/** Forget a company's inbound settings (all companies without one), e.g. after a settings save. */
export function forgetInbound(companyId?: string): void {
  if (companyId) cache.delete(companyId);
  else cache.clear();
}

/** A company's inbound settings, read again when `fresh` or after CONFIG_TTL_MS. */
export async function inboundFor(ctx: PluginContext, companyId: string, fresh = false): Promise<ReadInbound> {
  const cached = cache.get(companyId);
  if (!fresh && cached && Date.now() - cached.at < CONFIG_TTL_MS) return cached.inbound;
  const inbound = readInbound(await ctx.config.get(companyId));
  cache.set(companyId, { at: Date.now(), inbound });
  return inbound;
}

async function findWebhook(
  ctx: PluginContext, companies: Iterable<string>, id: string,
): Promise<{ companyId: string; webhook: InboundWebhook } | null> {
  for (const companyId of [...companies]) {
    const webhook = (await inboundFor(ctx, companyId)).webhooks.find((w) => w.id === id);
    if (webhook) return { companyId, webhook };
  }
  return null;
}

const running = new Map<string, number>();
let runningTotal = 0;
const inFlight = new Set<Promise<void>>();

/** Take a run slot for the webhook; null when it or the worker is at its limit. Call the result to give it back. */
function reserve(webhookId: string): (() => void) | null {
  if ((running.get(webhookId) ?? 0) >= RUNS_PER_WEBHOOK || runningTotal >= RUNS_PER_WORKER) return null;
  running.set(webhookId, (running.get(webhookId) ?? 0) + 1);
  runningTotal += 1;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    running.set(webhookId, (running.get(webhookId) ?? 1) - 1);
    runningTotal -= 1;
  };
}

/** Resolves when every run started so far has finished and been recorded (for tests and shutdown). */
export async function inboundIdle(): Promise<void> {
  while (inFlight.size) await Promise.all([...inFlight]);
}

const first = (value: string | string[] | undefined): string => (Array.isArray(value) ? value[0] : value) ?? "";
const answer = (status: number, body: Record<string, unknown>): PluginWebhookResponse => ({ status, body });
const isJson = (headers: Record<string, string | string[]>) =>
  /^application\/([a-z0-9.-]+\+)?json(\s*;|$)/i.test(first(headers["content-type"]).trim());

/** A webhook's own variables, secrets resolved now: they are never stored or logged. */
async function ownEnv(ctx: PluginContext, companyId: string, webhook: InboundWebhook): Promise<Record<string, string>> {
  const env: Record<string, string> = {};
  for (const variable of webhook.env) {
    env[variable.name] = variable.secret
      ? await ctx.secrets.resolve(variable.secret, { companyId, configPath: variable.secretPath })
      : variable.value ?? "";
  }
  return env;
}

async function recordRun(ctx: PluginContext, companyId: string, webhook: InboundWebhook, run: InboundRun): Promise<void> {
  await updateState<Record<string, InboundRun[]>>(ctx, runsKey(companyId),
    (all) => ({ ...all, [webhook.id]: [run, ...(all[webhook.id] ?? [])].slice(0, RUN_HISTORY) }), {});
  const outcome = run.error ? `couldn't start: ${run.error}`
    : run.timedOut ? `timed out after ${webhook.timeoutSeconds} s`
      : `exited ${run.exitCode ?? run.signal}`;
  const log = run.error || run.timedOut || run.exitCode !== 0 ? ctx.logger.warn : ctx.logger.info;
  log.call(ctx.logger, `inbound webhook "${webhook.name}" ${outcome} in ${run.durationMs} ms`, { companyId, requestId: run.requestId });
}

export interface InboundDeps {
  run?: typeof runScript;
  now?: () => number;
}

/**
 * Check an inbound request and start its webhook's script. Answers 202 once the script has started; the script runs
 * on after the answer. A request that fails a check gets a 4xx answer and runs nothing.
 */
export async function handleInbound(
  ctx: PluginContext,
  input: PluginWebhookInput,
  companies: Iterable<string>,
  deps: InboundDeps = {},
): Promise<PluginWebhookResponse> {
  if (input.endpointKey !== INBOUND_ENDPOINT_KEY) return answer(404, { error: `unknown endpoint ${input.endpointKey}` });
  if (!isJson(input.headers)) return answer(415, { error: "send a JSON body with Content-Type: application/json" });
  const id = first(input.query?.hook);
  const sig = first(input.query?.sig);
  const found = id && sig ? await findWebhook(ctx, companies, id) : null;
  if (!found) return answer(401, { error: "invalid webhook URL" });
  const { companyId, webhook } = found;
  const key = await readSigningKey(ctx, companyId);
  if (!key || !sameSecret(sig, urlSignature(key, companyId, webhook.id, webhook.urlVersion))) {
    return answer(401, { error: "invalid webhook URL" });
  }
  if (!webhook.enabled) return answer(403, { error: "this webhook is disabled" });

  const release = reserve(webhook.id);
  if (!release) return answer(429, { error: "too many runs in progress; try again later" });
  let env: Record<string, string>;
  try {
    if (webhook.requestSigningSecret) {
      const secret = await ctx.secrets.resolve(webhook.requestSigningSecret, { companyId, configPath: webhook.requestSigningSecretPath });
      const problem = checkRequestSignature(secret, input.headers, input.rawBody, (deps.now ?? Date.now)());
      if (problem) {
        release();
        return answer(401, { error: problem });
      }
    }
    env = await ownEnv(ctx, companyId, webhook);
  } catch (error) {
    release();
    ctx.logger.error(`inbound webhook "${webhook.name}": ${(error as Error).message}`, { companyId, requestId: input.requestId });
    return answer(500, { error: "the webhook's secrets couldn't be read" });
  }

  const request: ScriptRequest = {
    companyId, requestId: input.requestId, query: input.query ?? {}, body: input.parsedBody ?? null, rawBody: input.rawBody,
  };
  const startedAt = new Date().toISOString();
  const task = (async () => {
    try {
      const result = await (deps.run ?? runScript)(webhook, request, env);
      await recordRun(ctx, companyId, webhook, { requestId: input.requestId, startedAt, ...result });
    } catch (error) {
      ctx.logger.error(`inbound webhook "${webhook.name}" failed: ${(error as Error).message}`, { companyId, requestId: input.requestId });
    } finally {
      release();
    }
  })();
  inFlight.add(task);
  void task.finally(() => inFlight.delete(task));
  return answer(202, { status: "accepted", requestId: input.requestId });
}

/** The Inbound tab's data: each webhook with its signed URL and recent runs. Creates the signing key if needed. */
export async function inboundOverview(ctx: PluginContext, companyId: string): Promise<InboundOverview> {
  const inbound = await inboundFor(ctx, companyId, true);
  const key = inbound.webhooks.length ? await ensureSigningKey(ctx, companyId) : null;
  const runs = ((await ctx.state.get(runsKey(companyId))) as Record<string, InboundRun[]> | null) ?? {};
  return {
    baseUrl: inbound.baseUrl,
    errors: inbound.errors,
    webhooks: inbound.webhooks.map((w) => ({
      id: w.id,
      name: w.name,
      enabled: w.enabled,
      shell: w.shell,
      url: inbound.baseUrl && key ? signedUrl(inbound.baseUrl, w.id, urlSignature(key, companyId, w.id, w.urlVersion)) : null,
      requestSigned: w.requestSigningSecret !== null,
      runs: runs[w.id] ?? [],
    })),
  };
}
