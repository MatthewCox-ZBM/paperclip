import path from "node:path";
import { aiRoutingStoresCredential, type AiProviderRouting } from "@paperclipai/shared";

/** The variables a Foundry run's tools read to reach Azure AI Foundry through Paperclip (server foundry-tools-access). */
export const FOUNDRY_TOOLS_ENV = {
  /** The route's URL; a tool appends `/<its name>` and uses the result as its Foundry resource root. */
  url: "PAPERCLIP_FOUNDRY_TOOLS_URL",
  /** The run's tools token. A secret. */
  token: "PAPERCLIP_FOUNDRY_TOOLS_TOKEN",
  /** The connection's real resource root, so a tool can refuse a resource other than the one it was approved for. */
  resource: "PAPERCLIP_FOUNDRY_RESOURCE",
} as const;

/**
 * The credential, routing and config-location variables a managed AI connection owns. A managed run sets each one the
 * connection does not project to `""`, so a value inherited from the Paperclip server's own environment (a service
 * drop-in's `CLAUDE_CODE_USE_FOUNDRY=1`, say) cannot reach the agent; `runChildProcess` then removes those empty values
 * after the merge (withoutMaskedAiEnv), so tools see them unset rather than empty.
 */
export const AI_AUTH_ENV_KEYS = [
  "COPILOT_GITHUB_TOKEN",
  "PAPERCLIP_AI_PROVIDER_KEY", "PAPERCLIP_AI_PROVIDER_URL", "PAPERCLIP_CODEX_PROVIDERS",
  "PAPERCLIP_OPENROUTER_PROXY_URL", "PAPERCLIP_OPENROUTER_PROXY_TOKEN",
  FOUNDRY_TOOLS_ENV.url, FOUNDRY_TOOLS_ENV.token, FOUNDRY_TOOLS_ENV.resource,
  "GEMINI_API_KEY", "GOOGLE_GENERATIVE_AI_API_KEY", "GOOGLE_API_KEY", "GOOGLE_GEMINI_BASE_URL", "GOOGLE_GENAI_USE_VERTEXAI",
  "GEMINI_HOME", "GOOGLE_APPLICATION_CREDENTIALS", "GOOGLE_CLOUD_ACCESS_TOKEN", "PAPERCLIP_ACPX_ANTIGRAVITY_AUTH_JSON_SECRET",
  "HERMES_HOME", "AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "AWS_SESSION_TOKEN", "AWS_BEARER_TOKEN_BEDROCK", "AWS_PROFILE", "AWS_DEFAULT_PROFILE", "AWS_SHARED_CREDENTIALS_FILE", "AWS_CONFIG_FILE", "AWS_WEB_IDENTITY_TOKEN_FILE", "AWS_ROLE_ARN", "AWS_CONTAINER_CREDENTIALS_RELATIVE_URI", "AWS_CONTAINER_CREDENTIALS_FULL_URI",
  "ANTHROPIC_BEDROCK_BASE_URL", "ANTHROPIC_MODEL", "ANTHROPIC_DEFAULT_OPUS_MODEL", "ANTHROPIC_DEFAULT_SONNET_MODEL", "ANTHROPIC_DEFAULT_HAIKU_MODEL", "CLAUDE_CODE_SUBAGENT_MODEL",

  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "OPENAI_API_KEY",
  "CODEX_API_KEY",
  "OPENROUTER_API_KEY",
  "XAI_API_KEY",
  "GROK_API_KEY",
  "GROQ_API_KEY",
  "OPENCODE_API_KEY",
  "CODEX_HOME",
  "GROK_HOME",
  "CLAUDE_CONFIG_DIR",
  "OPENCODE_AUTH_JSON",
  "OPENCODE_CONFIG_CONTENT",
  "OPENCODE_CONFIG",
  "OPENCODE_CONFIG_DIR",
  "PAPERCLIP_OPENCODE_PROVIDERS",
  "PAPERCLIP_PI_PROVIDERS",
  "ANTHROPIC_BASE_URL",
  "OPENAI_BASE_URL",
  "XAI_BASE_URL",
  "CLAUDE_CODE_USE_BEDROCK",
  "CLAUDE_CODE_USE_VERTEX",
  "CLAUDE_CODE_USE_FOUNDRY",
] as const;

/**
 * Removes each AI_AUTH_ENV_KEYS variable whose value is `""` from a child process environment that has already been
 * merged with the server's own. The empty value did its job in the merge, hiding the inherited one; unset, it also
 * keeps tools that reject an empty setting working (the AI SDK's `@ai-sdk/openai` throws when imported with
 * `OPENAI_BASE_URL=""`).
 */
export function withoutMaskedAiEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  for (const key of AI_AUTH_ENV_KEYS) if (env[key] === "") delete env[key];
  return env;
}

export function managedAiHomeEnvironment(home: string): Record<string, string> {
  const providerHome = path.join(home, "provider");
  return {
    HOME: home,
    XDG_CONFIG_HOME: path.join(home, "config"),
    XDG_DATA_HOME: path.join(home, "data"),
    CODEX_HOME: providerHome,
    GROK_HOME: providerHome,
    CLAUDE_CONFIG_DIR: providerHome,
    HERMES_HOME: providerHome,
  };
}

/** The variables managedAiHomeEnvironment sets: where a run's home and each harness's config live. */
export const MANAGED_AI_HOME_ENV_KEYS: readonly string[] = Object.freeze(Object.keys(managedAiHomeEnvironment("/")));

/**
 * Whether a claude_local run on a managed connection keeps the agent's own home, Claude config and settings. True when
 * the connection stores no credential: Azure AI Foundry through the host's Azure CLI sign-in, or an unauthenticated
 * endpoint. Its routing reaches Claude Code through environment variables alone, so a private home would protect
 * nothing, while the agent's own one holds its hooks, git and SSH identity, plugins, memory and transcripts. Other
 * connections keep the private home, which holds their credential.
 */
export function claudeRunKeepsAgentHome(routing: unknown): boolean {
  return Boolean(routing) && typeof routing === "object" && !aiRoutingStoresCredential(routing as Pick<AiProviderRouting, "auth">);
}

/** Only the server-created credential home, the managed credential and a Foundry run's tools token are volatile; retain all other config. */
export function managedAiSessionFingerprintConfig(
  config: Record<string, unknown>,
  managedHome: string | undefined,
): Record<string, unknown> {
  if (!managedHome) return config;
  const env = { ...(config.env as Record<string, unknown> | undefined) };
  const stable = managedAiHomeEnvironment("<managed-ai-home>");
  for (const [key, value] of Object.entries(managedAiHomeEnvironment(managedHome))) {
    if (env[key] === value) env[key] = stable[key];
  }
  if (env.GEMINI_HOME === path.join(managedHome, "provider")) {
    env.GEMINI_HOME = path.join("<managed-ai-home>", "provider");
  }
  const managed = config.managedAiConnection as Record<string, unknown> | undefined;
  if (managed?.sessionIdentity) {
    for (const key of [
      "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN",
      "OPENAI_API_KEY", "CODEX_API_KEY", "OPENROUTER_API_KEY", "XAI_API_KEY",
      "GROK_API_KEY", "GEMINI_API_KEY", "GOOGLE_API_KEY",
      "OPENCODE_AUTH_JSON", "OPENCODE_CONFIG_CONTENT",
    ]) {
      if (env[key]) env[key] = "<managed-ai-credential>";
    }
  }
  // A Foundry run's tools token names its run, so it differs on every run; the route and the resource stay the same.
  if (env[FOUNDRY_TOOLS_ENV.token]) env[FOUNDRY_TOOLS_ENV.token] = "<foundry-tools-token>";
  return {
    ...config,
    env,
    ...(managed?.sessionIdentity
      ? { managedAiConnection: { ...managed, identity: managed.sessionIdentity } }
      : {}),
  };
}
