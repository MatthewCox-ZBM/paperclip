import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { randomUUID } from "node:crypto";
import express from "express";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { activityLog, agents, companies, costEvents, createDb, heartbeatRuns, type Db } from "@paperclipai/db";
import { foundryInferenceProxyRoutes } from "../routes/foundry-inference.js";
import { foundryToolsProxyRoutes } from "../routes/foundry-tools.js";
import type { AzureCliTokenSource } from "../services/azure-cli-token.js";
import {
  createFoundryInferenceProxy,
  FOUNDRY_INFERENCE_PROXY_PATH,
  issueFoundryProxyAccess,
  type FoundryProxyGrant,
  type FoundryProxySelection,
} from "../services/foundry-inference-proxy.js";
import { foundryQuotaWindows, resetFoundryRateLimits } from "../services/foundry-rate-limits.js";
import {
  FOUNDRY_TOOLS_PROXY_PATH,
  foundryToolsEnv,
  issueFoundryToolsAccess,
  readFoundryToolsGrant,
} from "../services/foundry-tools-access.js";
import { createFoundryToolsProxy, type FoundryToolCostEvent, type FoundryToolsRun } from "../services/foundry-tools-proxy.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

const CONNECTION_ID = "11111111-1111-4111-8111-111111111111";
const GRANT_ID = "22222222-2222-4222-8222-222222222222";
const RUN_ID = "33333333-3333-4333-8333-333333333333";
const env = { BETTER_AUTH_SECRET: "test-instance-secret", PAPERCLIP_API_URL: "http://127.0.0.1:3100" };
const grant: FoundryProxyGrant = {
  companyId: "company-1",
  agentId: "agent-1",
  responsibleUserId: "user-1",
  adapterType: "claude_local",
  binding: { mode: "shared", provider: "anthropic", method: "api_key", connectionId: CONNECTION_ID, grantId: GRANT_ID },
  connectionId: CONNECTION_ID,
  grantId: GRANT_ID,
};
const routing = {
  kind: "azure_foundry", protocol: "messages", auth: "azure_cli", baseUrl: "https://my-res.services.ai.azure.com",
  models: [{ id: "claude-haiku-5-5" }], decisionDeployment: "decision-model-1",
};
const selection = (overrides: { routing?: unknown } = {}): FoundryProxySelection => ({
  connection: { id: CONNECTION_ID, config: { ai: { provider: "anthropic", method: "api_key", routing: overrides.routing ?? routing } } },
  grant: { id: GRANT_ID },
});
const running: FoundryToolsRun = { status: "running", issueId: "issue-1", projectId: "project-1", billingCode: "QA" };
const toolsToken = (runId = RUN_ID) => issueFoundryToolsAccess({ grant, runId, routing }, env).token;

const claudeAnswer = JSON.stringify({
  id: "msg_1", type: "message", model: "claude-haiku-5-5", content: [{ type: "text", text: "Smith" }],
  usage: { input_tokens: 1000, cache_creation_input_tokens: 200, cache_read_input_tokens: 300, output_tokens: 100 },
});
const decisionAnswer = JSON.stringify({ id: "dec_1", model: "microsoft-decision-1", answers: { q1: { choice: "a" } }, usage: { input_tokens: 1000, output_tokens: 10 } });
const streamed = [
  'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_2","model":"claude-haiku-5-5","usage":{"input_tokens":50,"output_tokens":1}}}\n\n',
  'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"hi"}}\n\n',
  'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":7}}\n\n',
  'event: message_stop\ndata: {"type":"message_stop"}\n\n',
].join("");

const servers: Server[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) await new Promise((resolve) => server.close(resolve));
  resetFoundryRateLimits();
});

function fakeTokens(): AzureCliTokenSource {
  return { getToken: vi.fn(async () => "entra-token-1"), forget: vi.fn() };
}

type Upstream = { url: string; headers: Headers; body: string };

async function listen(app: express.Express, path: string) {
  const server = app.listen(0, "127.0.0.1");
  servers.push(server);
  await new Promise<void>((resolve) => server.once("listening", resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}${path}`;
}

async function startTools(options: {
  answer?: () => Response;
  run?: FoundryToolsRun | null;
  select?: () => Promise<FoundryProxySelection>;
  recordCost?: (companyId: string, event: FoundryToolCostEvent) => Promise<void>;
  db?: Db;
} = {}) {
  const upstream: Upstream[] = [];
  const costs: FoundryToolCostEvent[] = [];
  const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
    upstream.push({ url: String(url), headers: new Headers(init?.headers), body: Buffer.from(init?.body as Uint8Array).toString("utf8") });
    return options.answer ? options.answer() : new Response(claudeAnswer, {
      status: 200, headers: { "content-type": "application/json", "x-ratelimit-limit-requests": "100", "x-ratelimit-remaining-requests": "99", "x-ratelimit-key": "claude-haiku-5-5" },
    });
  }) as typeof fetch;
  const app = express();
  app.use(FOUNDRY_TOOLS_PROXY_PATH, foundryToolsProxyRoutes(createFoundryToolsProxy({
    db: options.db ?? ({} as Db), env, tokens: fakeTokens(), fetchImpl,
    select: options.select ?? (async () => selection()),
    ...(options.db ? {} : {
      findRun: async () => (options.run === undefined ? running : options.run),
      recordCost: options.recordCost ?? (async (_companyId: string, event: FoundryToolCostEvent) => { costs.push(event); }),
    }),
  })));
  const base = await listen(app, FOUNDRY_TOOLS_PROXY_PATH);
  const call = (token: string | null, path: string, body: unknown) => fetch(`${base}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", "anthropic-version": "2023-06-01", ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body),
  });
  return { call, upstream, costs };
}

const messages = (model = "claude-haiku-5-5") => ({ model, max_tokens: 64, messages: [{ role: "user", content: "Type a surname." }] });
const decision = (model = "decision-model-1") => ({ model, state: { page: "login" }, questions: { q1: { type: "choice", options: ["a", "b"] } } });

describe("Azure AI Foundry tools route", () => {
  it("issues a per-run token and the three run variables", () => {
    const access = issueFoundryToolsAccess({ grant, runId: RUN_ID, routing: { baseUrl: "https://my-res.services.ai.azure.com/" } }, env);
    expect(access.url).toBe("http://127.0.0.1:3100/api/internal/foundry-tools");
    expect(access.token.startsWith("pcfoundrytools_v1.")).toBe(true);
    expect(foundryToolsEnv(access)).toEqual({
      PAPERCLIP_FOUNDRY_TOOLS_URL: "http://127.0.0.1:3100/api/internal/foundry-tools",
      PAPERCLIP_FOUNDRY_TOOLS_TOKEN: access.token,
      PAPERCLIP_FOUNDRY_RESOURCE: "https://my-res.services.ai.azure.com",
    });
    expect(readFoundryToolsGrant(access.token, env)).toEqual({ grant: expect.objectContaining({ agentId: "agent-1" }), runId: RUN_ID });
  });

  it("accepts neither the harness token here nor the tools token at the harness route", async () => {
    const harnessToken = issueFoundryProxyAccess(grant, env).token;
    expect(readFoundryToolsGrant(harnessToken, env)).toBeNull();
    const tools = await startTools();
    expect((await tools.call(harnessToken, "/browser-testing/anthropic/v1/messages", messages())).status).toBe(401);

    const app = express();
    app.use(FOUNDRY_INFERENCE_PROXY_PATH, foundryInferenceProxyRoutes(createFoundryInferenceProxy({
      db: {} as Db, env, tokens: fakeTokens(), fetchImpl: (async () => new Response("{}")) as typeof fetch, select: async () => selection(),
    })));
    const harnessBase = await listen(app, FOUNDRY_INFERENCE_PROXY_PATH);
    const refused = await fetch(`${harnessBase}/v1/messages`, {
      method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${toolsToken()}` }, body: JSON.stringify(messages()),
    });
    expect(refused.status).toBe(401);
  });

  it("refuses a path without a valid tool name, and paths other than the two calls", async () => {
    const tools = await startTools();
    expect((await tools.call(toolsToken(), "/Browser%20Testing/anthropic/v1/messages", messages())).status).toBe(404);
    expect((await tools.call(toolsToken(), "/browser-testing/anthropic/v1/complete", messages())).status).toBe(404);
    expect((await tools.call(toolsToken(), "/browser-testing/v1/messages", messages())).status).toBe(404);
    expect(tools.upstream).toHaveLength(0);
  });

  it("refuses a run that is not running, and a run the agent does not own", async () => {
    for (const run of [{ ...running, status: "succeeded" }, null]) {
      const tools = await startTools({ run });
      const response = await tools.call(toolsToken(), "/browser-testing/anthropic/v1/messages", messages());
      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject({ error: { message: expect.stringContaining("run has ended") } });
      expect(tools.upstream).toHaveLength(0);
    }
  });

  it("refuses a run whose connection selection changed", async () => {
    const tools = await startTools({ select: async () => selection({ routing: { ...routing, kind: "anthropic_compatible" } }) });
    expect((await tools.call(toolsToken(), "/browser-testing/anthropic/v1/messages", messages())).status).toBe(403);
  });

  it("allows Messages calls only to the connection's Claude deployments", async () => {
    const tools = await startTools();
    const refused = await tools.call(toolsToken(), "/browser-testing/anthropic/v1/messages", messages("decision-model-1"));
    expect(refused.status).toBe(403);
    expect(tools.upstream).toHaveLength(0);
  });

  it("forwards a Messages call with the host's token and records its cost on the run, naming the tool", async () => {
    const tools = await startTools();
    const response = await tools.call(toolsToken(), "/browser-testing/anthropic/v1/messages", messages());
    expect(response.status).toBe(200);
    expect(await response.text()).toBe(claudeAnswer);
    expect(tools.upstream).toEqual([expect.objectContaining({ url: "https://my-res.services.ai.azure.com/anthropic/v1/messages" })]);
    expect(tools.upstream[0]!.headers.get("authorization")).toBe("Bearer entra-token-1");
    expect(tools.costs).toEqual([expect.objectContaining({
      agentId: "agent-1", heartbeatRunId: RUN_ID, tool: "browser-testing",
      issueId: "issue-1", projectId: "project-1", billingCode: "QA",
      provider: "anthropic", biller: "azure_foundry", billingType: "metered_api", model: "claude-haiku-5-5",
      // Input is uncached input plus cache writes; cache reads are counted apart, as the Claude adapter counts them.
      inputTokens: 1200, cachedInputTokens: 300, outputTokens: 100,
      // 1000 x $0.50 + 300 x $0.05 + 200 x $1 + 100 x $2.50 per million = $0.000965.
      costCents: "0.0965000", costStatus: "estimated", providerRequestId: "msg_1",
      pricingProvenance: expect.objectContaining({ source: "rate_card" }),
      idempotencyKey: expect.stringMatching(new RegExp(`^foundry-tools:${RUN_ID}:`)),
    })]);
    // The answer's rate-limit headers reach the Quota card, as the harness route's do.
    expect(foundryQuotaWindows(CONNECTION_ID, ["claude-haiku-5-5"]).windows[0]!.valueLabel).not.toBe("Not observed yet");
  });

  it("allows decisions only to the connection's decision deployment, and records them as Microsoft's", async () => {
    const tools = await startTools({ answer: () => new Response(decisionAnswer, { status: 200, headers: { "content-type": "application/json" } }) });
    expect((await tools.call(toolsToken(), "/browser-testing/providers/microsoft/v1/systemone", decision("claude-haiku-5-5"))).status).toBe(403);
    const response = await tools.call(toolsToken(), "/browser-testing/providers/microsoft/v1/systemone", decision());
    expect(response.status).toBe(200);
    expect(await response.text()).toBe(decisionAnswer);
    expect(tools.upstream).toEqual([expect.objectContaining({ url: "https://my-res.services.ai.azure.com/providers/microsoft/v1/systemone" })]);
    expect(tools.costs).toEqual([expect.objectContaining({
      tool: "browser-testing", provider: "microsoft", biller: "azure_foundry", model: "microsoft-decision-1",
      inputTokens: 1000, cachedInputTokens: 0, outputTokens: 10,
      // 1010 tokens x 4.2 cents per million.
      costCents: "0.0042420", costStatus: "estimated",
    })]);
  });

  it("refuses decisions when the connection has no decision deployment", async () => {
    const tools = await startTools({ select: async () => selection({ routing: { ...routing, decisionDeployment: undefined } }) });
    const response = await tools.call(toolsToken(), "/browser-testing/providers/microsoft/v1/systemone", decision());
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ error: { message: expect.stringContaining("no decision deployment") } });
  });

  it("passes a streamed answer through unchanged and records the usage it reported", async () => {
    const tools = await startTools({ answer: () => new Response(streamed, { status: 200, headers: { "content-type": "text/event-stream" } }) });
    const response = await tools.call(toolsToken(), "/browser-testing/anthropic/v1/messages", { ...messages(), stream: true });
    expect(await response.text()).toBe(streamed);
    await vi.waitFor(() => expect(tools.costs).toHaveLength(1));
    expect(tools.costs[0]).toMatchObject({ inputTokens: 50, outputTokens: 7, providerRequestId: "msg_2", tool: "browser-testing" });
  });

  it("records nothing for an answer without usage, such as a 429", async () => {
    const limited = JSON.stringify({ type: "error", error: { type: "rate_limit_error", message: "slow down" } });
    const tools = await startTools({ answer: () => new Response(limited, { status: 429, headers: { "content-type": "application/json", "retry-after": "2" } }) });
    const response = await tools.call(toolsToken(), "/browser-testing/anthropic/v1/messages", messages());
    expect(response.status).toBe(429);
    expect(response.headers.get("retry-after")).toBe("2");
    expect(await response.text()).toBe(limited);
    expect(tools.costs).toHaveLength(0);
  });

  it("still returns the answer when the cost cannot be written", async () => {
    const tools = await startTools({ recordCost: async () => { throw new Error("database unavailable"); } });
    const response = await tools.call(toolsToken(), "/browser-testing/anthropic/v1/messages", messages());
    expect(response.status).toBe(200);
    expect(await response.text()).toBe(claudeAnswer);
  });
});

const support = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = support.supported ? describe : describe.skip;

describeEmbeddedPostgres("Azure AI Foundry tools route with the ledger", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-foundry-tools-");
    db = createDb(tempDb.connectionString);
  }, 20_000);

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  it("writes the call's cost event on the run with the run's ledger scope and the tool", async () => {
    const companyId = randomUUID(), agentId = randomUUID(), runId = randomUUID();
    await db.insert(companies).values({
      id: companyId, name: "Paperclip", requireBoardApprovalForNewAgents: false,
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
    });
    await db.insert(agents).values({
      id: agentId, companyId, name: "Builder qa", role: "engineer", status: "active",
      adapterType: "claude_local", adapterConfig: {}, runtimeConfig: {}, permissions: {},
    });
    await db.insert(heartbeatRuns).values({
      id: runId, companyId, agentId, status: "running", usageJson: { ledgerScope: { issueId: null, projectId: null, billingCode: "QA" } },
    });
    const owned = { ...grant, companyId, agentId };
    const token = issueFoundryToolsAccess({ grant: owned, runId, routing }, env).token;
    const tools = await startTools({ db, select: async () => selection() });

    expect((await tools.call(token, "/browser-testing/anthropic/v1/messages", messages())).status).toBe(200);
    const [event] = await db.select().from(costEvents).where(eq(costEvents.heartbeatRunId, runId));
    expect(event).toMatchObject({
      companyId, agentId, heartbeatRunId: runId, tool: "browser-testing", usageKind: "agent", billingCode: "QA",
      provider: "anthropic", biller: "azure_foundry", billingType: "metered_api", model: "claude-haiku-5-5",
      inputTokens: 1200, cachedInputTokens: 300, outputTokens: 100, costStatus: "estimated",
    });
    expect(event!.costCents).toBeCloseTo(0.0965, 7);

    await db.update(heartbeatRuns).set({ status: "succeeded" }).where(eq(heartbeatRuns.id, runId));
    expect((await tools.call(token, "/browser-testing/anthropic/v1/messages", messages())).status).toBe(403);
    await db.delete(costEvents);
    await db.delete(activityLog);
  });
});
