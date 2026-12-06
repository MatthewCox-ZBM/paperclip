import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import express from "express";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import type { Db } from "@paperclipai/db";
import { foundryInferenceProxyRoutes } from "../routes/foundry-inference.js";
import { AzureCliTokenError, type AzureCliTokenSource } from "../services/azure-cli-token.js";
import {
  createFoundryInferenceProxy,
  FOUNDRY_INFERENCE_PROXY_PATH,
  issueFoundryProxyAccess,
  type FoundryProxyGrant,
  type FoundryProxySelection,
} from "../services/foundry-inference-proxy.js";
import { foundryQuotaWindows, resetFoundryRateLimits } from "../services/foundry-rate-limits.js";

const CONNECTION_ID = "11111111-1111-4111-8111-111111111111";
const GRANT_ID = "22222222-2222-4222-8222-222222222222";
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
  kind: "azure_foundry", protocol: "messages", auth: "azure_cli",
  baseUrl: "https://my-res.services.ai.azure.com", models: [{ id: "claude-haiku-5-5" }],
};
const foundrySelection = (overrides: Partial<{ connectionId: string; grantId: string; routing: unknown }> = {}): FoundryProxySelection => ({
  connection: { id: overrides.connectionId ?? CONNECTION_ID, config: { ai: { provider: "anthropic", method: "api_key", routing: overrides.routing ?? routing } } },
  grant: { id: overrides.grantId ?? GRANT_ID },
});
const sse = 'event: message_start\ndata: {"type":"message_start"}\n\n';
const messages = (model = "claude-haiku-5-5") => JSON.stringify({ model, max_tokens: 16, stream: true, messages: [{ role: "user", content: "hi" }] });

const servers: Server[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) await new Promise((resolve) => server.close(resolve));
  resetFoundryRateLimits();
});

function fakeTokens(...issued: string[]) {
  const forget = vi.fn();
  let index = 0;
  const source: AzureCliTokenSource = {
    getToken: vi.fn(async () => issued[Math.min(index++, issued.length - 1)]!),
    forget,
  };
  return { source, forget };
}

async function startProxy(options: {
  tokens?: AzureCliTokenSource;
  fetchImpl?: typeof fetch;
  select?: (grant: FoundryProxyGrant) => Promise<FoundryProxySelection>;
  now?: () => number;
} = {}) {
  const upstream: Array<{ url: string; headers: Headers; body: string }> = [];
  const fetchImpl = options.fetchImpl ?? (async (url: string | URL | Request, init?: RequestInit) => {
    upstream.push({ url: String(url), headers: new Headers(init?.headers), body: Buffer.from(init?.body as Uint8Array).toString("utf8") });
    return new Response(sse, { status: 200, headers: { "content-type": "text/event-stream; charset=utf-8", "x-internal": "drop-me" } });
  }) as typeof fetch;
  const select = options.select ?? vi.fn(async () => foundrySelection());
  const app = express();
  app.use(FOUNDRY_INFERENCE_PROXY_PATH, foundryInferenceProxyRoutes(createFoundryInferenceProxy({
    db: {} as Db, env, tokens: options.tokens ?? fakeTokens("entra-token-1").source, fetchImpl, select, now: options.now,
  })));
  const server = app.listen(0, "127.0.0.1");
  servers.push(server);
  await new Promise<void>((resolve) => server.once("listening", resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}${FOUNDRY_INFERENCE_PROXY_PATH}`;
  const call = (token: string | null, init: { path?: string; method?: string; body?: string; headers?: Record<string, string> } = {}) =>
    fetch(`${base}${init.path ?? "/v1/messages?beta=true"}`, {
      method: init.method ?? "POST",
      headers: {
        "content-type": "application/json",
        "anthropic-version": "2023-06-01",
        "anthropic-beta": "claude-code-20250219",
        "x-stainless-os": "Linux",
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...init.headers,
      },
      ...(init.method === "GET" ? {} : { body: init.body ?? messages() }),
    });
  return { call, upstream, select };
}

describe("Azure AI Foundry inference proxy", () => {
  it("issues a token for the run's selection, at the API URL runs already use", () => {
    const access = issueFoundryProxyAccess(grant, env);
    expect(access.baseUrl).toBe("http://127.0.0.1:3100/api/internal/foundry-inference");
    expect(access.token.startsWith("pcfoundry_v1.")).toBe(true);
    expect(issueFoundryProxyAccess(grant, env).token).toBe(access.token);
    expect(issueFoundryProxyAccess(grant, { ...env, PAPERCLIP_API_URL: "" , PAPERCLIP_RUNTIME_API_URL: "http://10.0.0.5:3200/" }).baseUrl)
      .toBe("http://10.0.0.5:3200/api/internal/foundry-inference");
  });

  it("forwards Messages calls to the resource with the host's Entra token and streams the answer back", async () => {
    const { token } = issueFoundryProxyAccess(grant, env);
    const proxy = await startProxy();
    const response = await proxy.call(token);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/event-stream");
    expect(response.headers.get("x-internal")).toBeNull();
    expect(await response.text()).toBe(sse);
    expect(proxy.upstream).toHaveLength(1);
    const [sent] = proxy.upstream;
    expect(sent!.url).toBe("https://my-res.services.ai.azure.com/anthropic/v1/messages?beta=true");
    expect(sent!.headers.get("authorization")).toBe("Bearer entra-token-1");
    expect(sent!.headers.get("anthropic-version")).toBe("2023-06-01");
    expect(sent!.headers.get("anthropic-beta")).toBe("claude-code-20250219");
    expect(sent!.headers.get("x-stainless-os")).toBeNull();
    expect(JSON.parse(sent!.body).model).toBe("claude-haiku-5-5");
    // The run's own token never reaches Azure.
    expect([...sent!.headers.values()].join(" ")).not.toContain("pcfoundry_v1.");
  });

  it("refuses a missing, tampered, or foreign token before anything reaches Azure", async () => {
    const { token } = issueFoundryProxyAccess(grant, env);
    const foreign = issueFoundryProxyAccess(grant, { ...env, BETTER_AUTH_SECRET: "another-instance" }).token;
    const tampered = token.replace(/.$/, (c) => (c === "A" ? "B" : "A"));
    const proxy = await startProxy();
    for (const presented of [null, "not-a-proxy-token", tampered, foreign]) {
      const response = await proxy.call(presented);
      expect(response.status).toBe(401);
      expect((await response.json()).error.type).toBe("authentication_error");
    }
    expect(proxy.upstream).toHaveLength(0);
  });

  it("re-admits the run's selection, refusing a changed or revoked one, and caches a success briefly", async () => {
    const { token } = issueFoundryProxyAccess(grant, env);
    for (const select of [
      async () => { throw new Error("Connection is not shared with this user"); },
      async () => foundrySelection({ grantId: "33333333-3333-4333-8333-333333333333" }),
      async () => foundrySelection({ routing: { kind: "gateway", protocol: "messages", baseUrl: "https://gw.example" } }),
    ]) {
      const proxy = await startProxy({ select });
      const response = await proxy.call(token);
      expect(response.status).toBe(403);
      expect((await response.json()).error.type).toBe("permission_error");
      expect(proxy.upstream).toHaveLength(0);
    }
    let now = 1_000_000;
    const select = vi.fn(async () => foundrySelection());
    const proxy = await startProxy({ select, now: () => now });
    await (await proxy.call(token)).text();
    await (await proxy.call(token)).text();
    expect(select).toHaveBeenCalledTimes(1);
    expect(select).toHaveBeenCalledWith(expect.objectContaining({ companyId: "company-1", agentId: "agent-1", binding: grant.binding }));
    now += 31_000;
    await (await proxy.call(token)).text();
    expect(select).toHaveBeenCalledTimes(2);
  });

  it("allows only the connection's deployments and the Messages endpoints", async () => {
    const { token } = issueFoundryProxyAccess(grant, env);
    const proxy = await startProxy();
    expect((await proxy.call(token, { body: messages("claude-opus-5-5") })).status).toBe(403);
    expect((await proxy.call(token, { body: "{not json" })).status).toBe(400);
    expect((await proxy.call(token, { path: "/v1/models", method: "GET" })).status).toBe(405);
    expect((await proxy.call(token, { path: "/v1/complete" })).status).toBe(404);
    expect(proxy.upstream).toHaveLength(0);
    expect((await proxy.call(token, { path: "/v1/messages/count_tokens" })).status).toBe(200);
    expect(proxy.upstream[0]!.url).toBe("https://my-res.services.ai.azure.com/anthropic/v1/messages/count_tokens");
  });

  it("renews a token Foundry refuses, once", async () => {
    const { token } = issueFoundryProxyAccess(grant, env);
    const tokens = fakeTokens("stale-token", "fresh-token", "fresh-token-2");
    const statuses = [401, 200];
    const seen: string[] = [];
    const fetchImpl = (async (_url: string | URL | Request, init?: RequestInit) => {
      seen.push(new Headers(init?.headers).get("authorization")!);
      const status = statuses.shift() ?? 401;
      return status === 200 ? new Response(sse, { status, headers: { "content-type": "text/event-stream" } }) : new Response('{"error":"secret-upstream-detail"}', { status });
    }) as typeof fetch;
    const proxy = await startProxy({ tokens: tokens.source, fetchImpl });
    expect((await proxy.call(token)).status).toBe(200);
    expect(seen).toEqual(["Bearer stale-token", "Bearer fresh-token"]);
    expect(tokens.forget).toHaveBeenCalledWith("stale-token", undefined);
    // Refused twice: the second 401 is the answer.
    const again = await proxy.call(token);
    expect(again.status).toBe(401);
    expect(seen).toHaveLength(4);
  });

  it("reports the host's Azure CLI, an unreachable resource, and a redirect without detail from either", async () => {
    const { token } = issueFoundryProxyAccess(grant, env);
    const signedOut: AzureCliTokenSource = {
      getToken: async () => { throw new AzureCliTokenError("azure_cli_signed_out", "The Azure CLI on the Paperclip host could not issue a Foundry token. Sign in there with az login."); },
      forget: () => undefined,
    };
    const noAz = await startProxy({ tokens: signedOut });
    const cli = await noAz.call(token);
    expect(cli.status).toBe(503);
    expect((await cli.json()).error.message).toMatch(/az login/);

    const unreachable = await startProxy({ fetchImpl: (async () => { throw new Error("getaddrinfo ENOTFOUND secret-host"); }) as typeof fetch });
    const network = await unreachable.call(token);
    expect(network.status).toBe(502);
    expect(await network.text()).not.toContain("secret-host");

    const redirecting = await startProxy({ fetchImpl: (async () => new Response(null, { status: 302, headers: { location: "https://elsewhere.example" } })) as typeof fetch });
    expect((await redirecting.call(token)).status).toBe(502);
  });

  it("records the rate limits Foundry reports, a 429 included, for the run's connection only", async () => {
    // Readings refill from the moment they are recorded; a still clock reads them as observed.
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() });
    onTestFinished(() => { vi.useRealTimers(); });
    const { token } = issueFoundryProxyAccess(grant, env);
    const limited = await startProxy({
      fetchImpl: (async () => new Response('{"type":"error"}', { status: 429, headers: {
        "content-type": "application/json",
        "x-ratelimit-key": "claude-haiku-5-5",
        "x-ratelimit-limit-tokens": "1000", "x-ratelimit-remaining-tokens": "0", "x-ratelimit-renewalperiod-tokens": "60",
        "x-ratelimit-limit-requests": "10", "x-ratelimit-remaining-requests": "4", "x-ratelimit-renewalperiod-requests": "60",
      } })) as typeof fetch,
    });
    // A refused proxy token never reaches Foundry, so it records nothing.
    expect((await limited.call(token.replace(/.$/, (c) => (c === "A" ? "B" : "A")))).status).toBe(401);
    expect(foundryQuotaWindows(CONNECTION_ID, ["claude-haiku-5-5"]).windows[0]!.valueLabel).toBe("Not observed yet");

    expect((await limited.call(token)).status).toBe(429);
    expect(foundryQuotaWindows(CONNECTION_ID, ["claude-haiku-5-5"]).windows.map(window => [window.label, window.usedPercent])).toEqual([
      ["claude-haiku-5-5 · tokens/min", 100],
      ["claude-haiku-5-5 · requests/min", 60],
    ]);
    expect(foundryQuotaWindows("other-connection", ["claude-haiku-5-5"]).windows[0]!.valueLabel).toBe("Not observed yet");
  });
});
