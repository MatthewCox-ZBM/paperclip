import type { AdapterBillingType } from "@paperclipai/adapter-utils";
import { aiRoutingBiller } from "@paperclipai/shared";
import { parseObject } from "@paperclipai/adapter-utils/server-utils";

export function resolveManagedApiKeyBilling(
  config: Record<string, unknown>,
): { provider: string; biller: string; billingType: AdapterBillingType; preferRequestedModel: true } | null {
  const connection = parseObject(config.managedAiConnection);
  const provider = typeof connection.provider === "string" ? connection.provider.trim() : "";
  if (connection.method !== "api_key" || !provider) return null;
  return {
    provider,
    biller: aiRoutingBiller(config.managedAiRouting) ?? provider,
    billingType: "metered_api",
    preferRequestedModel: true,
  };
}

/**
 * The cloud Claude Code's own env sends it to, by the switches Claude Code reads: Amazon Bedrock for
 * `CLAUDE_CODE_USE_BEDROCK` (or a Bedrock base URL), Azure AI Foundry for `CLAUDE_CODE_USE_FOUNDRY`. Null when the env
 * names neither, so Claude Code calls Anthropic. `readEnvValue` returns a variable's trimmed value, or "" when unset.
 */
export function claudeEnvCloudRoute(readEnvValue: (key: string) => string): "bedrock" | "azure_foundry" | null {
  const switchedOn = (key: string) => ["1", "true"].includes(readEnvValue(key));
  if (switchedOn("CLAUDE_CODE_USE_BEDROCK") || readEnvValue("ANTHROPIC_BEDROCK_BASE_URL")) return "bedrock";
  if (switchedOn("CLAUDE_CODE_USE_FOUNDRY")) return "azure_foundry";
  return null;
}

/**
 * Who bills a Claude Code run configured by env alone, and how: the cloud its env routes it to bills metered usage
 * (`aws_bedrock`, `azure_foundry`); otherwise Anthropic bills an API key's usage, and anything else is a subscription.
 */
export function resolveEnvBillingIdentity(
  readEnvValue: (key: string) => string,
): { provider: string; biller: string; billingType: AdapterBillingType } {
  const route = claudeEnvCloudRoute(readEnvValue);
  const billingType: AdapterBillingType = route
    ? "metered_api"
    : readEnvValue("ANTHROPIC_API_KEY")
    ? "api"
    : "subscription";
  return {
    provider: "anthropic",
    biller: (route && aiRoutingBiller({ kind: route })) ?? "anthropic",
    billingType,
  };
}
