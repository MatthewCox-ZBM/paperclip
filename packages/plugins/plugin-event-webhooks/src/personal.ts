import type { PluginContext, PluginPerformActionContext, ScopeKey } from "@paperclipai/plugin-sdk";
import { CONDITION_OPERATORS } from "./conditions.js";
import { PERSONAL_EVENT_TYPES, PERSONAL_WEBHOOK_LIMIT, readPersonalWebhooks, type Webhook } from "./config.js";
import { attemptDelivery, personalLogKey, recordAttempt, updateState, type DeliveryRecord } from "./delivery.js";
import { renderTemplate } from "./template.js";
import type { PersonalOverview, PersonalSaveResult, PersonalTestResult, PersonalWebhookInput } from "./settings.js";

/**
 * Personal webhooks: each signed-in member's own webhooks in a company, kept in the plugin's company-scoped state under
 * their user id. Only calls that carry the signed-in member (the My webhooks page's data and actions) read or change
 * them, so nobody, an admin included, sees or edits another person's webhooks.
 */

/** One person's webhooks in a company, as they saved them. */
export const personalWebhooksKey = (companyId: string, userId: string): ScopeKey =>
  ({ scopeKind: "company", scopeId: companyId, stateKey: `personal-webhooks:${userId}` });
/** The people with at least one personal webhook in a company, so an event reads only their lists. */
export const personalOwnersKey = (companyId: string): ScopeKey =>
  ({ scopeKind: "company", scopeId: companyId, stateKey: "personal-webhook-owners" });

/** Each company's personal webhooks by owner, read once and kept until an owner saves (this worker writes them all). */
const cache = new Map<string, Map<string, Webhook[]>>();

/** Drop the cached personal webhooks of one company, or of all: the next event reads them from state again. */
export function forgetPersonal(companyId?: string): void {
  if (companyId) cache.delete(companyId);
  else cache.clear();
}

/** The signed-in member a page call acts for: the host's actor, never the page's params. */
export function memberOf(context: PluginPerformActionContext): { companyId: string; userId: string } {
  const companyId = context.companyId;
  if (!companyId) throw new Error("Select an organization first.");
  if (context.actor.type !== "user" || !context.actor.userId) throw new Error("My webhooks are for a signed-in person.");
  return { companyId, userId: context.actor.userId };
}

async function storedInputs(ctx: PluginContext, companyId: string, userId: string): Promise<PersonalWebhookInput[]> {
  const stored = await ctx.state.get(personalWebhooksKey(companyId, userId));
  return Array.isArray(stored) ? (stored as PersonalWebhookInput[]) : [];
}

/** Every enabled-or-not personal webhook in a company that passes its checks, read from state once per company. */
export async function personalWebhooksFor(ctx: PluginContext, companyId: string): Promise<Webhook[]> {
  let byOwner = cache.get(companyId);
  if (!byOwner) {
    byOwner = new Map();
    const owners = ((await ctx.state.get(personalOwnersKey(companyId))) as string[] | null) ?? [];
    for (const owner of owners) {
      const { webhooks, errors } = readPersonalWebhooks(await storedInputs(ctx, companyId, owner), owner);
      for (const error of errors) ctx.logger.warn(`event webhooks: a personal webhook has a problem: ${error}`, { companyId });
      byOwner.set(owner, webhooks);
    }
    cache.set(companyId, byOwner);
  }
  return [...byOwner.values()].flat();
}

/**
 * The My webhooks page's data: the member's own webhooks and delivery log, and whether the host lets them change the
 * plugin's settings (`canManageCompanyWebhooks`), so the page shows the company webhooks too.
 */
export async function personalOverview(
  ctx: PluginContext, companyId: string, userId: string, canManageCompanyWebhooks: boolean,
): Promise<PersonalOverview> {
  const webhooks = await storedInputs(ctx, companyId, userId);
  const log = ((await ctx.state.get(personalLogKey(companyId, userId))) as DeliveryRecord[] | null) ?? [];
  return {
    webhooks,
    errors: readPersonalWebhooks(webhooks, userId).errors,
    log,
    limit: PERSONAL_WEBHOOK_LIMIT,
    events: [...PERSONAL_EVENT_TYPES],
    operators: [...CONDITION_OPERATORS],
    canManageCompanyWebhooks,
  };
}

/** Save the member's webhooks. Any problem refuses the whole save and nothing changes. */
export async function savePersonalWebhooks(
  ctx: PluginContext, companyId: string, userId: string, raw: unknown,
): Promise<PersonalSaveResult> {
  if (!Array.isArray(raw)) return { saved: false, errors: ["webhooks must be a list"] };
  const { errors } = readPersonalWebhooks(raw, userId);
  if (errors.length > 0) return { saved: false, errors };
  await ctx.state.set(personalWebhooksKey(companyId, userId), raw);
  await updateState<string[]>(ctx, personalOwnersKey(companyId), (owners) => {
    const others = owners.filter((owner) => owner !== userId);
    return raw.length > 0 ? [...others, userId] : others;
  }, []);
  cache.delete(companyId);
  return { saved: true, errors: [] };
}

/**
 * Send one sample event to one of the member's saved webhooks, with their own secrets, and record it in their log. The
 * sample names no real issue, so no access check applies and nothing about the company's issues is sent.
 */
export async function testPersonalWebhook(
  ctx: PluginContext, companyId: string, userId: string, name: unknown,
): Promise<PersonalTestResult> {
  const { webhooks } = readPersonalWebhooks(await storedInputs(ctx, companyId, userId), userId);
  const webhook = webhooks.find((w) => w.name === name);
  if (!webhook) throw new Error(`No saved webhook named "${String(name)}". Save it first.`);
  const now = new Date().toISOString();
  const event = {
    eventId: `test-${Date.now().toString(36)}`,
    eventType: webhook.events[0] ?? "issue.updated",
    occurredAt: now,
    actorId: userId,
    actorType: "user",
    entityId: null,
    entityType: "issue",
    companyId,
    payload: { test: true },
  };
  const context = { event, change: { labelsAdded: [] }, issue: null, pr: null, webhook: { name: webhook.name }, owner: { userId } };
  const body = JSON.stringify(renderTemplate(webhook.template, context));
  const result = await attemptDelivery(ctx, companyId, webhook, event, body);
  // A test is never retried: the person sees its outcome at once and can send another.
  const record = await recordAttempt(ctx, companyId, {
    companyId, webhook: webhook.name, eventId: event.eventId, eventType: event.eventType, body, attempt: 1, owner: userId,
  }, { ...result, retryable: false });
  return { record };
}
