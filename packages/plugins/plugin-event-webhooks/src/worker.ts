import { definePlugin, PLUGIN_EVENT_TYPES, runWorker, type PluginContext, type PluginEvent } from "@paperclipai/plugin-sdk";
import { allHold, conditionRoot } from "./conditions.js";
import { readWebhooks, type Webhook } from "./config.js";
import {
  changeOf, issueIdOf, pullRequestOf, summarizeIssue, type ChangeSummary, type IssueSummary, type PullRequestSummary,
} from "./context.js";
import {
  alreadyDelivered, buildRequest, deliver, pendingKey, recordAttempt, send, updateState, type PendingDelivery,
} from "./delivery.js";
import { replaceSigningKey } from "./inbound-auth.js";
import { readInbound } from "./inbound-config.js";
import { stopAllScripts } from "./inbound-script.js";
import { forgetInbound, handleInbound, inboundOverview } from "./inbound.js";
import { RETRY_JOB_KEY } from "./manifest.js";
import { renderTemplate } from "./template.js";

/** A company's webhooks are read once and kept until its settings change (onConfigChanged) or CONFIG_TTL_MS passes. */
const CONFIG_TTL_MS = 60_000;
const configCache = new Map<string, { at: number; webhooks: Webhook[] }>();
/**
 * The companies the retry job looks after: each company whose settings the host replays to the worker at start or
 * sends on a save (onConfigChanged). These are exactly the companies the host lets a job act for (its configured
 * companies); a company without saved settings has no webhooks, so nothing of it is ever queued.
 */
const configuredCompanies = new Set<string>();
/** The context from setup, for the hooks the host calls without one (onWebhook). */
let pluginCtx: PluginContext | null = null;

function companyOf(params: Record<string, unknown>): string {
  if (typeof params.companyId !== "string" || !params.companyId) throw new Error("Select an organization first.");
  return params.companyId;
}

async function webhooksFor(ctx: PluginContext, companyId: string): Promise<Webhook[]> {
  const cached = configCache.get(companyId);
  if (cached && Date.now() - cached.at < CONFIG_TTL_MS) return cached.webhooks;
  const { webhooks, errors } = readWebhooks(await ctx.config.get(companyId));
  for (const error of errors) ctx.logger.warn(`event webhooks: ${error}`, { companyId });
  configCache.set(companyId, { at: Date.now(), webhooks });
  return webhooks;
}

/**
 * The issue and pull request an event concerns, and what its update changed, looked up only when a webhook reads them.
 * `change` names labels from the issue's labels, so it needs the issue read.
 */
async function issueContext(
  ctx: PluginContext, event: PluginEvent, needIssue: boolean, needPr: boolean,
): Promise<{ change: ChangeSummary; issue: IssueSummary | null; pr: PullRequestSummary | null }> {
  const issueId = issueIdOf(event);
  if (!issueId || (!needIssue && !needPr)) return { change: changeOf(event, null), issue: null, pr: null };
  const [issue, products] = await Promise.all([
    needIssue ? ctx.issues.get(issueId, event.companyId) : Promise.resolve(null),
    needPr ? ctx.issues.workProducts.list(issueId, event.companyId) : Promise.resolve([]),
  ]);
  return { change: changeOf(event, issue), issue: summarizeIssue(issue), pr: pullRequestOf(products) };
}

/** Whether a webhook reads a root, in its template or its conditions. */
const reads = (webhook: Webhook, root: "change" | "issue" | "pr") =>
  webhook.template.roots.has(root) || webhook.conditions.some((c) => conditionRoot(c) === root);

async function handleEvent(ctx: PluginContext, event: PluginEvent): Promise<void> {
  // Conditions on the event alone are tested before any lookup, so a busy event type such as issue.updated costs no
  // issue or pull request read for the webhooks it doesn't match.
  const eventOnly = { event, change: null, issue: null, pr: null };
  const matching = (await webhooksFor(ctx, event.companyId)).filter((w) =>
    w.enabled && w.events.includes(event.eventType)
    && allHold(w.conditions.filter((c) => conditionRoot(c) === "event" || conditionRoot(c) === "webhook"),
      { ...eventOnly, webhook: { name: w.name } }));
  if (matching.length === 0) return;
  const needIssue = matching.some((w) => reads(w, "issue") || reads(w, "change"));
  const needPr = matching.some((w) => reads(w, "pr"));
  const { change, issue, pr } = await issueContext(ctx, event, needIssue, needPr);
  for (const webhook of matching) {
    const context = { event, change, issue, pr, webhook: { name: webhook.name } };
    if (!allHold(webhook.conditions, context)) continue;
    if (await alreadyDelivered(ctx, event.companyId, event.eventId, webhook.name)) continue;
    const body = JSON.stringify(renderTemplate(webhook.template, context));
    const record = await deliver(ctx, event, webhook, body);
    if (!record.ok) {
      ctx.logger.warn(`event webhooks: "${webhook.name}" failed for ${event.eventType} ${event.eventId}: ${record.error}`,
        { companyId: event.companyId, retryAt: record.retryAt });
    }
  }
}

/**
 * Send every queued delivery that is due, once each, company by company; one still failing is queued again by
 * recordAttempt. Every call names its company, since the job runs outside any host invocation.
 */
async function retryDue(ctx: PluginContext, now = new Date(), companies: Iterable<string> = configuredCompanies): Promise<void> {
  for (const companyId of [...companies]) {
    let due: PendingDelivery[] = [];
    await updateState<PendingDelivery[]>(ctx, pendingKey(companyId), (pending) => {
      due = pending.filter((p) => new Date(p.nextAt) <= now);
      return pending.filter((p) => new Date(p.nextAt) > now);
    }, []);
    for (const item of due) {
      const webhook = (await webhooksFor(ctx, companyId)).find((w) => w.name === item.webhook && w.enabled);
      if (!webhook) {
        ctx.logger.info(`event webhooks: dropped a retry of ${item.eventType} ${item.eventId}: "${item.webhook}" is gone or disabled`);
        continue;
      }
      const init = await buildRequest(ctx, companyId, webhook, item, item.body);
      const result = await send(ctx, webhook.url, init, companyId);
      await recordAttempt(ctx, companyId, { ...item, attempt: item.attempt + 1 }, result);
    }
  }
}

const plugin = definePlugin({
  /** Each company configures its own webhooks; config and state are keyed by company. */
  multiCompanyConfig: true,

  async setup(ctx) {
    pluginCtx = ctx;
    for (const eventType of PLUGIN_EVENT_TYPES) {
      ctx.events.on(eventType, (event) => handleEvent(ctx, event));
    }
    ctx.jobs.register(RETRY_JOB_KEY, () => retryDue(ctx));
    // The settings page's Inbound tab: the company comes from the host, not the page.
    ctx.data.register("inbound.webhooks", async (params) => inboundOverview(ctx, companyOf(params)));
    ctx.actions.register("inbound.replace-signing-key", async (params) => {
      await replaceSigningKey(ctx, companyOf(params));
      return { replaced: true };
    });
    ctx.logger.info("event webhooks ready");
  },

  async onConfigChanged(_newConfig, context) {
    if (context?.companyId) {
      configCache.delete(context.companyId);
      forgetInbound(context.companyId);
      configuredCompanies.add(context.companyId);
    } else {
      configCache.clear();
      forgetInbound();
    }
  },

  async onWebhook(input) {
    if (!pluginCtx) return { status: 503, body: { error: "the plugin is starting; try again" } };
    return handleInbound(pluginCtx, input, configuredCompanies);
  },

  async onValidateConfig(config) {
    const { webhooks, errors } = readWebhooks(config);
    const inbound = readInbound(config);
    errors.push(...inbound.errors);
    const warnings = webhooks.length === 0 && inbound.webhooks.length === 0 && errors.length === 0 ? ["No webhooks are configured yet."] : [];
    for (const webhook of webhooks) {
      if (!webhook.enabled) warnings.push(`Webhook "${webhook.name}" is disabled.`);
      if (new URL(webhook.url).protocol === "http:") warnings.push(`Webhook "${webhook.name}" posts over plain http.`);
    }
    for (const webhook of inbound.webhooks) {
      if (!webhook.enabled) warnings.push(`Inbound webhook "${webhook.name}" is disabled.`);
    }
    if (inbound.webhooks.length > 0 && !inbound.baseUrl) warnings.push("Set the public base URL to see the inbound webhooks' signed URLs.");
    return { ok: errors.length === 0, errors, warnings };
  },

  async onShutdown() {
    stopAllScripts();
  },

  async onHealth() {
    return { status: "ok", message: "Event webhooks ready" };
  },
});

export default plugin;
export { handleEvent, retryDue };
runWorker(plugin, import.meta.url);
