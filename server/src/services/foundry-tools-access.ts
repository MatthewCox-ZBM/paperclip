// What a run on an Azure AI Foundry connection receives so the tools it starts can reach Foundry through Paperclip
// (services/foundry-tools-proxy.ts): the route's URL, a per-run tools token, and the connection's real resource root.
import type { AiProviderRouting } from "@paperclipai/shared";
import {
  foundryProxySigningKey,
  foundryProxyUrl,
  parseFoundryProxyGrant,
  signFoundryProxyToken,
  verifyFoundryProxyToken,
  type FoundryProxyGrant,
} from "./foundry-inference-proxy.js";

/** Mounted before actor authentication: its bearer is a tools token, not an agent API key. */
export const FOUNDRY_TOOLS_PROXY_PATH = "/api/internal/foundry-tools";
const TOOLS_TOKEN_PREFIX = "pcfoundrytools_v1.";

/** The run environment a tool reads. */
export const FOUNDRY_TOOLS_ENV = {
  /** The route's URL; a tool appends `/<its name>` and uses the result as its Foundry resource root. */
  url: "PAPERCLIP_FOUNDRY_TOOLS_URL",
  /** The run's tools token. A secret. */
  token: "PAPERCLIP_FOUNDRY_TOOLS_TOKEN",
  /** The connection's real resource root, so a tool can refuse a resource other than the one it was approved for. */
  resource: "PAPERCLIP_FOUNDRY_RESOURCE",
} as const;

export interface FoundryToolsAccess {
  url: string;
  token: string;
  resource: string;
}

/**
 * A token for one run's tools: the run's connection selection, as the harness token carries it, plus the run. It is
 * signed under its own key, so the harness route does not accept it, nor the tools route a harness token.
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
