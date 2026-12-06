// Requests the Paperclip server sends to Azure AI Foundry itself (fast responses, responsibility summaries, decisions,
// prompt-injection checks) authenticate with an Entra token from the host's Azure CLI sign-in, the same cached source
// the Foundry inference proxy uses. No agent is involved, so they do not go through the proxy, and the token never
// leaves this process.
import type { AiProviderRouting } from "@paperclipai/shared";
import { getDefaultAzureCliTokenSource, type AzureCliTokenSource } from "./azure-cli-token.js";
import type { DecisionProviderReceipt } from "./decision-model-provider.js";

export interface FoundryServerAuthOptions {
  /** Issues Foundry tokens; the host's Azure CLI unless a test substitutes one. */
  tokens?: AzureCliTokenSource;
  fetch?: typeof fetch;
}

export interface FoundryServerAuth {
  /** A Foundry token for the first request. */
  token: string;
  /** Sends a request and, when Foundry refuses its token (401), sends it once more with a new one. */
  fetch: typeof fetch;
}

/** Throws when the host's Azure CLI cannot issue a token; nothing has reached Foundry then. */
export async function foundryServerAuth(
  routing: Pick<AiProviderRouting, "tenantId">,
  options: FoundryServerAuthOptions = {},
): Promise<FoundryServerAuth> {
  const tokens = options.tokens ?? getDefaultAzureCliTokenSource();
  const inner = options.fetch ?? globalThis.fetch;
  const token = await tokens.getToken(routing.tenantId);
  const renewing: typeof fetch = async (url, init) => {
    const response = await inner(url, init);
    if (response.status !== 401) return response;
    const headers = new Headers(init?.headers);
    const refused = headers.get("authorization")?.replace(/^Bearer\s+/i, "") ?? "";
    tokens.forget(refused, routing.tenantId);
    let fresh: string;
    try {
      fresh = await tokens.getToken(routing.tenantId);
    } catch {
      return response;
    }
    if (fresh === refused) return response;
    await response.body?.cancel();
    headers.set("authorization", `Bearer ${fresh}`);
    return inner(url, { ...init, headers });
  };
  return { token, fetch: renewing };
}

/** The receipt of a request the host's Azure CLI could not authenticate: nothing reached Foundry and nothing is charged. */
export function foundryTokenUnavailableReceipt(): DecisionProviderReceipt {
  return {
    inputTokens: 0,
    outputTokens: 0,
    providerRequestId: null,
    costCents: "0.0000000",
    costStatus: "estimated",
    pricingProvenance: { source: "unknown", evidence: "The Paperclip host's Azure CLI could not issue a Foundry token" },
  };
}
