import { z } from "zod";
import { centsToUnits, normalizeCents } from "./money.js";

export const exactCentsSchema = z.union([z.string().max(160), z.number().finite()]).transform((value, ctx) => {
  try {
    if ((typeof value === "number" ? value < 0 : value.startsWith("-")) || centsToUnits(value) < 0n) throw new Error("Money cannot be negative");
    return normalizeCents(value);
  } catch (error) {
    ctx.addIssue({ code: "custom", message: error instanceof Error ? error.message : "Invalid money" });
    return z.NEVER;
  }
});
export const pricingProvenanceSchema = z.object({
  source: z.enum(["provider_reported", "provider_invoice", "operator", "rate_card", "unknown"]).default("unknown"),
  version: z.string().max(100).optional(),
  evidence: z.string().max(1000).optional(),
  inputCentsPerMillion: exactCentsSchema.optional(),
  cachedInputCentsPerMillion: exactCentsSchema.optional(),
  outputCentsPerMillion: exactCentsSchema.optional(),
  cacheWriteCentsPerMillion: exactCentsSchema.optional(),
  serviceTier: z.string().max(50).optional(),
  contextTier: z.enum(["short", "long"]).optional(),
});
export const importBillingInvoiceSchema = z.object({
  biller: z.string().trim().min(1).max(150),
  externalId: z.string().trim().min(1).max(200),
  currency: z.string().regex(/^[A-Za-z]{3}$/).transform(value => value.toUpperCase()),
  lines: z.array(z.object({
    externalId: z.string().trim().min(1).max(200),
    kind: z.enum(["inference", "fee", "credit"]).default("inference"),
    amountCents: exactCentsSchema,
    occurredAt: z.iso.datetime({ offset: true }),
    costEventId: z.string().uuid().optional(),
    runId: z.string().uuid().optional(),
    providerRequestId: z.string().min(1).max(250).optional(),
    model: z.string().min(1).max(250).optional(),
    pricing: pricingProvenanceSchema.optional(),
  })).min(1).max(2000),
}).superRefine((invoice, ctx) => {
  if (new Set(invoice.lines.map(line => line.externalId)).size !== invoice.lines.length)
    ctx.addIssue({ code: "custom", path: ["lines"], message: "Invoice line identifiers must be unique" });
});
export const adjustCostSchema = z.object({
  idempotencyKey: z.string().trim().min(1).max(200),
  expectedCents: exactCentsSchema,
  correctedCents: exactCentsSchema,
  invoiceLineId: z.string().uuid().optional(),
  reason: z.string().trim().min(1).max(1000),
  pricing: pricingProvenanceSchema,
});
export const repairAccountingSchema = z.object({ fingerprint: z.string().regex(/^[a-f0-9]{64}$/), reason: z.string().trim().min(1).max(1000) });
export const retryAccountingSchema = z.object({ runId: z.string().uuid() });
/** Up to 31 completed UTC days; `to` is exclusive. */
function completedUtcDays(input: { from: string; to: string }, ctx: z.RefinementCtx) {
  const duration = Date.parse(input.to) - Date.parse(input.from);
  if (duration <= 0 || duration > 31 * 86400000 || Date.parse(input.to) > Math.floor(Date.now() / 86400000) * 86400000)
    ctx.addIssue({ code: "custom", message: "Choose up to 31 completed UTC days; the end date is exclusive." });
}
/** OpenAI or Anthropic: an organization's cost report, read with a company admin credential, for chosen projects or workspaces. */
export const importOrganizationCostsSchema = z.object({
  provider: z.enum(["openai", "anthropic"]),
  secretId: z.string().uuid(),
  accountId: z.string().trim().min(1).max(150).regex(/^[a-zA-Z0-9_-]+$/),
  scopeIds: z.array(z.string().trim().min(1).max(150)).min(1).max(25),
  from: z.iso.date(),
  to: z.iso.date(),
}).superRefine((input, ctx) => {
  completedUtcDays(input, ctx);
  if (new Set(input.scopeIds).size !== input.scopeIds.length)
    ctx.addIssue({ code: "custom", message: "Project/workspace identifiers must be unique." });
});
/**
 * Azure AI Foundry: Azure's daily charges for the resource behind one of the company's Foundry connections, read with
 * the Paperclip host's Azure CLI sign-in. Azure bills per resource, so this is every charge on that resource.
 */
export const importAzureFoundryCostsSchema = z.object({
  provider: z.literal("azure_foundry"),
  connectionId: z.string().uuid(),
  from: z.iso.date(),
  to: z.iso.date(),
}).superRefine(completedUtcDays);
export const importProviderCostsSchema = z.discriminatedUnion("provider", [importOrganizationCostsSchema, importAzureFoundryCostsSchema]);
export type ImportProviderCosts = z.input<typeof importProviderCostsSchema>;
export type ImportOrganizationCosts = z.input<typeof importOrganizationCostsSchema>;
export type ImportAzureFoundryCosts = z.input<typeof importAzureFoundryCostsSchema>;
/** What a provider cost import changed: the days it read, and the finance events it recorded for days whose total moved. */
export interface ProviderCostImportResult {
  daysRead: number;
  eventsCreated: number;
}
/**
 * Re-records agent runs that reached a company's Azure AI Foundry resource before the company had a Foundry connection.
 * Claude Code's own Foundry settings sent those runs, so their charges were recorded as Anthropic subscription usage
 * with no cost. Each charge in the period becomes a metered Foundry charge at the cost its run reported, split per model
 * as run accounting splits it. A dry run, the default, reports the changes and writes nothing.
 */
export const reclassifyFoundryCostsSchema = z.object({
  connectionId: z.string().uuid(),
  from: z.iso.date(),
  to: z.iso.date(),
  reason: z.string().trim().min(1).max(1000),
  dryRun: z.boolean().default(true),
}).superRefine((input, ctx) => {
  if (Date.parse(input.to) <= Date.parse(input.from))
    ctx.addIssue({ code: "custom", path: ["to"], message: "The end date must be after the start date; it is exclusive." });
});
export type ReclassifyFoundryCosts = z.input<typeof reclassifyFoundryCostsSchema>;
/** Why a charge in the period was left as it is. */
export type FoundryCostReclassificationSkip =
  /** The run's usage reports no cost. */
  | "no_reported_cost"
  /** The run's final usage never arrived, so its charge was settled without a receipt. */
  | "receipt_unavailable"
  /** The charge's model or tokens differ from its run's usage, or it isn't a charge run accounting records. */
  | "usage_mismatch";
/** A Foundry cost reclassification's changes: in a dry run, the changes it would make. Amounts are exact cents. */
export interface FoundryCostReclassification {
  dryRun: boolean;
  connectionId: string;
  from: string;
  to: string;
  /** The Anthropic subscription charges of agent runs in the period. */
  matchedEvents: number;
  /** The charges re-recorded as metered Foundry charges, or that a dry run would re-record. */
  reclassifiedEvents: number;
  totalCents: string;
  agents: Array<{ agentId: string; events: number; cents: string }>;
  months: Array<{ month: string; events: number; cents: string }>;
  skippedEvents: number;
  /** The first 100 skipped charges. */
  skipped: Array<{ eventId: string; runId: string | null; reason: FoundryCostReclassificationSkip }>;
}
export type ImportBillingInvoice = z.input<typeof importBillingInvoiceSchema>;
export type AdjustCost = z.input<typeof adjustCostSchema>;
export interface AccountingFinding {
  kind: "company_projection" | "agent_projection" | "runtime_projection" | "missing_receipt" | "missing_acknowledgement" | "legacy_runtime" | "receipt_mismatch";
  entityId: string;
  repairable: boolean;
  actual: Record<string, string>;
  expected: Record<string, string>;
}
export interface AccountingInspection {
  companyId: string;
  fingerprint: string;
  findings: AccountingFinding[];
  checkedAt: string;
}
export interface AccountingHealth {
  companyId: string;
  pendingRunCount: number;
  unpricedEventCount: number;
  oldestPendingAt: string | null;
  pendingCancellationCount: number;
  heldReservationCents: string;
  items: Array<{ runId: string | null; costEventId?: string; agentId: string | null; state: "waiting_for_receipt" | "retryable" | "unpriced"; lastError: string | null; attempts: number; since: string; lastAttemptAt: string | null }>;
}
export interface BillingInvoice {
  id: string; companyId: string; biller: string; externalId: string; currency: string; createdAt: string;
}
export interface CostAdjustment {
  id: string;
  companyId: string;
  costEventId: string;
  invoiceLineId: string | null;
  idempotencyKey: string;
  receiptHash: string;
  previousCents: string;
  correctedCents: string;
  previousStatus: string;
  previousPricing: Record<string, unknown>;
  previousUsageJson?: Record<string, unknown> | null;
  pricing: Record<string, unknown>;
  reason: string;
  actorId: string;
  createdAt: string;
}
export interface BillingReconciliation {
  invoice: BillingInvoice;
  lines: Array<{ id: string; externalId: string; kind: string; amountCents: string; status: string;
    matchedEventId: string | null; recordedCents: string | null; differenceCents: string | null }>;
}
