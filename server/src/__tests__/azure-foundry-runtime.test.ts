import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import express from "express";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { agents, companies, companyMemberships, createDb, environments, toolConnections } from "@paperclipai/db";
import { startEmbeddedPostgresTestDatabase } from "@paperclipai/db/test-embedded-postgres";
import { foundryInferenceProxyRoutes } from "../routes/foundry-inference.js";
import { prepareManagedAiRuntime } from "../services/ai-connection-runtime.js";
import { aiConnectionService } from "../services/ai-connections.js";
import { createFoundryInferenceProxy, FOUNDRY_INFERENCE_PROXY_PATH } from "../services/foundry-inference-proxy.js";

let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
let db: ReturnType<typeof createDb>;
let home: string;
const companyId = randomUUID(), agentId = randomUUID(), owner = "foundry-owner";
const routing = {
  kind: "azure_foundry", protocol: "messages", auth: "azure_cli",
  baseUrl: "https://my-res.services.ai.azure.com", models: [{ id: "claude-haiku-5-5" }, { id: "claude-sonnet-5-5" }],
} as const;

beforeAll(async () => {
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
