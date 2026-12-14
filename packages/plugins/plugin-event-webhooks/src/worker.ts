import {
  definePlugin, PLUGIN_EVENT_TYPES, runWorker, type PluginContext, type PluginEvent, type PluginPerformActionContext,
} from "@paperclipai/plugin-sdk";
import { allHold, conditionRoots } from "./conditions.js";
import { readWebhooks, type Webhook } from "./config.js";
import {
  changeOf, issueIdOf, pullRequestOf, summarizeIssue, type ChangeSummary, type IssueSummary, type PullRequestSummary,
} from "./context.js";
import {
  alreadyDelivered, attemptDelivery, deliver, pendingKey, recordAttempt, updateState, type PendingDelivery,
} from "./delivery.js";
import { replaceSigningKey } from "./inbound-auth.js";
import { readInbound } from "./inbound-config.js";
import { stopAllScripts } from "./inbound-script.js";
import { forgetInbound, handleInbound, inboundOverview } from "./inbound.js";
import { RETRY_JOB_KEY } from "./manifest.js";
import { forgetPersonal, memberOf, personalOverview, personalWebhooksFor, savePersonalWebhooks, testPersonalWebhook } from "./personal.js";
import { renderTemplate, type TemplateRoot } from "./template.js";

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

/**
 * The company of a call that reads or changes the company webhooks' settings, refused unless the host says the caller
 * may change this plugin's settings: the signed inbound URLs run scripts, so a member can't read them.
 */
function managedCompanyOf(params: Record<string, unknown>, context: PluginPerformActionContext): string {
  if (!context.actor.canManagePluginSettings) {
    throw new Error("Only a person who may change this plugin's settings can see or change the company webhooks.");
  }
  return companyOf(params);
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
  webhook.template.roots.has(root) || webhook.conditions.some((c) => conditionRoots(c).includes(root));

/** The roots known before any lookup: a condition reading only these is tested first. */
const EVENT_ONLY_ROOTS: ReadonlySet<TemplateRoot> = new Set(["event", "webhook", "owner"]);

/** `owner` in a template and conditions: the person a personal webhook belongs to, null for a company webhook. */
const ownerOf = (webhook: Webhook) => (webhook.owner ? { userId: webhook.owner } : null);

/**
 * The webhooks an event may reach, judged on the event alone: enabled, listening for its type, and holding every
 * condition that reads only the event, the webhook and its owner. A busy event type such as issue.updated so costs no
 * issue, pull request or access lookup for the webhooks it doesn't match.
 */
function matchEventOnly(webhooks: Webhook[], event: PluginEvent): Webhook[] {
  const eventOnly = { event, change: null, issue: null, pr: null };
  return webhooks.filter((w) =>
    w.enabled && w.events.includes(event.eventType)
    && allHold(w.conditions.filter((c) => conditionRoots(c).every((root) => EVENT_ONLY_ROOTS.has(root))),
      { ...eventOnly, webhook: { name: w.name }, owner: ownerOf(w) }));
}

/**
 * The personal webhooks an issue event may reach: each owner's access to the issue is asked of the host once per
 * event, and a webhook whose owner can't read the issue (or has left the company) is dropped before anything is
 * rendered. An event without an issue reaches no personal webhook.
 */
async function readablePersonal(ctx: PluginContext, event: PluginEvent, webhooks: Webhook[], issueId: string | null): Promise<Webhook[]> {
  if (webhooks.length === 0) return [];
  if (!issueId) return [];
  const owners = [...new Set(webhooks.map((w) => w.owner!))];
  const allowed = new Set<string>();
  await Promise.all(owners.map(async (owner) => {
    try {
      if (await ctx.issues.canUserRead(issueId, event.companyId, owner)) allowed.add(owner);
    } catch (error) {
      // No answer is a no: nothing is sent.
      ctx.logger.warn(`event webhooks: couldn't check a person's access for ${event.eventType} ${event.eventId}: ${(error as Error).message}`,
        { companyId: event.companyId });
    }
  }));
  return webhooks.filter((w) => allowed.has(w.owner!));
}

async function handleEvent(ctx: PluginContext, event: PluginEvent): Promise<void> {
  const company = matchEventOnly(await webhooksFor(ctx, event.companyId), event);
  const issueId = issueIdOf(event);
  const personal = event.eventType.startsWith("issue.")
    ? await readablePersonal(ctx, event, matchEventOnly(await personalWebhooksFor(ctx, event.companyId), event), issueId)
    : [];
  const matching = [...company, ...personal];
  if (matching.length === 0) return;
  const needIssue = matching.some((w) => reads(w, "issue") || reads(w, "change"));
  const needPr = matching.some((w) => reads(w, "pr"));
  const { change, issue, pr } = await issueContext(ctx, event, needIssue, needPr);
  for (const webhook of matching) {
    const context = { event, change, issue, pr, webhook: { name: webhook.name }, owner: ownerOf(webhook) };
    if (!allHold(webhook.conditions, context)) continue;
    if (await alreadyDelivered(ctx, event.companyId, event.eventId, webhook)) continue;
    const body = JSON.stringify(renderTemplate(webhook.template, context));
    const record = await deliver(ctx, event, webhook, body, issueId);
    if (!record.ok) {
      const who = webhook.owner ? `a personal webhook of ${webhook.owner}` : `"${webhook.name}"`;
      ctx.logger.warn(`event webhooks: ${who} failed for ${event.eventType} ${event.eventId}: ${record.error}`,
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
      const owner = item.owner ?? null;
      const webhooks = owner ? await personalWebhooksFor(ctx, companyId) : await webhooksFor(ctx, companyId);
      const webhook = webhooks.find((w) => w.name === item.webhook && w.owner === owner && w.enabled);
      if (!webhook) {
        ctx.logger.info(`event webhooks: dropped a retry of ${item.eventType} ${item.eventId}: its webhook is gone or disabled`);
        continue;
      }
      // A personal retry is sent only while its owner can still read the issue: leaving the company, or losing access
      // to a private task, stops it. Its secrets are read again by attemptDelivery, so a revoked grant stops it too.
      if (owner && !(item.issueId && await ctx.issues.canUserRead(item.issueId, companyId, owner).catch(() => false))) {
        ctx.logger.info(`event webhooks: dropped a personal retry of ${item.eventType} ${item.eventId}: its owner can't read the issue`);
        continue;
      }
      const result = await attemptDelivery(ctx, companyId, webhook, item, item.body);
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
    // The company webhooks' Inbound tab, on the settings page and on My webhooks: the company comes from the host, not
    // the page, and only for a caller the host lets change this plugin's settings.
    ctx.data.register("inbound.webhooks", async (params, context) => inboundOverview(ctx, managedCompanyOf(params, context)));
    ctx.actions.register("inbound.replace-signing-key", async (params, context) => {
      await replaceSigningKey(ctx, managedCompanyOf(params, context));
      return { replaced: true };
    });
    // The My webhooks page: each call acts for the signed-in member the host names, never for one the page names.
    ctx.data.register("personal.overview", async (_params, context) => {
      const { companyId, userId } = memberOf(context);
      return personalOverview(ctx, companyId, userId, context.actor.canManagePluginSettings);
    });
    ctx.actions.register("personal.save", async (params, context) => {
      const { companyId, userId } = memberOf(context);
      return savePersonalWebhooks(ctx, companyId, userId, params.webhooks);
    });
    ctx.actions.register("personal.test", async (params, context) => {
      const { companyId, userId } = memberOf(context);
      return testPersonalWebhook(ctx, companyId, userId, params.name);
    });
    ctx.logger.info("event webhooks ready");
  },

  async onConfigChanged(_newConfig, context) {
    if (context?.companyId) {
      configCache.delete(context.companyId);
      forgetInbound(context.companyId);
      forgetPersonal(context.companyId);
      configuredCompanies.add(context.companyId);
    } else {
      configCache.clear();
      forgetInbound();
      forgetPersonal();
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
