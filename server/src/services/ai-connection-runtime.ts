import { AI_AUTH_ENV_KEYS, claudeRunKeepsAgentHome, MANAGED_AI_HOME_ENV_KEYS, managedAiHomeEnvironment } from "@paperclipai/adapter-utils/managed-ai-runtime-env";
export { managedAiSessionFingerprintConfig } from "@paperclipai/adapter-utils/managed-ai-runtime-env";
import { environmentTaskResultSchema } from "@paperclipai/plugin-sdk";
import type { ManagedAiCredentialWritebackBinding } from "./managed-ai-credential-writeback.js";
import { OPENROUTER_ATTRIBUTION_HEADERS, openRouterClaudeHeaders } from "@paperclipai/shared/openrouter-attribution";
import { createHash } from "node:crypto";
import { HttpError, unprocessable } from "../errors.js";
import { mkdtemp, mkdir, writeFile, readFile, realpath, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { and, eq } from "drizzle-orm";
import { type Db, companySecrets, connectionGrants } from "@paperclipai/db";
import {
  AI_CONNECTION_CAPABILITIES,
  aiConnectionMetadataSchema, aiRoutingHarness, aiRoutingStoresCredential,
  type AiConnectionBinding,
} from "@paperclipai/shared";
import { managedProviderRouting } from "./ai-provider-routing.js";
import { issueFoundryProxyAccess, type FoundryProxyGrant } from "./foundry-inference-proxy.js";
import { foundryToolsEnv, issueFoundryToolsAccess } from "./foundry-tools-access.js";
import { AzureCliTokenError, getDefaultAzureCliTokenSource, type AzureCliTokenSource } from "./azure-cli-token.js";
import { foundryHostSignInFailure } from "./foundry-host-sign-in.js";
import { aiConnectionService } from "./ai-connections.js";
import { subscriptionService } from "./subscriptions.js";
import { refreshSubscriptionConnection } from "./subscription-refresh.js";
import { secretService } from "./secrets.js";
import { decideCodexAuthMerge, withAccountHomeSecretMutationLock } from "@paperclipai/adapter-codex-local/server";
import { WORKSPACE_RESTORE_LOCK_TIMEOUT_CODE } from "@paperclipai/adapter-utils/workspace-restore-merge";
import type { AdapterExecutionTarget } from "@paperclipai/adapter-utils/execution-target";
import { runAdapterExecutionTargetProcess } from "@paperclipai/adapter-utils/execution-target";
import { decideGrokAuthMerge } from "@paperclipai/adapter-grok-local/server";
import { NativeEnvironmentProbeCleanupError, sanitizeAntigravityCredential } from "../vendor/paperclip-runner/index.js";
import { readLocalAiCredentialFile } from "./local-ai-credential-file.js";
import { prepareAntigravityCredentialWriteback } from "./native-runtime/antigravity-runner-credentials.js";
import { quotaCredentialHash, quotaCredentialRecovery, RetiredCredentialRecoveryError } from "./quota-credential-recovery.js";
import { bindRetainedAiCredentialHome, reconcileRetainedAiCleanup, retainAiCredentialCleanup } from "./retained-ai-credential-cleanup.js";

export function isAiConnectionBusy(error: unknown): error is HttpError {
  return error instanceof HttpError && error.status === 422 &&
    (error.details as { code?: unknown } | undefined)?.code === "ai_connection_busy";
}

/** A real conflict between the agent's AI connection and its project or arguments. */
export function isAiConnectionIncompatible(error: unknown): error is HttpError {
  return error instanceof HttpError && error.status === 422 &&
    (error.details as { code?: unknown } | undefined)?.code === "ai_connection_incompatible";
}

function projectAuthConflict(files: string[]) {
  return unprocessable(
    `This agent's managed AI connection conflicts with project authentication settings in ${files.join(" or ")}. Remove the API key, token or apiKeyHelper settings from that project file, or choose a different AI connection for this agent.`,
    { code: "ai_connection_incompatible" },
  );
}

/** `env` without the AI variables a managed connection owns; `keep` names any the run keeps as the agent set them. */
export function stripAiAuthBindings(env: unknown, keep: readonly string[] = []): Record<string, unknown> {
  const result = {
    ...(env && typeof env === "object" ? (env as Record<string, unknown>) : {}),
  };
  for (const key of AI_AUTH_ENV_KEYS)
    if (
      !keep.includes(key) && ![
        "ANTHROPIC_BASE_URL",
        "OPENAI_BASE_URL",
        "XAI_BASE_URL",
        "CLAUDE_CODE_USE_BEDROCK",
        "CLAUDE_CODE_USE_VERTEX",
        "CLAUDE_CODE_USE_FOUNDRY",
        "PAPERCLIP_OPENCODE_PROVIDERS",
      ].includes(key)
    )
      delete result[key];
  return result;
}
/** Whether a managed run keeps the agent's own home: a claude_local run on a connection that stores no credential. */
export function managedRunKeepsAgentHome(adapterType: string, config: Record<string, unknown>, routing: unknown): boolean {
  return aiRoutingHarness(adapterType, config.provider, config.acpxAgent) === "claude_local" && claudeRunKeepsAgentHome(routing);
}

/** Text that, in a Claude settings file, gives Claude Code its own credential or provider route instead of the connection's. */
const CLAUDE_SETTINGS_ROUTE_PATTERN =
  /apiKeyHelper|ANTHROPIC_API_KEY|ANTHROPIC_AUTH_TOKEN|CLAUDE_CODE_OAUTH_TOKEN|ANTHROPIC_BASE_URL|ANTHROPIC_FOUNDRY_|ANTHROPIC_BEDROCK_BASE_URL|ANTHROPIC_VERTEX_|CLAUDE_CODE_USE_(?:BEDROCK|VERTEX|FOUNDRY)/;

/**
 * A claude_local run that keeps the agent's own home (claudeRunKeepsAgentHome) loads the user's, the project's and the
 * local Claude settings, so none of them may name a credential or a provider route: the connection's route must stay
 * the only one. Checks the user settings in the run's CLAUDE_CONFIG_DIR (else ~/.claude) and each .claude/settings.json
 * and .claude/settings.local.json from the run's cwd up to the filesystem root.
 */
export async function assertClaudeSettingsKeepManagedRoute(cwd: string | undefined, env: Record<string, string | undefined>) {
  const userConfigDir = env.CLAUDE_CONFIG_DIR?.trim() || path.join(env.HOME?.trim() || os.homedir(), ".claude");
  const files = new Set([path.join(userConfigDir, "settings.json")]);
  for (let directory = path.resolve(cwd ?? process.cwd()); ; directory = path.dirname(directory)) {
    files.add(path.join(directory, ".claude", "settings.json"));
    files.add(path.join(directory, ".claude", "settings.local.json"));
    if (path.dirname(directory) === directory) break;
  }
  const conflicts: string[] = [];
  for (const file of files) {
    try {
      if (CLAUDE_SETTINGS_ROUTE_PATTERN.test(await readFile(file, "utf8"))) conflicts.push(file);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  if (conflicts.length > 0) {
    throw unprocessable(
      `This agent's AI connection stores no credential, so its runs load the agent's own Claude settings, and ${conflicts.join(" and ")} name a credential or provider route (apiKeyHelper, ANTHROPIC_*, CLAUDE_CODE_USE_*) that would bypass the connection. Remove it from that file, or choose a different AI connection for this agent.`,
      { code: "ai_connection_incompatible" },
    );
  }
}

export async function assertManagedAiProjectAuth(
  config: Record<string, unknown>,
  provider: AiConnectionBinding["provider"],
  target?: AdapterExecutionTarget | null,
  options: { deferRunnerTaskCapabilityCheck?: boolean } = {},
) {
  const extraArgs = [
    ...(Array.isArray(config.extraArgs) ? config.extraArgs : []),
    ...(Array.isArray(config.args) ? config.args : []),
  ];
  if (
    extraArgs.some(
      (arg) =>
        typeof arg === "string" &&
        /^(--config|-c|--settings|--setting-sources|--api-key|--auth-token)(=|$)/.test(
          arg,
        ),
    )
  ) {
    throw unprocessable(
      "Remove authentication/configuration overrides before selecting a managed AI connection",
      { code: "ai_connection_incompatible" },
    );
  }
  const files =
    provider === "anthropic"
      ? [".claude/settings.json", ".claude/settings.local.json"]
      : provider === "openai"
        ? [".codex/config.toml"]
        : [];
  const pattern =
    "apiKeyHelper|ANTHROPIC_API_KEY|ANTHROPIC_AUTH_TOKEN|CLAUDE_CODE_OAUTH_TOKEN|OPENAI_API_KEY|model_provider[[:space:]]*=|env_key[[:space:]]*=|experimental_bearer_token|cli_auth_credentials_store";
  if (target?.kind === "remote" && target.transport === "sandbox" && target.runnerTask && files.length) {
    if (options.deferRunnerTaskCapabilityCheck) return;
    const description = environmentTaskResultSchema.parse(await target.runnerTask({ kind: "describe" }));
    if (description.kind !== "description" || description.projectAuthCheckVersion !== 1) {
      throw unprocessable("The plugin environment cannot validate managed project authentication", { code: "ai_connection_incompatible" });
    }
    // The process owner checks the exact prepared configuration before it can submit credentials.
    return;
  }
  if (target?.kind === "remote" && files.length) {
    // Only inspect for conflicting keys; never return configuration or credential values.
    const result = await runAdapterExecutionTargetProcess(
      `ai-auth-check-${Date.now()}`,
      target,
      "sh",
      [
        "-c",
        `
directory=$1; pattern=$2; shift 2
while :; do
  for relative in "$@"; do
    file="$directory/$relative"
    if test -f "$file"; then
      if test "$relative" = ".codex/config.toml"; then
        awk -v pattern="$pattern" '
          /^[[:space:]]*#/ { next }
          $0 ~ pattern { found=1 }
          END { if (found) exit 42 }
        ' "$file"
        result=$?
        if test "$result" -eq 42; then exit 42; fi
        if test "$result" -ne 0; then exit 43; fi
      else
        grep -Eq "$pattern" "$file"
        result=$?
        if test "$result" -eq 0; then exit 42; fi
        if test "$result" -ne 1; then exit 43; fi
      fi
    fi
  done
  parent=$(dirname "$directory")
  if test "$parent" = "$directory"; then break; fi
  directory=$parent
done`,
        "ai-auth-check",
        target.remoteCwd,
        pattern,
        ...files,
      ],
      {
        cwd: target.remoteCwd,
        env: {},
        timeoutSec: 15,
        graceSec: 1,
        onLog: async () => {},
      },
    );
    if (result.exitCode === 42) throw projectAuthConflict(files);
    // The check fails closed, but an unfinished check is not a found conflict.
    if (result.exitCode !== 0)
      throw new Error(
        `Paperclip could not check the environment's project authentication settings (${result.timedOut ? "timed out" : `exit ${result.exitCode ?? result.signal ?? "unknown"}`}). The run did not start; it can be retried.`,
      );
    return;
  }
  let directory =
    typeof config.cwd === "string" ? path.resolve(config.cwd) : process.cwd();
  for (;;) {
    for (const relative of files) {
      try {
        const content = await readFile(path.join(directory, relative), "utf8");
        const inspected = relative === ".codex/config.toml"
          ? content.split(/\r?\n/).filter(line => !/^\s*#/.test(line)).join("\n")
          : content;
        if (
          /apiKeyHelper|ANTHROPIC_API_KEY|ANTHROPIC_AUTH_TOKEN|CLAUDE_CODE_OAUTH_TOKEN|OPENAI_API_KEY|model_provider\s*=|env_key\s*=|experimental_bearer_token|cli_auth_credentials_store/.test(
            inspected,
          )
        ) {
          throw projectAuthConflict([relative]);
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }
    const parent = path.dirname(directory);
    if (parent === directory) break;
    directory = parent;
  }
}

export async function prepareManagedAiRuntime(
  db: Db,
  input: {
    companyId: string;
    agentId: string;
    responsibleUserId: string | null;
    adapterType: string;
    binding: AiConnectionBinding;
    allowUninstalledPersonal?: boolean;
    allowUninstalledShared?: boolean;
    allowLegacyValidation?: boolean;
    config: Record<string, unknown>;
    /** The run's environment driver (local, ssh, sandbox, plugin); absent means this host. */
    executionDriver?: string | null;
    /** Issues Azure AI Foundry tokens; the host's Azure CLI unless a test substitutes one. */
    azureCliTokens?: AzureCliTokenSource;
    /** The heartbeat run being prepared. On an Azure AI Foundry connection, its tools receive the Foundry tools route. */
    runId?: string;
  },
) {
  const configuredEnv =
    input.config.env && typeof input.config.env === "object"
      ? (input.config.env as Record<string, unknown>)
      : {};
  for (const key of [
    "ANTHROPIC_BASE_URL",
    "OPENAI_BASE_URL",
    "XAI_BASE_URL",
    "CLAUDE_CODE_USE_BEDROCK",
    "CLAUDE_CODE_USE_VERTEX",
    "CLAUDE_CODE_USE_FOUNDRY",
    "PAPERCLIP_OPENCODE_PROVIDERS",
    "PAPERCLIP_AI_PROVIDER_URL", "PAPERCLIP_CODEX_PROVIDERS", "PAPERCLIP_PI_PROVIDERS", "OPENCODE_CONFIG_CONTENT", "OPENCODE_CONFIG", "OPENCODE_CONFIG_DIR", "GOOGLE_GEMINI_BASE_URL", "ANTHROPIC_BEDROCK_BASE_URL",
  ]) {
    if (configuredEnv[key])
      throw unprocessable(
        "The configured provider routing is incompatible with this AI connection",
        { code: "ai_connection_incompatible" },
      );
  }
  const harness = aiRoutingHarness(input.adapterType, input.config.provider, input.config.acpxAgent);
  await assertManagedAiProjectAuth(input.config, harness === "claude_local" ? "anthropic" : harness === "codex_local" ? "openai" : input.binding.provider);
  const service = aiConnectionService(db);
  let selection = await service.select({
    ...input,
    userId: input.responsibleUserId,
    model: input.config.model,
    runnerProvider: input.config.provider,
    acpxAgent: input.config.acpxAgent,
  });
  const retainedCleanupScope = { companyId: input.companyId, accountKey: selection.grant.id };
  void reconcileRetainedAiCleanup(retainedCleanupScope).catch(() => undefined);
  const subscriptionFile =
    selection.attribution.method === "subscription" &&
    input.binding.provider !== "anthropic";
  let home: string | undefined;
  let releaseCredentialHome: (() => void) | undefined;
  try {
    const selectedGrantId = selection.grant.id;
    selection = await service.select({
      ...input,
      userId: input.responsibleUserId,
      model: input.config.model,
      runnerProvider: input.config.provider,
      acpxAgent: input.config.acpxAgent,
    });
    if (selection.grant.id !== selectedGrantId)
      throw unprocessable(
        "The selected default changed. Retry this execution.",
      );
    const credentialRef = selection.grant.credentialSecretRefs.find((ref) => ref.configPath === "ai.credential");
    const routing = aiConnectionMetadataSchema.parse(selection.connection.config.ai).routing;
    // No stored credential: an unauthenticated local endpoint, or Azure AI Foundry through this host's Azure CLI sign-in.
    const noAuth = Boolean(routing) && !aiRoutingStoresCredential(routing);
    const keepsAgentHome = managedRunKeepsAgentHome(input.adapterType, input.config, routing);
    if (!noAuth && !credentialRef) throw unprocessable("The selected AI credential is unavailable");
    // The Azure CLI sign-in exists only on this host, and only this host's proxy holds it.
    if (routing?.kind === "azure_foundry" && input.executionDriver && input.executionDriver !== "local")
      throw unprocessable("An Azure AI Foundry connection that uses this host's Azure CLI sign-in runs only in a local environment", { code: "ai_connection_incompatible" });
    const configuredModel = typeof input.config.model === "string" ? input.config.model : "";
    // A Foundry request names a deployment; with none chosen, the connection's first deployment is used.
    const routedModel = routing?.kind === "azure_foundry" ? configuredModel.trim() || routing.models[0]?.id || "" : configuredModel;
    if (routing?.kind === "azure_foundry" && !routing.models.some((entry) => entry.id === routedModel))
      throw unprocessable("Choose one of the Azure AI Foundry connection's deployments as this agent's model", { code: "ai_connection_incompatible" });
    // Start nothing the host cannot authenticate: an expired `az login` would otherwise surface only as the
    // harness's retried 503s from the Foundry proxy. The token this fetches serves the run's first requests.
    if (routing?.kind === "azure_foundry") {
      try {
        await (input.azureCliTokens ?? getDefaultAzureCliTokenSource()).getToken(routing.tenantId);
      } catch (error) {
        throw error instanceof AzureCliTokenError ? foundryHostSignInFailure(error) : error;
      }
    }
    const readFreshness = async () => {
      if (!credentialRef) return undefined;
      const [currentGrant] = await db.select({ refs: connectionGrants.credentialSecretRefs, status: connectionGrants.status })
        .from(connectionGrants).where(and(eq(connectionGrants.companyId, input.companyId), eq(connectionGrants.id, selection.grant.id)));
      const currentRef = currentGrant?.refs.find(ref => ref.configPath === "ai.credential");
      if (currentGrant?.status !== "active" || currentRef?.secretId !== credentialRef.secretId || currentRef.versionSelector !== credentialRef.versionSelector) return undefined;
      // The share lock waits behind a rotating writer, so the read after
      // resolution sees a concurrent rotation instead of the pre-rotation
      // version. A lock takes no new row version and aborts no admission.
      return (await db.select({ epoch: companySecrets.aiSessionEpoch, version: companySecrets.latestVersion })
        .from(companySecrets).where(and(eq(companySecrets.companyId, input.companyId), eq(companySecrets.id, credentialRef.secretId))).for("share"))[0];
    };
    const { value, freshness } = await (async () => {
      if (noAuth) return { value: "", freshness: undefined };
      // Recovering a rotated quota token can advance the secret version during
      // the first read. Re-read the saved credential, retaining the epoch guard
      // against a concurrent reconnect or explicit rotation.
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const before = await readFreshness();
        const value = await service.runtimeCredential(selection);
        const after = await readFreshness();
        if (before && after && before.version === after.version && before.epoch === after.epoch) {
          return { value, freshness: after };
        }
        if (!before || before.epoch !== after?.epoch) break;
      }
      throw unprocessable("The AI credential changed during preparation; retry this execution");
    })();
    const antigravitySubscription = harness === "antigravity_runtime" && selection.attribution.method === "subscription";
    const originalCredential = antigravitySubscription ? sanitizeAntigravityCredential(value) : value;
    home = await mkdtemp(
      path.join(
        os.tmpdir(),
        `paperclip-ai-${input.companyId}-${selection.grant.id}-`,
      ),
    );
    home = await realpath(home);
    const providerHome = path.join(home, "provider");
    await mkdir(providerHome, { mode: 0o700 });
    if (retainedCleanupScope) releaseCredentialHome = bindRetainedAiCredentialHome(providerHome, retainedCleanupScope);
    // A connection that stores no credential gives a Claude run nothing to keep private, so the run keeps the agent's
    // own home and config folders (claudeRunKeepsAgentHome): neither removed, nor blanked, nor moved to the private home.
    const agentHomeKeys = keepsAgentHome ? MANAGED_AI_HOME_ENV_KEYS : [];
    const env: Record<string, unknown> = {
      ...stripAiAuthBindings(input.config.env, agentHomeKeys),
      ...Object.fromEntries(AI_AUTH_ENV_KEYS.filter((key) => !agentHomeKeys.includes(key)).map((key) => [key, ""])),
      ...(keepsAgentHome ? {} : managedAiHomeEnvironment(home)),
      ...(input.binding.provider === "github" ? { GH_TOKEN: "", GITHUB_TOKEN: "" } : {}),
    };
    const capability =
      AI_CONNECTION_CAPABILITIES[input.binding.provider].methods[
        selection.attribution.method
      ]!;
    const authFile = antigravitySubscription
      ? path.join(providerHome, "antigravity-acp", "acp_token.json")
      : path.join(providerHome, "auth.json");
    if (harness === "codex_local")
      await writeFile(
        path.join(providerHome, "config.toml"),
        'cli_auth_credentials_store = "file"\n',
        { mode: 0o600 },
      );
    if (!routing && subscriptionFile && !antigravitySubscription) await writeFile(authFile, value, { mode: 0o600 });
    else if (!routing && !subscriptionFile) env[capability.envKey] = value;
    if (
      !routing && input.binding.provider === "openai" && harness === "codex_local" &&
      selection.attribution.method === "api_key"
    ) {
      env.CODEX_API_KEY = value;
      await writeFile(authFile, JSON.stringify({ OPENAI_API_KEY: value }), {
        mode: 0o600,
      });
    }
    if (!routing && input.binding.provider === "openrouter" && harness === "opencode_local") {
      env.OPENCODE_CONFIG_CONTENT = JSON.stringify({
        provider: { openrouter: { options: { apiKey: value, headers: OPENROUTER_ATTRIBUTION_HEADERS } } },
      });
      env.OPENCODE_DISABLE_PROJECT_CONFIG = "true";
    } else if (!routing && harness === "opencode_local" && selection.attribution.method === "api_key") {
      if (input.binding.provider === "google") {
        env.GOOGLE_GENERATIVE_AI_API_KEY = value;
      }
      env.OPENCODE_DISABLE_PROJECT_CONFIG = "true";
    }
    if (!routing && input.binding.provider === "google" && harness === "gemini_local") {
      // Gemini headless CLI requires an explicit auth choice even with an API key.
      // Seed only the disposable connection home, never the operator's settings.
      const geminiHome = path.join(home, ".gemini");
      await mkdir(geminiHome, { mode: 0o700 });
      await writeFile(path.join(geminiHome, "settings.json"), JSON.stringify({
        selectedAuthType: "gemini-api-key",
        security: { auth: { selectedType: "gemini-api-key" } },
      }), { mode: 0o600 });
    }
    if (harness === "antigravity_runtime") {
      // Native Antigravity reads this explicit auth selection beneath GEMINI_HOME.
      // The selected AI connection owns this disposable home, not a browser login.
      env.GEMINI_HOME = providerHome;
      const antigravityHome = path.join(providerHome, "antigravity-acp");
      await mkdir(antigravityHome, { mode: 0o700 });
      await writeFile(path.join(antigravityHome, "settings.json"), JSON.stringify({
        auth: { type: antigravitySubscription ? "oauth-personal" : "gemini-api-key" },
      }), { mode: 0o600 });
      if (antigravitySubscription) await writeFile(authFile, originalCredential, { mode: 0o600 });
    }
    const foundryGrant: FoundryProxyGrant | undefined = routing?.kind === "azure_foundry" ? {
      companyId: input.companyId,
      agentId: input.agentId,
      responsibleUserId: input.responsibleUserId,
      adapterType: input.adapterType,
      ...(typeof input.config.provider === "string" ? { runnerProvider: input.config.provider } : {}),
      ...(typeof input.config.acpxAgent === "string" ? { acpxAgent: input.config.acpxAgent } : {}),
      binding: input.binding,
      allowUninstalledPersonal: input.allowUninstalledPersonal === true,
      allowUninstalledShared: input.allowUninstalledShared === true,
      connectionId: selection.connection.id,
      grantId: selection.grant.id,
    } : undefined;
    const foundryAccess = foundryGrant ? issueFoundryProxyAccess(foundryGrant) : undefined;
    const projected = routing
      ? managedProviderRouting(routing, harness, foundryAccess?.token ?? value, routing.kind === "azure_foundry" ? routedModel : configuredModel, foundryAccess)
      : undefined;
    if (projected) {
      const customHeaders = env.ANTHROPIC_CUSTOM_HEADERS ?? process.env.ANTHROPIC_CUSTOM_HEADERS;
      Object.assign(env, projected.env);
      // A run's tools reach Foundry through their own route, whose calls are recorded on the run. Only a run has them.
      if (foundryGrant && routing && input.runId) {
        Object.assign(env, foundryToolsEnv(issueFoundryToolsAccess({ grant: foundryGrant, runId: input.runId, routing })));
      }
      if (projected.env.ANTHROPIC_CUSTOM_HEADERS && customHeaders !== undefined) {
        // Preserve secret references until adapter resolution; the adapter merges
        // attribution after resolving them. Ordinary gateway headers survive too.
        env.ANTHROPIC_CUSTOM_HEADERS = typeof customHeaders === "string"
          ? openRouterClaudeHeaders(customHeaders)
          : customHeaders;
      }
      if (projected.hermesConfig) await writeFile(path.join(providerHome, "config.yaml"), projected.hermesConfig, { mode: 0o600 });
      if (projected.codexConfig) await writeFile(path.join(providerHome, "config.toml"), 'cli_auth_credentials_store = "file"\n' + projected.codexConfig, { mode: 0o600 });
    }
    const attribution = { ...selection.attribution } as typeof selection.attribution & { subscriptionId?: string };
    if (attribution.method === "subscription") {
      const subscription = {
        companyId: input.companyId, connectionId: selection.connection.id, grantId: selection.grant.id,
        provider: selection.attribution.provider, name: selection.connection.name,
        ownerUserId: selection.grant.subjectUserId, credential: value,
        session: credentialRef && freshness ? { secretId: credentialRef.secretId, epoch: freshness.epoch } : null,
      };
      attribution.subscriptionId = await subscriptionService(db).register(subscription);
      void refreshSubscriptionConnection(db, subscription, attribution.subscriptionId);
    }
    const generation = createHash("sha256")
      .update(originalCredential)
      .digest("hex")
      .slice(0, 16);
    const identity = `${selection.grant.id}:${input.responsibleUserId ?? "shared"}:${generation}`;
    const noAuthMarker = routing?.auth === "azure_cli" ? "azure-cli" : "no-auth";
    const sessionIdentity = `${selection.grant.id}:${input.responsibleUserId ?? "shared"}:${noAuth ? noAuthMarker : `${credentialRef!.secretId}:${freshness!.epoch}`}`;
    let homeRemoved = false;
    let ownsGoogleRecovery = false;
    let removalOnly = false;
    let deferredWriteback: { cause: unknown } | undefined;
    const removeHome = async () => {
      if (home) await rm(home, { recursive: true, force: true });
      homeRemoved = true;
      releaseCredentialHome?.();
    };
    let cleanupRunning: Promise<void> | undefined;
    const cleanupRuntime = (): Promise<void> => cleanupRunning ??= (async () => {
      if (homeRemoved) return;
      const cleanup = async () => {
        if (removalOnly) {
          await removeHome();
          return;
        }
        let googleRecovery: ReturnType<typeof quotaCredentialRecovery> | undefined;
        let durableGoogleRefresh = false;
        try {
          if (subscriptionFile) {
            const incoming = antigravitySubscription
              ? sanitizeAntigravityCredential(await readLocalAiCredentialFile(authFile)) : undefined;
            if (antigravitySubscription && incoming !== originalCredential) {
              const accountEmail = selection.grant.providerTenant?.name;
              if (!credentialRef || !freshness || !accountEmail) throw new Error("The selected Google credential recovery authority is unavailable");
              googleRecovery = quotaCredentialRecovery(input.companyId, selection.grant.id);
              const prior = await googleRecovery.read();
              if (prior && prior.value !== incoming && !ownsGoogleRecovery) {
                // A previous retired owner keeps its first recoverable refresh.
                // Settle it before this owner can stage another generation.
                await aiConnectionService(db).runtimeCredential(selection);
              }
              // Physical retirement is the caller's cleanup precondition. Save
              // before network verification or a database write can fail; only
              // this exact grant generation may later consume the encrypted copy.
              await googleRecovery.write({ companyId: input.companyId, grantId: selection.grant.id,
                connectionId: selection.connection.id, secretId: credentialRef.secretId,
                baseHash: quotaCredentialHash(value), value: incoming!, provider: "google",
                google: { sessionEpoch: freshness.epoch, baseVersion: freshness.version,
                  versionSelector: credentialRef.versionSelector ?? "latest", accountEmail, verified: false } });
              ownsGoogleRecovery = true;
            }
            // Verification itself can consume a rotating refresh. Until its
            // newest result is durably journaled, the private home owns it.
            durableGoogleRefresh = false;
            const refreshed = antigravitySubscription
              ? await prepareAntigravityCredentialWriteback({ originalCredential,
                  refreshedCredential: incoming!, managedHome: providerHome,
                  accountEmail: selection.grant.providerTenant?.name,
                })
              : await readFile(authFile, "utf8");
            if (googleRecovery) {
              const pending = await googleRecovery.read();
              if (!pending?.google) throw new Error("The Google credential recovery journal is unavailable");
              await googleRecovery.write({ ...pending, value: refreshed, google: { ...pending.google, verified: true } });
              durableGoogleRefresh = true;
            }
            if (refreshed !== originalCredential) {
              // A quota exchange can hold this company lock for 60 seconds.
              // Retry its 30-second acquisition timeout without discarding the
              // provider's only copy of a rotated, single-use refresh token.
              const writeBack = () => withAccountHomeSecretMutationLock(undefined, input.companyId, () => db.transaction(async (tx) => {
                const [grant] = await tx
                  .select()
                  .from(connectionGrants)
                  .where(
                    and(
                      eq(connectionGrants.id, selection.grant.id),
                      eq(connectionGrants.companyId, input.companyId),
                    ),
                  )
                  .for("update");
                // A missing or revoked grant blocks the write-back. Among
                // active copies, the merge decision below keeps the
                // credential with the newest provider freshness field.
                if (!grant || grant.status !== "active") return;
                const ref = grant.credentialSecretRefs.find(
                  (r) => r.configPath === "ai.credential",
                );
                if (!ref) return;
                if (antigravitySubscription && (!credentialRef || ref.secretId !== credentialRef.secretId
                  || ref.versionSelector !== credentialRef.versionSelector
                  || grant.providerTenant?.name?.toLowerCase() !== selection.grant.providerTenant?.name?.toLowerCase())) return;
                // Lock the referenced secret row for the rest of this
                // transaction. The grant-row lock above does not cover it,
                // so an authorized rotation of this secret could otherwise
                // land between the read and the write below and be
                // overwritten by this stale write-back.
                const [currentSecret] = await tx
                  .select({ id: companySecrets.id, epoch: companySecrets.aiSessionEpoch, version: companySecrets.latestVersion })
                  .from(companySecrets)
                  .where(
                    and(
                      eq(companySecrets.id, ref.secretId),
                      eq(companySecrets.companyId, input.companyId),
                    ),
                  )
                  .for("update");
                if (antigravitySubscription && (!freshness || !currentSecret || currentSecret.epoch !== freshness.epoch
                  || currentSecret.version !== freshness.version)) return;
                const current = await aiConnectionService(
                  tx as unknown as Db,
                ).credential({ ...selection, grant });
                if (antigravitySubscription) {
                  // Google refresh tokens have no provider freshness counter. Only
                  // the exact selected generation may replace itself; a reconnect,
                  // rotation, grant remap or concurrent refresh wins over this run.
                  if (sanitizeAntigravityCredential(current) !== originalCredential) return;
                  await secretService(tx).rotate(ref.secretId,
                    { value: refreshed, preserveAiSessionEpoch: true }, { userId: grant.subjectUserId });
                  return;
                }
                const destination = path.join(
                  providerHome,
                  "current-auth.json",
                );
                await writeFile(destination, current, { mode: 0o600 });
                const decision =
                  input.binding.provider === "openai"
                    ? await decideCodexAuthMerge(authFile, destination, {
                        errorLabel: "AI account refresh",
                      })
                    : await decideGrokAuthMerge(authFile, destination, {
                        errorLabel: "AI account refresh",
                      });
                if (decision !== 10) return;
                await secretService(tx).rotate(
                  ref.secretId,
                  { value: refreshed, preserveAiSessionEpoch: true },
                  { userId: grant.subjectUserId },
                );
                // Keep grant.updatedAt for explicit account/access changes.
                // The rotated secret revision invalidates quota caches without
                // rejecting an otherwise valid in-flight reconnect.
              }));
              for (let attempt = 0; ; attempt++) {
                try { await writeBack(); break; }
                catch (error) {
                  if (attempt >= 2 || (error as NodeJS.ErrnoException)?.code !== WORKSPACE_RESTORE_LOCK_TIMEOUT_CODE) throw error;
                }
              }
            }
          }
          await googleRecovery?.clear();
          // A committed save, intentional generation discard, or encrypted
          // recovery handoff must own the refresh before deleting its home.
          removalOnly = true;
          await removeHome();
        } catch (error) {
          if (!durableGoogleRefresh && !removalOnly) throw error;
          // Once native retirement and encrypted fsync transfer ownership, the
          // original controller/home is unnecessary for next-use recovery.
          if (!removalOnly) {
            removalOnly = true;
            deferredWriteback = { cause: error };
          }
          await removeHome();
          if (deferredWriteback) throw new RetiredCredentialRecoveryError(deferredWriteback.cause);
        }
      };
      // Journal writes and generation checks share the same reconnect fence.
      try {
        return await (antigravitySubscription
          ? withAccountHomeSecretMutationLock(undefined, input.companyId, cleanup) : cleanup());
      } catch (error) {
        if (retainedCleanupScope && !homeRemoved) retainAiCredentialCleanup({ scope: retainedCleanupScope, home: providerHome, cleanup: cleanupRuntime });
        throw error;
      }
    })().finally(() => { cleanupRunning = undefined; });
    return {
      sessionIdentity,
      ...(retainedCleanupScope ? { retainedCleanupScope } : {}),
      ...(subscriptionFile && (input.binding.provider === "openai" || input.binding.provider === "xai") && credentialRef && freshness ? {
        credentialWriteback: { grantId: selection.grant.id, secretId: credentialRef.secretId, sessionEpoch: freshness.epoch,
          versionSelector: credentialRef.versionSelector ?? "latest" } satisfies ManagedAiCredentialWritebackBinding,
      } : {}),
      ...(antigravitySubscription && credentialRef && freshness ? {
        credentialWriteback: { grantId: selection.grant.id, secretId: credentialRef.secretId, sessionEpoch: freshness.epoch,
          versionSelector: credentialRef.versionSelector ?? "latest",
          google: { credentialSha256: createHash("sha256").update(originalCredential, "utf8").digest("hex") } } satisfies ManagedAiCredentialWritebackBinding,
      } : {}),
      config: {
        ...input.config,
        ...projected?.config,
        ...(routing ? { managedAiRouting: routing } : {}),
        env,
        managedAiConnection: { ...attribution, identity, sessionIdentity },
      },
      attribution,
      accountName: selection.connection.name,
      accountOwnerUserId: selection.grant.subjectUserId,
      // The Google account a subscription grant signs in with; the Runner compares only its digest.
      ...(antigravitySubscription && selection.grant.providerTenant?.name ? { accountEmail: selection.grant.providerTenant.name } : {}),
      identity,
      home,
      cleanup: cleanupRuntime,
    };
  } catch (error) {
    if (home) await rm(home, { recursive: true, force: true });
    releaseCredentialHome?.();
    throw error;
  }
}

export async function withManagedAiProbe<T>(
  db: Db,
  input: Parameters<typeof prepareManagedAiRuntime>[1],
  probe: (runtime: Awaited<ReturnType<typeof prepareManagedAiRuntime>>) => Promise<T>,
): Promise<T> {
  const runtime = await prepareManagedAiRuntime(db, input);
  let retained = false;
  try {
    return await probe(runtime);
  }
  catch (error) {
    if (error instanceof NativeEnvironmentProbeCleanupError) {
      // Keep the selected credential generation until the native owner has
      // retired and completed its refresh handoff. HTTP need not wait for it.
      retained = true;
      const retryCleanup = (error as { retryCleanup?: () => Promise<void> }).retryCleanup;
      retainAiCredentialCleanup({ scope: runtime.retainedCleanupScope!, home: runtime.home && path.join(runtime.home, "provider"), cleanup: runtime.cleanup, retired: error.retired,
        ...(typeof retryCleanup === "function" ? { retryRetirement: () => retryCleanup.call(error) } : {}) });
      throw unprocessable("The native account test is still cleaning up. Retry after runtime cleanup completes.", { code: "native_probe_cleanup_pending" });
    }
    throw error;
  } finally {
    if (!retained) {
      try { await runtime.cleanup(); }
      catch (error) {
        if (runtime.retainedCleanupScope && !(error instanceof RetiredCredentialRecoveryError)) {
          retainAiCredentialCleanup({ scope: runtime.retainedCleanupScope, home: runtime.home && path.join(runtime.home, "provider"), cleanup: runtime.cleanup });
        }
        throw error;
      }
    }
  }
}
