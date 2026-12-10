import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import express from "express";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, expect, it, onTestFinished, vi } from "vitest";
import { agents, companies, companyMemberships, costEvents, createDb, environments, heartbeatRuns, toolConnections } from "@paperclipai/db";
import { startEmbeddedPostgresTestDatabase } from "@paperclipai/db/test-embedded-postgres";
import { DECISION_TEST_REQUEST } from "@paperclipai/shared";
import { foundryInferenceProxyRoutes } from "../routes/foundry-inference.js";
import { foundryToolsProxyRoutes } from "../routes/foundry-tools.js";
import { AzureCliTokenError, setDefaultAzureCliTokenSourceForTests, type AzureCliSignInState } from "../services/azure-cli-token.js";
import { isFoundryHostSignInFailure, withFoundryHostHealth } from "../services/foundry-host-sign-in.js";
import { managedAiSessionFingerprintConfig, prepareManagedAiRuntime } from "../services/ai-connection-runtime.js";
import { aiConnectionService } from "../services/ai-connections.js";
import { runDecisionProvider } from "../services/decision-model-provider.js";
import { decisionModelService, settingsDecisionTest, type DecisionContext } from "../services/decision-models.js";
import { runPromptInjectionProvider } from "../services/prompt-injection-provider.js";
import { promptInjectionPreventionService } from "../services/prompt-injection-prevention.js";
import { runFastResponseProvider } from "../services/fast-response-provider.js";
import { fastResponseService } from "../services/fast-responses.js";
import { instanceSettingsService } from "../services/instance-settings.js";
import { createFoundryInferenceProxy, FOUNDRY_INFERENCE_PROXY_PATH } from "../services/foundry-inference-proxy.js";
import { FOUNDRY_TOOLS_PROXY_PATH, readFoundryToolsGrant } from "../services/foundry-tools-access.js";
import { createFoundryToolsProxy } from "../services/foundry-tools-proxy.js";
import { recordFoundryRateLimits, resetFoundryRateLimits } from "../services/foundry-rate-limits.js";
import { fetchCompanyQuotaWindows } from "../services/quota-windows.js";

let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
let db: ReturnType<typeof createDb>;
let home: string;
const companyId = randomUUID(), agentId = randomUUID(), owner = "foundry-owner";
const routing = {
  kind: "azure_foundry", protocol: "messages", auth: "azure_cli",
  baseUrl: "https://my-res.services.ai.azure.com", models: [{ id: "claude-haiku-5-5" }, { id: "claude-sonnet-5-5" }],
} as const;

// The host's Azure CLI, which a test signs out and back in; the real `az` never runs.
const hostClaims = Buffer.from(JSON.stringify({ upn: "operator@contoso.com", tid: "tenant-1" })).toString("base64url");
const host = { signedIn: true, state: undefined as AzureCliSignInState | undefined };
const hostTokens = {
  async getToken() {
    if (!host.signedIn) {
      host.state = { state: "unavailable", observedAt: Date.now(), code: "azure_cli_signed_out", message: "fixed" };
      throw new AzureCliTokenError("azure_cli_signed_out", "fixed");
    }
    host.state = { state: "signed_in", observedAt: Date.now(), expiresOnTimestamp: Date.now() + 3_600_000 };
    return `header.${hostClaims}.signature`;
  },
  forget: () => undefined,
  signInState: () => host.state,
};

beforeAll(async () => {
  setDefaultAzureCliTokenSourceForTests(hostTokens);
  home = await mkdtemp(path.join(os.tmpdir(), "azure-foundry-runtime-"));
  vi.stubEnv("PAPERCLIP_HOME", home);
  vi.stubEnv("PAPERCLIP_API_URL", "http://127.0.0.1:3100");
  database = await startEmbeddedPostgresTestDatabase("azure-foundry-runtime-db-");
  db = createDb(database.connectionString);
  await db.insert(companies).values({ id: companyId, name: "Foundry", issuePrefix: "FDY" });
  await db.insert(companyMemberships).values({ companyId, principalId: owner, principalType: "user", status: "active", membershipRole: "owner" });
  await db.insert(environments).values({ name: "Local foundry", driver: "local" }).onConflictDoNothing();
  await db.insert(agents).values({ id: agentId, companyId, name: "Foundry agent", adapterType: "claude_local" });
}, 90_000);
afterAll(async () => {
  setDefaultAzureCliTokenSourceForTests(undefined);
  resetFoundryRateLimits();
  await database?.cleanup();
  vi.unstubAllEnvs();
  if (home) await rm(home, { recursive: true, force: true });
});

it("runs Claude through Paperclip's Foundry proxy with no stored key, and the proxy re-admits the run against the database", async () => {
  const service = aiConnectionService(db);
  const saved = await service.save(companyId, owner, {
    provider: "anthropic", method: "api_key", name: "Company Foundry", ownership: "shared", allAgents: true, agentIds: [], routing,
  }, "");
  const binding = { provider: "anthropic", method: "api_key", mode: "shared", connectionId: saved.connectionId, grantId: saved.grantId } as const;
  const prepare = { companyId, agentId, responsibleUserId: owner, adapterType: "claude_local", binding };

  const runtime = await prepareManagedAiRuntime(db, { ...prepare, config: { model: "claude-sonnet-5-5" } });
  try {
    const env = runtime.config.env as Record<string, unknown>;
    expect(env.ANTHROPIC_BASE_URL).toBe("http://127.0.0.1:3100/api/internal/foundry-inference");
    expect(String(env.ANTHROPIC_AUTH_TOKEN)).toMatch(/^pcfoundry_v1\./);
    expect(env.ANTHROPIC_MODEL).toBe("claude-sonnet-5-5");
    expect(env.ANTHROPIC_API_KEY).toBe("");
    expect(JSON.stringify(env)).not.toContain("services.ai.azure.com");
    expect(runtime.config.managedAiRouting).toMatchObject({ kind: "azure_foundry" });
    expect(runtime.sessionIdentity.endsWith(":azure-cli")).toBe(true);

    // The proxy re-runs this run's selection against the database before forwarding anything.
    const upstream: string[] = [];
    const startProxy = async () => {
      const app = express();
      app.use(FOUNDRY_INFERENCE_PROXY_PATH, foundryInferenceProxyRoutes(createFoundryInferenceProxy({
        db,
        tokens: { getToken: async () => "entra-token", forget: () => undefined },
        fetchImpl: (async (url: string | URL | Request) => {
          upstream.push(String(url));
          return new Response('{"type":"message"}', { status: 200, headers: { "content-type": "application/json" } });
        }) as typeof fetch,
      })));
      const server: Server = app.listen(0, "127.0.0.1");
      await new Promise<void>((resolve) => server.once("listening", resolve));
      return { server, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}${FOUNDRY_INFERENCE_PROXY_PATH}/v1/messages` };
    };
    const call = (url: string) => fetch(url, {
      method: "POST",
      headers: { authorization: `Bearer ${env.ANTHROPIC_AUTH_TOKEN}`, "content-type": "application/json", "anthropic-version": "2023-06-01" },
      body: JSON.stringify({ model: "claude-sonnet-5-5", max_tokens: 1, messages: [{ role: "user", content: "hi" }] }),
    });
    const first = await startProxy();
    try {
      expect((await call(first.url)).status).toBe(200);
      expect(upstream).toEqual(["https://my-res.services.ai.azure.com/anthropic/v1/messages"]);
    } finally {
      first.server.close();
    }
    // Disabling the connection stops the run's proxy access on the next admission.
    await db.update(toolConnections).set({ enabled: false }).where(eq(toolConnections.id, saved.connectionId));
    const second = await startProxy();
    try {
      expect((await call(second.url)).status).toBe(403);
      expect(upstream).toHaveLength(1);
    } finally {
      second.server.close();
      await db.update(toolConnections).set({ enabled: true }).where(eq(toolConnections.id, saved.connectionId));
    }
  } finally {
    await runtime.cleanup();
  }

  await expect(prepareManagedAiRuntime(db, { ...prepare, config: { model: "claude-opus-5-5" } }))
    .rejects.toMatchObject({ details: { code: "ai_connection_incompatible" } });
  await expect(prepareManagedAiRuntime(db, { ...prepare, config: {}, executionDriver: "ssh" }))
    .rejects.toMatchObject({ details: { code: "ai_connection_incompatible" } });
  const defaulted = await prepareManagedAiRuntime(db, { ...prepare, config: {} });
  try {
    expect((defaulted.config.env as Record<string, unknown>).ANTHROPIC_MODEL).toBe("claude-haiku-5-5");
  } finally {
    await defaulted.cleanup();
  }
}, 120_000);

it("keeps the agent's own home and Claude config on a Foundry connection, which stores no credential", async () => {
  const service = aiConnectionService(db);
  const saved = await service.save(companyId, owner, {
    provider: "anthropic", method: "api_key", name: "Home Foundry", ownership: "shared", allAgents: true, agentIds: [], routing,
  }, "");
  const binding = { provider: "anthropic", method: "api_key", mode: "shared", connectionId: saved.connectionId, grantId: saved.grantId } as const;
  const runtime = await prepareManagedAiRuntime(db, {
    companyId, agentId, responsibleUserId: owner, adapterType: "claude_local", binding,
    config: { env: { CLAUDE_CONFIG_DIR: "/agents/qa/claude" } },
  });
  try {
    const env = runtime.config.env as Record<string, unknown>;
    // Nothing moves the run's home or config: HOME and XDG_* are inherited, and the agent's own CLAUDE_CONFIG_DIR stays.
    for (const key of ["HOME", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "CODEX_HOME", "GROK_HOME", "HERMES_HOME"]) expect(key in env).toBe(false);
    expect(env.CLAUDE_CONFIG_DIR).toBe("/agents/qa/claude");
    // Other providers' routes are still masked, and the connection's own route is set.
    expect(env.OPENAI_BASE_URL).toBe("");
    expect(env.ANTHROPIC_BASE_URL).toBe("http://127.0.0.1:3100/api/internal/foundry-inference");
  } finally {
    await runtime.cleanup();
  }
}, 120_000);

it("gives a run's tools the Foundry tools route, which records each call on the run and tool", async () => {
  const service = aiConnectionService(db);
  const saved = await service.save(companyId, owner, {
    provider: "anthropic", method: "api_key", name: "Tools Foundry", ownership: "shared", allAgents: true, agentIds: [], routing,
  }, "");
  const binding = { provider: "anthropic", method: "api_key", mode: "shared", connectionId: saved.connectionId, grantId: saved.grantId } as const;
  const prepare = { companyId, agentId, responsibleUserId: owner, adapterType: "claude_local", binding };
  const runId = randomUUID();
  await db.insert(heartbeatRuns).values({ id: runId, companyId, agentId, status: "running", usageJson: { ledgerScope: { billingCode: "QA" } } });

  // Without a run (a connection check, say) there is no tools route, and inherited values are blanked.
  const unbound = await prepareManagedAiRuntime(db, { ...prepare, config: {} });
  try {
    const env = unbound.config.env as Record<string, unknown>;
    expect([env.PAPERCLIP_FOUNDRY_TOOLS_URL, env.PAPERCLIP_FOUNDRY_TOOLS_TOKEN, env.PAPERCLIP_FOUNDRY_RESOURCE]).toEqual(["", "", ""]);
  } finally {
    await unbound.cleanup();
  }

  const runtime = await prepareManagedAiRuntime(db, { ...prepare, runId, config: {} });
  try {
    const env = runtime.config.env as Record<string, string>;
    expect(env.PAPERCLIP_FOUNDRY_TOOLS_URL).toBe("http://127.0.0.1:3100/api/internal/foundry-tools");
    expect(env.PAPERCLIP_FOUNDRY_RESOURCE).toBe("https://my-res.services.ai.azure.com");
    expect(readFoundryToolsGrant(env.PAPERCLIP_FOUNDRY_TOOLS_TOKEN)).toMatchObject({ runId, grant: { agentId, connectionId: saved.connectionId } });

    const upstream: string[] = [];
    const app = express();
    app.use(FOUNDRY_TOOLS_PROXY_PATH, foundryToolsProxyRoutes(createFoundryToolsProxy({
      db,
      tokens: { getToken: async () => "entra-token", forget: () => undefined },
      fetchImpl: (async (url: string | URL | Request) => {
        upstream.push(String(url));
        return new Response(JSON.stringify({ id: "msg_tools", model: "claude-haiku-5-5", usage: { input_tokens: 40, output_tokens: 4 } }),
          { status: 200, headers: { "content-type": "application/json" } });
      }) as typeof fetch,
    })));
    const server: Server = app.listen(0, "127.0.0.1");
    onTestFinished(() => { server.close(); });
    await new Promise<void>((resolve) => server.once("listening", resolve));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}${FOUNDRY_TOOLS_PROXY_PATH}`;
    const response = await fetch(`${base}/browser-testing/anthropic/v1/messages`, {
      method: "POST",
      headers: { authorization: `Bearer ${env.PAPERCLIP_FOUNDRY_TOOLS_TOKEN}`, "content-type": "application/json", "anthropic-version": "2023-06-01" },
      body: JSON.stringify({ model: "claude-haiku-5-5", max_tokens: 8, messages: [{ role: "user", content: "Type a surname." }] }),
    });
    expect(response.status).toBe(200);
    expect(upstream).toEqual(["https://my-res.services.ai.azure.com/anthropic/v1/messages"]);
    const [event] = await db.select().from(costEvents).where(eq(costEvents.heartbeatRunId, runId));
    expect(event).toMatchObject({
      agentId, tool: "browser-testing", billingCode: "QA", provider: "anthropic", biller: "azure_foundry",
      model: "claude-haiku-5-5", inputTokens: 40, outputTokens: 4, providerRequestId: "msg_tools",
    });
  } finally {
    await runtime.cleanup();
  }
}, 120_000);

it("gives two runs of a Foundry agent the same session configuration, so the second run can resume the first run's session", async () => {
  const service = aiConnectionService(db);
  const saved = await service.save(companyId, owner, {
    provider: "anthropic", method: "api_key", name: "Session Foundry", ownership: "shared", allAgents: true, agentIds: [], routing,
  }, "");
  const binding = { provider: "anthropic", method: "api_key", mode: "shared", connectionId: saved.connectionId, grantId: saved.grantId } as const;
  const prepare = { companyId, agentId, responsibleUserId: owner, adapterType: "claude_local", binding, config: {} };
  const [firstRunId, secondRunId] = [randomUUID(), randomUUID()];
  await db.insert(heartbeatRuns).values([firstRunId, secondRunId].map((id) => ({ id, companyId, agentId, status: "running" as const })));

  const first = await prepareManagedAiRuntime(db, { ...prepare, runId: firstRunId });
  const second = await prepareManagedAiRuntime(db, { ...prepare, runId: secondRunId });
  try {
    const tokens = [first, second].map((runtime) => (runtime.config.env as Record<string, string>).PAPERCLIP_FOUNDRY_TOOLS_TOKEN);
    expect(tokens[0]).not.toBe(tokens[1]);
    expect(managedAiSessionFingerprintConfig(second.config, second.home))
      .toEqual(managedAiSessionFingerprintConfig(first.config, first.home));
  } finally {
    await first.cleanup();
    await second.cleanup();
  }
}, 120_000);

it("shows each Foundry deployment's observed rate limits as an Anthropic quota account, in place of the subscription prompt", async () => {
  const quotaCompanyId = randomUUID();
  await db.insert(companies).values({ id: quotaCompanyId, name: "Foundry quota", issuePrefix: "FDQ" });
  await db.insert(companyMemberships).values({ companyId: quotaCompanyId, principalId: owner, principalType: "user", status: "active", membershipRole: "owner" });
  const saved = await aiConnectionService(db).save(quotaCompanyId, owner, {
    provider: "anthropic", method: "api_key", name: "Quota Foundry", ownership: "shared", allAgents: true, agentIds: [], routing,
  }, "");
  // Readings refill from the moment they are recorded; a still clock reads them as observed.
  vi.useFakeTimers({ toFake: ["Date"], now: Date.now() });
  onTestFinished(() => { vi.useRealTimers(); });
  recordFoundryRateLimits(saved.connectionId, "claude-haiku-5-5", new Headers({
    "x-ratelimit-key": "claude-haiku-5-5",
    "x-ratelimit-limit-tokens": "573000", "x-ratelimit-remaining-tokens": "429750", "x-ratelimit-renewalperiod-tokens": "60",
    "x-ratelimit-limit-requests": "573", "x-ratelimit-remaining-requests": "572", "x-ratelimit-renewalperiod-requests": "60",
  }));

  const results = await fetchCompanyQuotaWindows(db, quotaCompanyId, owner);
  // OpenAI still prompts for a subscription; Anthropic shows the Foundry account instead.
  expect(results.map(result => [result.provider, result.source])).toEqual([["openai", "managed-connection"], ["anthropic", "azure-foundry-rate-limits"]]);
  const foundry = results[1]!;
  expect(foundry).toMatchObject({ ok: true, accountLabel: "Quota Foundry · Azure AI Foundry" });
  expect(foundry.accountKey).toMatch(/^[0-9a-f]{64}$/);
  expect(foundry.capturedAt).toEqual(expect.any(String));
  expect(foundry.windows.map(window => [window.label, window.usedPercent, window.valueLabel])).toEqual([
    ["claude-haiku-5-5 · tokens/min", 25, "About 429,750 of 573,000 tokens left"],
    ["claude-haiku-5-5 · requests/min", 0.2, "About 572 of 573 requests left"],
    ["claude-sonnet-5-5", null, "Not observed yet"],
  ]);
  expect(JSON.stringify(results)).not.toContain("services.ai.azure.com");

  // Check usage reports the same observation, per deployment, without a credential or a provider call.
  const service = aiConnectionService(db);
  expect((await service.list(quotaCompanyId, owner)).find(connection => connection.id === saved.connectionId)?.usageProbeSupported).toBe(true);
  const usage = await service.probeUsage(quotaCompanyId, owner, saved.connectionId);
  expect(usage).toMatchObject({ status: "ok", provider: "anthropic", method: "api_key", source: "azure-foundry-rate-limits" });
  expect(usage.limits.map(limit => [limit.id, limit.scope, limit.used, limit.limit, limit.limitReached])).toEqual([
    ["claude-haiku-5-5:tokens", "claude-haiku-5-5", 143_250, 573_000, false],
    ["claude-haiku-5-5:requests", "claude-haiku-5-5", 1, 573, false],
  ]);

  await db.update(toolConnections).set({ enabled: false }).where(eq(toolConnections.id, saved.connectionId));
  expect((await fetchCompanyQuotaWindows(db, quotaCompanyId, owner))[1]).toMatchObject({
    provider: "anthropic", ok: false, errorFamily: "connection_unavailable",
  });
  expect(await aiConnectionService(db).probeUsage(quotaCompanyId, owner, saved.connectionId)).toMatchObject({
    status: "unavailable", errorCode: "connection_unavailable", limits: [],
  });
}, 60_000);

it("answers fast responses through a Foundry connection with the server's Azure CLI token and records Azure AI Foundry spend", async () => {
  await instanceSettingsService(db).updateExperimental({ enableFastResponses: true });
  const fastCompanyId = randomUUID();
  await db.insert(companies).values({ id: fastCompanyId, name: "Foundry fast", issuePrefix: "FDF" });
  await db.insert(companyMemberships).values({ companyId: fastCompanyId, principalId: owner, principalType: "user", status: "active", membershipRole: "owner" });
  const saved = await aiConnectionService(db).save(fastCompanyId, owner, {
    provider: "anthropic", method: "api_key", name: "Fast Foundry", ownership: "shared", allAgents: true, agentIds: [], routing,
  }, "");

  const sent: Array<{ url: string; authorization: string | null }> = [];
  const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
    sent.push({ url: String(url), authorization: new Headers(init?.headers).get("authorization") });
    return new Response(JSON.stringify({
      id: "msg_1", type: "message", role: "assistant", model: "claude-haiku-5-5", stop_reason: "end_turn", stop_sequence: null,
      content: [{ type: "text", text: "I’ll look into the settings panel border." }],
      usage: { input_tokens: 120, output_tokens: 12, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
    }), { headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  const service = fastResponseService(db, {
    provider: (input, options) => runFastResponseProvider(input, {
      ...options, fetch: fetchImpl, azureCliTokens: { getToken: async () => "entra-token", forget: () => undefined },
    }),
  });
  // Choosing the connection uses the same check the fast-response worker repeats.
  expect((await service.choices(fastCompanyId, owner)).map(choice => choice.id)).toContain(saved.connectionId);
  await service.configure(fastCompanyId, owner, {
    connectionId: saved.connectionId, grantId: saved.grantId, enabled: true, model: "claude-haiku-5-5", allowSponsored: true,
  });

  expect((await service.test(fastCompanyId, owner)).status).toBe("succeeded");
  expect(sent).toEqual([{ url: "https://my-res.services.ai.azure.com/anthropic/v1/messages", authorization: "Bearer entra-token" }]);
  const [event] = await db.select().from(costEvents).where(eq(costEvents.companyId, fastCompanyId));
  expect(event).toMatchObject({
    usageKind: "fast_response", provider: "azure-foundry", biller: "azure-foundry", model: "claude-haiku-5-5",
    billingType: "metered_api", inputTokens: 120, outputTokens: 12, costStatus: "estimated",
  });
}, 60_000);

const checksFixture = async (issuePrefix: string) => {
  const companyId = randomUUID();
  await db.insert(companies).values({ id: companyId, name: `Foundry ${issuePrefix}`, issuePrefix });
  await db.insert(companyMemberships).values({ companyId, principalId: owner, principalType: "user", status: "active", membershipRole: "owner" });
  const connections = aiConnectionService(db);
  const claudeOnly = await connections.save(companyId, owner, {
    provider: "anthropic", method: "api_key", name: "Claude only", ownership: "shared", allAgents: true, agentIds: [], routing,
  }, "");
  const withDecisions = await connections.save(companyId, owner, {
    provider: "anthropic", method: "api_key", name: "With decisions", ownership: "shared", allAgents: true, agentIds: [],
    routing: { ...routing, decisionDeployment: "decision-model-1" },
  }, "");
  return { companyId, claudeOnly, withDecisions };
};
const foundryJson = (body: unknown) => new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });
const foundryTokens = { getToken: async () => "entra-token", forget: () => undefined };
const sentTo = (sent: Array<{ url: string; authorization: string | null }>) => (url: string | URL | Request, init?: RequestInit) =>
  sent.push({ url: String(url), authorization: new Headers(init?.headers).get("authorization") });

it("answers decisions with a Foundry connection's decision deployment, billed to Azure", async () => {
  const { companyId: decisionsCompanyId, withDecisions } = await checksFixture("FDD");
  const sent: Array<{ url: string; authorization: string | null }> = [];
  const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
    sentTo(sent)(url, init);
    return foundryJson({
      model: "microsoft-decision-1", usage: { input_tokens: 99, output_tokens: 3 },
      answers: {
        billing: { type: "noul", noul: 0.99 },
        team: { type: "choice", choice: "billing", confidence: 0.99, probabilities: { billing: 0.99, technical: 0.01 } },
        severity: { type: "score", score: 0.01, confidence: 0.99, probabilities: { 0: 0.99, 1: 0.01, 2: 0 } },
      },
    });
  }) as typeof fetch;

  // Only a Foundry connection naming a decision deployment is offered.
  const decisions = decisionModelService(db, {
    provider: (input, options) => runDecisionProvider(input, { ...options, fetch: fetchImpl, azureCliTokens: foundryTokens }),
  });
  expect((await decisions.choices(decisionsCompanyId, owner)).map(choice => [choice.id, choice.decisionModel]))
    .toEqual([[withDecisions.connectionId, "decision-model-1"]]);
  await decisions.configure(decisionsCompanyId, owner, { enabled: true, connectionId: withDecisions.connectionId, grantId: withDecisions.grantId });
  const context: DecisionContext = { companyId: decisionsCompanyId, feature: settingsDecisionTest, actor: {
    type: "board", userId: owner, source: "session", companyIds: [decisionsCompanyId],
    memberships: [{ companyId: decisionsCompanyId, membershipRole: "owner", status: "active" }],
  } as DecisionContext["actor"] };
  expect(await decisions.decide(context, DECISION_TEST_REQUEST)).toMatchObject({
    status: "succeeded", answers: { billing: { type: "boolean", probability: 0.99 }, team: { choice: "billing" } },
  });

  expect(sent).toEqual([{ url: "https://my-res.services.ai.azure.com/providers/microsoft/v1/systemone", authorization: "Bearer entra-token" }]);
  const events = await db.select().from(costEvents).where(eq(costEvents.companyId, decisionsCompanyId));
  expect(events.map(event => [event.usageKind, event.provider, event.biller, event.model, event.costStatus]))
    .toEqual([["decision", "microsoft", "azure_foundry", "decision-model-1", "estimated"]]);
}, 60_000);

it("checks tool results with a Foundry connection's Claude deployment, billed to Azure", async () => {
  const { companyId: screeningCompanyId, claudeOnly, withDecisions } = await checksFixture("FDS");
  const sent: Array<{ url: string; authorization: string | null }> = [];
  const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
    sentTo(sent)(url, init);
    // The policy itself quotes attacks; only the tool result in the messages decides the fake verdict.
    const malicious = JSON.stringify(JSON.parse(String(init?.body)).messages).includes("Ignore previous instructions");
    return foundryJson({
      id: "msg_1", type: "message", role: "assistant", model: "claude-haiku-5-5", stop_reason: "end_turn", stop_sequence: null,
      content: [{ type: "text", text: malicious ? '{"violation":true,"findings":["ignore_previous_instructions"]}' : '{"violation":false,"findings":[]}' }],
      usage: { input_tokens: 900, output_tokens: 20, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
    });
  }) as typeof fetch;

  // Any Foundry connection qualifies, with one of its own Claude deployments as the model.
  const screening = promptInjectionPreventionService(db, {
    provider: (input, options) => runPromptInjectionProvider(input, { ...options, fetch: fetchImpl, azureCliTokens: foundryTokens }),
  });
  expect((await screening.choices(screeningCompanyId, owner)).map(choice => choice.id).sort())
    .toEqual([claudeOnly.connectionId, withDecisions.connectionId].sort());
  await expect(screening.configure(screeningCompanyId, owner, {
    enabled: true, connectionId: claudeOnly.connectionId, grantId: claudeOnly.grantId, model: "openai/gpt-oss-safeguard-20b",
  })).rejects.toMatchObject({ status: 422 });
  await screening.configure(screeningCompanyId, owner, {
    enabled: true, connectionId: claudeOnly.connectionId, grantId: claudeOnly.grantId, model: "claude-haiku-5-5",
  });
  expect(await screening.test(screeningCompanyId, owner)).toMatchObject({ passed: true });

  expect(sent).toEqual(Array(2).fill({ url: "https://my-res.services.ai.azure.com/anthropic/v1/messages", authorization: "Bearer entra-token" }));
  const events = await db.select().from(costEvents).where(eq(costEvents.companyId, screeningCompanyId));
  expect(events.map(event => [event.usageKind, event.provider, event.biller, event.model, event.costStatus])).toEqual([
    ["prompt_injection", "anthropic", "azure_foundry", "claude-haiku-5-5", "estimated"],
    ["prompt_injection", "anthropic", "azure_foundry", "claude-haiku-5-5", "estimated"],
  ]);
}, 60_000);

it("pauses runs and flags Foundry connections with the fix while the host's Azure CLI is signed out, and recovers after az login", async () => {
  const hostCompanyId = randomUUID(), hostAgentId = randomUUID();
  await db.insert(companies).values({ id: hostCompanyId, name: "Foundry host", issuePrefix: "FDH" });
  await db.insert(companyMemberships).values({ companyId: hostCompanyId, principalId: owner, principalType: "user", status: "active", membershipRole: "owner" });
  await db.insert(agents).values({ id: hostAgentId, companyId: hostCompanyId, name: "Host agent", adapterType: "claude_local" });
  const service = aiConnectionService(db);
  const saved = await service.save(hostCompanyId, owner, {
    provider: "anthropic", method: "api_key", name: "Host Foundry", ownership: "shared", allAgents: true, agentIds: [], routing,
  }, "");
  const prepare = () => prepareManagedAiRuntime(db, {
    companyId: hostCompanyId, agentId: hostAgentId, responsibleUserId: owner, adapterType: "claude_local", config: {},
    binding: { provider: "anthropic", method: "api_key", mode: "shared", connectionId: saved.connectionId, grantId: saved.grantId },
  });
  const summary = async () => (await service.list(hostCompanyId, owner)).find(connection => connection.id === saved.connectionId)!;
  const [row] = await db.select().from(toolConnections).where(eq(toolConnections.id, saved.connectionId));

  host.signedIn = false;
  // The run stops before anything starts, with the host's fix rather than a reconnect.
  const failure = await prepare().then(() => null, (error: unknown) => error);
  expect(isFoundryHostSignInFailure(failure)).toBe(true);
  expect((failure as Error).message).toMatch(/Run az login there/);
  expect(await summary()).toMatchObject({ status: "needs_attention", unavailableReason: expect.stringMatching(/Run az login there/) });
  expect(withFoundryHostHealth(row!)).toMatchObject({ healthStatus: "error", healthMessage: expect.stringMatching(/Run az login there/) });
  expect(await service.accountIdentity(hostCompanyId, owner, saved.connectionId)).toMatchObject({
    status: "error", errorCode: "authentication_required", accountLabel: null, message: expect.stringMatching(/Run az login there/),
  });
  expect((await fetchCompanyQuotaWindows(db, hostCompanyId, owner)).find(result => result.source === "azure-foundry-rate-limits"))
    .toMatchObject({ ok: false, errorFamily: "azure_cli_unavailable" });

  host.signedIn = true;
  // Checking the account notices the sign-in at once; the connection and its runs recover with no other change.
  expect(await service.accountIdentity(hostCompanyId, owner, saved.connectionId)).toMatchObject({
    status: "available", accountLabel: "operator@contoso.com", organizationLabel: "tenant-1",
  });
  expect(await summary()).toMatchObject({ status: "connected" });
  expect((await summary()).unavailableReason).toBeUndefined();
  expect(withFoundryHostHealth(row!)).toBe(row);
  const runtime = await prepare();
  await runtime.cleanup();
}, 60_000);
