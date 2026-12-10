// Azure's own charges for the Azure AI Foundry resource behind one of a company's Foundry connections, imported as a
// provider cost report beside Paperclip's per-run estimates. Azure bills a Foundry resource as a whole (Claude through
// Anthropic's Marketplace plans, other models as Azure meters) and its billing lines name no deployment or caller, so
// the report is every usage charge on the resource: exact for a resource only Paperclip uses, the whole resource's
// total for a shared one. It is read with the Paperclip host's Azure CLI sign-in, like the connection itself:
// Resource Graph finds the resource from the connection's endpoint, and Cost Management returns its daily charges.
import { and, asc, eq, gte, inArray, isNotNull, lt, sql } from "drizzle-orm";
import { z } from "zod";
import { costAdjustments, costEvents, heartbeatRuns, toolConnections, type Db } from "@paperclipai/db";
import {
  aiConnectionMetadataSchema,
  centsToUnits,
  importAzureFoundryCostsSchema,
  normalizeCents,
  reclassifyFoundryCostsSchema,
  unitsToCents,
  usdToUnits,
  type AiProviderRouting,
  type FoundryCostReclassification,
  type FoundryCostReclassificationSkip,
  type ImportAzureFoundryCosts,
  type ProviderCostImportResult,
  type ReclassifyFoundryCosts,
} from "@paperclipai/shared";
import { withAccountingReadSnapshot, withAccountingTransaction } from "./accounting-transaction.js";
import { logActivity } from "./activity-log.js";
import { AzureCliTokenError, getAzureManagementTokenSource, type AzureCliTokenSource } from "./azure-cli-token.js";
import { queueBudgetEvaluation } from "./budget-evaluation-work.js";
import { DELIVERY_QUEUES, notifyDeliveryWork } from "./delivery-work-notifications.js";
import { foundryHostSignInFailure } from "./foundry-host-sign-in.js";
import { applyProviderDailyCosts, readBoundedJson, snapshotRevisions, type DailyProviderCost } from "./provider-billing-import.js";
import { receiptFingerprint } from "./receipt-fingerprint.js";
import { reportedRunCostUsd, runCostCharges, type RunCostCharge } from "./run-cost-accounting.js";
import { conflict, notFound, tooManyRequests, unprocessable } from "../errors.js";

/** The biller Foundry spend is recorded under: run costs get the same from `aiRoutingBiller`. */
const AZURE_FOUNDRY_BILLER = "azure_foundry";
const ARM = "https://management.azure.com";
const RESOURCE_GRAPH_API_VERSION = "2022-10-01";
const COST_MANAGEMENT_API_VERSION = "2023-11-01";
const MAX_COST_PAGES = 20;
const DAY_MS = 86_400_000;
/** Endpoints of a Foundry (AI Services) resource; the label before the suffix is the resource's custom subdomain. */
const FOUNDRY_HOST_SUFFIXES = [".services.ai.azure.com", ".cognitiveservices.azure.com", ".openai.azure.com"];

/** The Azure resource a Foundry connection routes to. */
export interface FoundryResource {
  id: string;
  name: string;
  subscriptionId: string;
}

/**
 * The custom subdomain in a Foundry resource endpoint such as `https://<resource>.services.ai.azure.com`, which names
 * its Azure resource; undefined for any other host. Azure allows letters, digits, and hyphens, so the value is safe to
 * place in a Resource Graph query.
 */
export function foundryResourceSubdomain(baseUrl: string | undefined): string | undefined {
  let host: string;
  try {
    host = new URL(baseUrl ?? "").hostname.toLowerCase();
  } catch {
    return undefined;
  }
  const suffix = FOUNDRY_HOST_SUFFIXES.find((candidate) => host.endsWith(candidate));
  const subdomain = suffix ? host.slice(0, -suffix.length) : "";
  return /^[a-z0-9][a-z0-9-]{1,63}$/.test(subdomain) ? subdomain : undefined;
}

/** Seconds Azure asked a throttled caller to wait: the largest of `retry-after` and Cost Management's own retry headers. */
function retryAfterSeconds(headers: Headers): number | undefined {
  let seconds: number | undefined;
  headers.forEach((value, name) => {
    const parsed = Number(value);
    if (name.toLowerCase().endsWith("retry-after") && Number.isFinite(parsed) && parsed > 0) seconds = Math.max(seconds ?? 0, parsed);
  });
  return seconds;
}

/** What every Azure Resource Manager request in one import shares. */
export interface AzureArmCall {
  fetcher: typeof fetch;
  tokens: AzureCliTokenSource;
  token: string;
  tenantId: string | undefined;
  signal: AbortSignal;
}

/** One Azure Resource Manager POST, its failures told in terms an operator can act on. */
async function armPost(call: AzureArmCall, url: string, body: unknown, service: string, accessHint: string): Promise<unknown> {
  const response = await call.fetcher(url, {
    method: "POST",
    headers: { Authorization: `Bearer ${call.token}`, "Content-Type": "application/json", "User-Agent": "Paperclip/1.0 (https://paperclip.ing)" },
    body: JSON.stringify(body),
    signal: call.signal,
    redirect: "error",
  });
  if (response.ok && response.body) return readBoundedJson(response.body);
  await response.body?.cancel().catch(() => undefined);
  if (response.status === 429) {
    const wait = retryAfterSeconds(response.headers);
    throw tooManyRequests(`Azure ${service} is limiting requests. Try again ${wait ? `in ${Math.ceil(wait)} seconds` : "in a minute"}.`, { code: "azure_rate_limited" });
  }
  if (response.status === 401) {
    // A revoked token: the next attempt gets a new one.
    call.tokens.forget(call.token, call.tenantId);
    throw unprocessable("Azure refused the Paperclip host's sign-in token. Try again; if it fails again, run az login on the host.", { code: "azure_token_refused" });
  }
  if (response.status === 403) throw unprocessable(accessHint, { code: "azure_access_denied" });
  throw unprocessable(`Azure ${service} did not answer (HTTP ${response.status}). Try again shortly.`, { code: "azure_unavailable" });
}

const resourceGraphReply = z.object({
  data: z.array(z.object({ id: z.string().min(1), name: z.string().min(1).max(150), subscriptionId: z.string().uuid() })).max(10),
});

/** Finds the resource whose custom subdomain is `subdomain`, among every subscription the host's sign-in can read. */
export async function locateFoundryResource(call: AzureArmCall, subdomain: string): Promise<FoundryResource> {
  const query = "resources | where type =~ 'microsoft.cognitiveservices/accounts'"
    + ` and tolower(tostring(properties.customSubDomainName)) == '${subdomain}' | project id, name, subscriptionId`;
  const reply = resourceGraphReply.safeParse(await armPost(call, `${ARM}/providers/Microsoft.ResourceGraph/resources?api-version=${RESOURCE_GRAPH_API_VERSION}`,
    { query }, "Resource Graph", "The Azure CLI sign-in on the Paperclip host cannot query Azure Resource Graph."));
  if (!reply.success) throw unprocessable("Azure Resource Graph returned an unexpected answer.", { code: "azure_unexpected_reply" });
  if (reply.data.data.length !== 1) {
    throw unprocessable(reply.data.data.length === 0
      ? `The Azure CLI sign-in on the Paperclip host cannot see the Foundry resource ${subdomain}. It needs the Reader role on the resource or its subscription.`
      : `More than one Azure resource uses the subdomain ${subdomain}.`, { code: "azure_resource_not_found" });
  }
  return reply.data.data[0]!;
}

const costQueryReply = z.object({
  properties: z.object({
    nextLink: z.string().url().max(4000).nullable().optional(),
    columns: z.array(z.object({ name: z.string() })).max(20),
    rows: z.array(z.array(z.unknown())).max(5000),
  }),
});

/**
 * The resource's usage charges for each UTC day of [from, to), as Azure Cost Management reports them in USD. A day
 * with no charges is zero. Every page is read and checked before anything is returned.
 */
export async function fetchAzureFoundryDailyCosts(call: AzureArmCall, resource: FoundryResource, period: { from: string; to: string }): Promise<DailyProviderCost[]> {
  const from = Date.parse(`${period.from}T00:00:00.000Z`), to = Date.parse(`${period.to}T00:00:00.000Z`);
  const lastDay = new Date(to - DAY_MS).toISOString().slice(0, 10);
  const body = {
    type: "ActualCost",
    timeframe: "Custom",
    timePeriod: { from: `${period.from}T00:00:00Z`, to: `${lastDay}T23:59:59Z` },
    dataset: {
      granularity: "Daily",
      aggregation: { cost: { name: "Cost", function: "Sum" } },
      filter: { and: [
        { dimensions: { name: "ResourceId", operator: "In", values: [resource.id.toLowerCase()] } },
        // Usage only: purchases and refunds are not charges for using this resource.
        { dimensions: { name: "ChargeType", operator: "In", values: ["Usage"] } },
      ] },
    },
  };
  const totals = new Map<string, bigint>();
  for (let time = from; time < to; time += DAY_MS) totals.set(new Date(time).toISOString().slice(0, 10), 0n);
  const accessHint = `The Azure CLI sign-in on the Paperclip host cannot read costs for subscription ${resource.subscriptionId}. It needs the Cost Management Reader or Reader role there.`;
  let url = `${ARM}/subscriptions/${resource.subscriptionId}/providers/Microsoft.CostManagement/query?api-version=${COST_MANAGEMENT_API_VERSION}`;
  const visited = new Set<string>();
  for (let page = 0; page < MAX_COST_PAGES; page++) {
    visited.add(url);
    const reply = costQueryReply.safeParse(await armPost(call, url, body, "Cost Management", accessHint));
    if (!reply.success) throw unprocessable("Azure Cost Management returned an unexpected answer.", { code: "azure_unexpected_reply" });
    const { columns, rows, nextLink } = reply.data.properties;
    const column = (name: string) => columns.findIndex((entry) => entry.name.toLowerCase() === name.toLowerCase());
    const costAt = column("Cost"), dateAt = column("UsageDate"), currencyAt = column("Currency");
    if (costAt < 0 || dateAt < 0 || currencyAt < 0) throw unprocessable("Azure Cost Management returned an unexpected answer.", { code: "azure_unexpected_reply" });
    for (const row of rows) {
      const cost = row[costAt], date = String(row[dateAt]), currency = row[currencyAt];
      const day = /^\d{8}$/.test(date) ? `${date.slice(0, 4)}-${date.slice(4, 6)}-${date.slice(6, 8)}` : "";
      if (!totals.has(day)) throw unprocessable("Azure Cost Management returned a day outside the requested period.", { code: "azure_unexpected_reply" });
      if (typeof currency !== "string" || currency.toUpperCase() !== "USD") throw unprocessable("Only USD provider cost reports are supported.", { code: "azure_currency_unsupported" });
      if (typeof cost !== "number" || !Number.isFinite(cost) || cost < 0) throw unprocessable("Azure Cost Management returned an invalid charge.", { code: "azure_unexpected_reply" });
      totals.set(day, totals.get(day)! + usdToUnits(cost));
    }
    if (!nextLink) return [...totals].map(([day, units]) => ({ day, scopeId: resource.name, amountCents: unitsToCents(units) }));
    if (!nextLink.startsWith(`${ARM}/`) || visited.has(nextLink)) throw unprocessable("Azure Cost Management returned an invalid next page.", { code: "azure_unexpected_reply" });
    url = nextLink;
  }
  throw unprocessable("Azure Cost Management's report exceeded the page limit; import a shorter period.", { code: "azure_unexpected_reply" });
}

/** The company's Foundry connection's routing; not found for another company's connection or any other kind. */
async function foundryConnectionRouting(db: Db, companyId: string, connectionId: string): Promise<AiProviderRouting> {
  const [row] = await db.select({ purpose: toolConnections.connectionPurpose, config: toolConnections.config }).from(toolConnections)
    .where(and(eq(toolConnections.companyId, companyId), eq(toolConnections.id, connectionId)));
  const metadata = row?.purpose === "ai" ? aiConnectionMetadataSchema.safeParse(row.config?.ai) : undefined;
  if (!metadata?.success || metadata.data.routing?.kind !== "azure_foundry") throw notFound("Azure AI Foundry connection not found");
  return metadata.data.routing;
}

export interface AzureFoundryCostImportDeps {
  /** Azure Resource Manager tokens; the host's Azure CLI sign-in when absent. */
  tokens?: AzureCliTokenSource;
  fetch?: typeof fetch;
}

/**
 * Imports Azure's daily usage charges for the resource behind the company's Foundry connection, for up to 31 completed
 * UTC days. Each day is stored once per company, subscription, and resource, and a later import records only the change,
 * as a correction, so Azure's late-settling charges are picked up by importing the days again.
 */
export async function importAzureFoundryDailyCosts(db: Db, companyId: string, raw: ImportAzureFoundryCosts, actorId: string,
  deps: AzureFoundryCostImportDeps = {}): Promise<ProviderCostImportResult> {
  const input = importAzureFoundryCostsSchema.parse(raw);
  const routing = await foundryConnectionRouting(db, companyId, input.connectionId);
  const subdomain = foundryResourceSubdomain(routing.baseUrl);
  if (!subdomain) {
    throw unprocessable("This Foundry connection's endpoint is not an Azure resource address such as https://<resource>.services.ai.azure.com, so its charges cannot be found.",
      { code: "azure_resource_not_found" });
  }
  const tokens = deps.tokens ?? getAzureManagementTokenSource();
  let token: string;
  try {
    token = await tokens.getToken(routing.tenantId);
  } catch (error) {
    if (error instanceof AzureCliTokenError) throw foundryHostSignInFailure(error);
    throw error;
  }
  const call: AzureArmCall = { fetcher: deps.fetch ?? fetch, tokens, token, tenantId: routing.tenantId, signal: AbortSignal.timeout(60_000) };
  const resource = await locateFoundryResource(call, subdomain);
  const account = { provider: AZURE_FOUNDRY_BILLER, accountId: resource.subscriptionId };
  const expectedRevisions = await snapshotRevisions(db, companyId, account, [resource.name], input);
  const daily = await fetchAzureFoundryDailyCosts(call, resource, input);
  return applyProviderDailyCosts(db, companyId, account, daily, actorId, expectedRevisions);
}

// Agent runs that reached the Foundry resource before the company had a Foundry connection: Claude Code's own Foundry
// settings sent them, so the adapter reported them as Anthropic subscription usage and accounting recorded each charge
// at no cost. Their usage still reports what each run cost, the figure a metered Foundry run is charged, so each charge
// can be re-recorded as the Foundry charge run cost accounting would have recorded.

/** The biller and billing type a reclassified charge was recorded under, and those it is re-recorded under. */
const RECLASSIFIED_FROM = { biller: "anthropic", billingType: "subscription_included" } as const;
const RECLASSIFIED_TO = { biller: AZURE_FOUNDRY_BILLER, billingType: "metered_api" } as const;
const SKIPPED_SHOWN = 100;

interface ReclassifiedCharge {
  event: { id: string; agentId: string | null; projectId: string | null; costCents: string; costStatus: string;
    pricingProvenance: Record<string, unknown> | null; occurredAt: Date };
  cents: string;
}
interface ReclassificationPlan {
  matched: number;
  charges: ReclassifiedCharge[];
  skipped: FoundryCostReclassification["skipped"];
}

/** The charges run cost accounting records for a run's usage when the run is charged the cost its usage reports. */
function reportedRunCharges(runId: string, usageJson: unknown): Map<string, RunCostCharge> | FoundryCostReclassificationSkip {
  const usage = usageJson && typeof usageJson === "object" && !Array.isArray(usageJson) ? usageJson as Record<string, unknown> : {};
  if (usage.accountingReceiptUnavailable === true) return "receipt_unavailable";
  const costUsd = reportedRunCostUsd(usage);
  if (costUsd === null) return "no_reported_cost";
  return new Map(runCostCharges(runId, usage, costUsd, usdToUnits(costUsd)).map(charge => [charge.idempotencyKey, charge]));
}

/**
 * The company's agent run charges in [from, to) recorded as Anthropic subscription usage, each priced at the charge
 * its run's usage reports. A charge whose model or tokens differ from its run's usage, or that isn't one of the run's
 * charges, is skipped. With `lock`, the runs and then their charges are locked, in the order run settlement uses.
 */
async function planFoundryReclassification(tx: Db, companyId: string, period: { from: string; to: string }, lock: boolean): Promise<ReclassificationPlan> {
  const inPeriod = and(
    eq(costEvents.companyId, companyId), eq(costEvents.usageKind, "agent"), eq(costEvents.provider, "anthropic"),
    eq(costEvents.biller, RECLASSIFIED_FROM.biller), eq(costEvents.billingType, RECLASSIFIED_FROM.billingType),
    isNotNull(costEvents.heartbeatRunId),
    gte(costEvents.occurredAt, new Date(`${period.from}T00:00:00.000Z`)), lt(costEvents.occurredAt, new Date(`${period.to}T00:00:00.000Z`)),
  );
  const runQuery = tx.select({ id: heartbeatRuns.id, usageJson: heartbeatRuns.usageJson }).from(heartbeatRuns)
    .where(and(eq(heartbeatRuns.companyId, companyId),
      inArray(heartbeatRuns.id, tx.select({ id: costEvents.heartbeatRunId }).from(costEvents).where(inPeriod))))
    .orderBy(asc(heartbeatRuns.id));
  const runs = lock ? await runQuery.for("update") : await runQuery;
  const eventQuery = tx.select({
    id: costEvents.id, agentId: costEvents.agentId, projectId: costEvents.projectId, heartbeatRunId: costEvents.heartbeatRunId,
    idempotencyKey: costEvents.idempotencyKey, model: costEvents.model, inputTokens: costEvents.inputTokens,
    cachedInputTokens: costEvents.cachedInputTokens, outputTokens: costEvents.outputTokens,
    costCents: sql<string>`${costEvents.costCents}::text`, costStatus: costEvents.costStatus,
    pricingProvenance: costEvents.pricingProvenance, occurredAt: costEvents.occurredAt,
  }).from(costEvents).where(inPeriod).orderBy(asc(costEvents.id));
  const events = lock ? await eventQuery.for("update") : await eventQuery;

  const usageByRun = new Map(runs.map(run => [run.id, run.usageJson]));
  const chargesByRun = new Map<string, Map<string, RunCostCharge> | FoundryCostReclassificationSkip>();
  const plan: ReclassificationPlan = { matched: events.length, charges: [], skipped: [] };
  for (const event of events) {
    const runId = event.heartbeatRunId!;
    if (!chargesByRun.has(runId)) chargesByRun.set(runId, reportedRunCharges(runId, usageByRun.get(runId)));
    const charges = chargesByRun.get(runId)!;
    if (typeof charges === "string") {
      plan.skipped.push({ eventId: event.id, runId, reason: charges });
      continue;
    }
    const charge = event.idempotencyKey ? charges.get(event.idempotencyKey) : undefined;
    if (!charge || charge.model !== event.model || charge.inputTokens !== event.inputTokens
      || charge.cachedInputTokens !== event.cachedInputTokens || charge.outputTokens !== event.outputTokens) {
      plan.skipped.push({ eventId: event.id, runId, reason: "usage_mismatch" });
      continue;
    }
    plan.charges.push({ event, cents: unitsToCents(charge.units) });
  }
  return plan;
}

function reclassificationSummary(input: { connectionId: string; from: string; to: string; dryRun: boolean },
  plan: ReclassificationPlan): FoundryCostReclassification {
  const agents = new Map<string, { events: number; units: bigint }>();
  const months = new Map<string, { events: number; units: bigint }>();
  let total = 0n;
  for (const { event, cents } of plan.charges) {
    const units = centsToUnits(cents);
    total += units;
    for (const [totals, key] of [[agents, event.agentId ?? ""], [months, event.occurredAt.toISOString().slice(0, 7)]] as const) {
      const entry = totals.get(key) ?? { events: 0, units: 0n };
      totals.set(key, { events: entry.events + 1, units: entry.units + units });
    }
  }
  return {
    dryRun: input.dryRun, connectionId: input.connectionId, from: input.from, to: input.to,
    matchedEvents: plan.matched, reclassifiedEvents: plan.charges.length, totalCents: unitsToCents(total),
    agents: [...agents].sort(([a, x], [b, y]) => (y.units > x.units ? 1 : y.units < x.units ? -1 : a.localeCompare(b)))
      .map(([agentId, entry]) => ({ agentId, events: entry.events, cents: unitsToCents(entry.units) })),
    months: [...months].sort(([a], [b]) => a.localeCompare(b))
      .map(([month, entry]) => ({ month, events: entry.events, cents: unitsToCents(entry.units) })),
    skippedEvents: plan.skipped.length, skipped: plan.skipped.slice(0, SKIPPED_SHOWN),
  };
}

/**
 * Re-records the company's agent run charges in [from, to) that reached the resource behind its Foundry connection
 * before the company used the connection: each Anthropic subscription charge becomes a metered Foundry charge at the
 * cost its run reported. A dry run reports the charges and changes nothing. Otherwise every charge changes in one
 * transaction, each with a cost adjustment keeping its previous amount, status and pricing; its reported cost stays
 * the run's receipt (no cost), so accounting inspection still matches the run. One activity entry records the change,
 * and the agents' budgets are evaluated again. Charges already re-recorded no longer match, so running it again changes
 * nothing.
 */
export async function reclassifyFoundryRunCosts(db: Db, companyId: string, raw: ReclassifyFoundryCosts, actorId: string): Promise<FoundryCostReclassification> {
  const input = reclassifyFoundryCostsSchema.parse(raw);
  const routing = await foundryConnectionRouting(db, companyId, input.connectionId);
  if (input.dryRun) {
    const plan = await withAccountingReadSnapshot(db, companyId, tx => planFoundryReclassification(tx, companyId, input, false));
    return reclassificationSummary(input, plan);
  }
  return withAccountingTransaction(db, companyId, async (tx, publications) => {
    const plan = await planFoundryReclassification(tx, companyId, input, true);
    const summary = reclassificationSummary(input, plan);
    if (plan.charges.length === 0) return summary;
    const pricing = {
      source: "provider_reported", version: "accounting-receipt/v1",
      evidence: `Re-recorded from ${RECLASSIFIED_FROM.biller} ${RECLASSIFIED_FROM.billingType}: Claude Code's Foundry settings sent this run to the `
        + `Azure AI Foundry resource ${routing.baseUrl ?? ""} before the company used Foundry connection ${input.connectionId}; `
        + "the charge is the cost the run reported, split per model as run cost accounting splits it.",
    };
    for (const { event, cents } of plan.charges) {
      const previousCents = normalizeCents(event.costCents);
      const [adjustment] = await tx.insert(costAdjustments).values({
        companyId, costEventId: event.id, idempotencyKey: `foundry-reclassification:${event.id}`,
        receiptHash: receiptFingerprint({ eventId: event.id, previousCents, correctedCents: cents, connectionId: input.connectionId, reason: input.reason }),
        previousCents, correctedCents: cents, previousStatus: event.costStatus, previousPricing: event.pricingProvenance ?? {},
        reason: input.reason, actorId, pricing,
      }).onConflictDoNothing().returning({ id: costAdjustments.id });
      if (!adjustment) throw conflict(`Charge ${event.id} was re-recorded as a Foundry charge before and has changed since; review it first.`);
      await tx.update(costEvents).set({
        biller: RECLASSIFIED_TO.biller, billingType: RECLASSIFIED_TO.billingType, costCents: sql`${cents}::numeric`,
        costStatus: "reported", pricingProvenance: pricing,
      }).where(and(eq(costEvents.companyId, companyId), eq(costEvents.id, event.id)));
    }
    const scopes = new Map(plan.charges.map(({ event }) => [`${event.agentId}:${event.projectId}`, event]));
    for (const event of scopes.values()) await queueBudgetEvaluation(tx, { companyId, agentId: event.agentId, projectId: event.projectId });
    await notifyDeliveryWork(tx, DELIVERY_QUEUES.agentTimers);
    await logActivity(tx, {
      companyId, actorType: "user", actorId, action: "accounting.foundry_costs_reclassified", entityType: "company", entityId: companyId,
      details: {
        connectionId: input.connectionId, from: input.from, to: input.to, reason: input.reason,
        reclassifiedEvents: summary.reclassifiedEvents, totalCents: summary.totalCents, skippedEvents: summary.skippedEvents,
        reclassifiedFrom: RECLASSIFIED_FROM, reclassifiedTo: RECLASSIFIED_TO,
      },
    }, publications);
    return summary;
  });
}
