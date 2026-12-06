import { centsToUnits, unitsToCents, usdToUnits } from "@paperclipai/shared";
import type { AdapterUsageCheckpoint } from "@paperclipai/adapter-utils";
import { priceAnthropicReceipt } from "./anthropic-pricing.js";
import { priceCodexReceipt } from "./codex-pricing.js";
import type { DecisionProviderReceipt } from "./decision-model-provider.js";

const object = (v: unknown): Record<string, unknown> =>
  v && typeof v === "object" && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : {};
const count = (v: unknown) =>
  typeof v === "number" &&
  Number.isSafeInteger(v) &&
  v >= 0 &&
  v <= 2_147_483_647
    ? v
    : null;
export function providerUsageReceipt(result?: unknown): DecisionProviderReceipt {
  const value = object(result),
    usage = object(value.usage),
    response = object(value.response);
  const providerUsage = object(
    object(object(value.providerMetadata).openrouter).usage,
  );
  const raw = object(object(response.body).usage);
  const cost = providerUsage.cost ?? raw.cost ?? object(usage.raw).cost;
  return {
    inputTokens:
      count(usage.inputTokens) ?? count(object(usage.inputTokens).total),
    outputTokens:
      count(usage.outputTokens) ?? count(object(usage.outputTokens).total),
    providerRequestId:
      typeof response.id === "string" ? response.id.slice(0, 250) : null,
    costCents:
      typeof cost === "number" && Number.isFinite(cost) && cost >= 0
        ? unitsToCents(centsToUnits(cost * 100))
        : null,
    costStatus:
      typeof cost === "number" && Number.isFinite(cost) && cost >= 0
        ? "reported"
        : "unpriced",
    pricingProvenance: {
      source:
        typeof cost === "number" && Number.isFinite(cost) && cost >= 0
          ? "provider_reported"
          : "unknown",
    },
  };
}

/**
 * An unpriced text-generation receipt priced from a published rate card: OpenAI's, or Anthropic's, which also covers
 * Claude billed by Azure AI Foundry. `inputTokens` counts cache reads and writes, as the AI SDK reports them. The
 * receipt is unchanged when the provider reported a cost, a count is missing, or no card applies.
 */
export function rateCardReceipt(receipt: DecisionProviderReceipt, input: {
  provider: string; biller: string; model: string; cacheReadTokens?: number; cacheWriteTokens?: number;
}): DecisionProviderReceipt {
  if (receipt.costStatus !== "unpriced" || receipt.inputTokens === null || receipt.outputTokens === null) return receipt;
  const checkpoint: AdapterUsageCheckpoint = {
    complete: true,
    provider: input.provider,
    biller: input.biller,
    model: input.model,
    billingType: "metered_api",
    usageBasis: "per_run",
    usage: {
      inputTokens: receipt.inputTokens - (input.cacheReadTokens ?? 0),
      outputTokens: receipt.outputTokens,
      cachedInputTokens: input.cacheReadTokens,
      cacheWriteTokens: input.cacheWriteTokens,
    },
  };
  const priced = input.provider === "openai" ? priceCodexReceipt(checkpoint) : priceAnthropicReceipt(checkpoint);
  if (priced.costUsdExact == null || priced.pricingProvenance?.source !== "rate_card") return receipt;
  return {
    ...receipt,
    costCents: unitsToCents(usdToUnits(priced.costUsdExact)),
    costStatus: "estimated",
    pricingProvenance: { ...priced.pricingProvenance, source: "rate_card" },
  };
}
