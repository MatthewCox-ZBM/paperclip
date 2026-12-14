import { execFileSync } from "node:child_process";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PluginWebhookInput } from "@paperclipai/plugin-sdk";
import { createTestHarness, type TestHarness } from "@paperclipai/plugin-sdk/testing";
import manifest from "../src/manifest.js";
import plugin from "../src/worker.js";
import { checkRequestSignature, requestSignature, signedUrl, urlSignature } from "../src/inbound-auth.js";
import type { InboundWebhook } from "../src/inbound-config.js";
import { requestEnv, runScript, type ScriptRequest, type ScriptResult } from "../src/inbound-script.js";
import { handleInbound, inboundIdle, type InboundOverview } from "../src/inbound.js";

const COMPANY = "company-1";
const ID = "0123456789abcdef0123456789abcdef";
const BASE = "https://hooks.example.com";
const secret = (secretId: string) => ({ type: "secret_ref", secretId });
const hasPwsh = (() => {
  try {
    execFileSync("pwsh", ["-NoProfile", "-Command", "exit 0"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

function webhook(overrides: Partial<InboundWebhook> = {}): InboundWebhook {
  return {
    id: ID, name: "deploy", enabled: true, shell: "bash", script: "echo hi", timeoutSeconds: 60, urlVersion: 1, env: [],
    requestSigningSecret: null, requestSigningSecretPath: "inboundWebhooks.0.requestSigningSecret", ...overrides,
  };
}

function request(overrides: Partial<ScriptRequest> = {}): ScriptRequest {
  return { companyId: COMPANY, requestId: "req-1", query: {}, body: null, rawBody: "", ...overrides };
}

describe("URL and request signatures", () => {
  it("signs the company, the webhook and its URL version, so changing any gives another URL", () => {
    const sig = urlSignature("key", COMPANY, ID, 1);
    expect(sig).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(urlSignature("key", COMPANY, ID, 2)).not.toBe(sig);
    expect(urlSignature("key", "company-2", ID, 1)).not.toBe(sig);
    expect(urlSignature("other", COMPANY, ID, 1)).not.toBe(sig);
    expect(signedUrl(BASE, ID, sig)).toBe(`${BASE}/api/plugins/paperclip.event-webhooks/webhooks/inbound?hook=${ID}&sig=${sig}`);
  });

  it("accepts a request signed within the window once, and refuses a replay, an old timestamp and a wrong signature", () => {
    const now = 1_800_000_000_000;
    const ts = String(now / 1000);
    const headers = { "x-paperclip-timestamp": ts, "x-paperclip-signature": requestSignature("s3cret", ts, '{"a":1}') };
    expect(checkRequestSignature("s3cret", headers, '{"a":1}', now)).toBeNull();
    expect(checkRequestSignature("s3cret", headers, '{"a":1}', now)).toBe("this signed request was already received");
    expect(checkRequestSignature("s3cret", headers, '{"a":2}', now)).toBe("X-Paperclip-Signature doesn't match the body");
    expect(checkRequestSignature("s3cret", headers, '{"a":1}', now + 301_000)).toMatch(/within 300 seconds/);
    expect(checkRequestSignature("s3cret", {}, "", now)).toBe("missing X-Paperclip-Timestamp or X-Paperclip-Signature");
  });
});

describe("script variables", () => {
  it("gives query values and top-level body fields as PC_ variables, without the URL's own parameters", () => {
    const env = requestEnv(webhook(), request({
      query: { hook: ID, sig: "secret-sig", branch: "main", "order-id": "7", tag: ["a", "b"], "--": "x" },
      body: { ref: "refs/heads/main", count: 3, commit: { id: "abc" }, note: "a\0b", big: "x".repeat(40_000) },
    }), "/tmp/body.json");
    expect(env).toEqual({
      PC_WEBHOOK_ID: ID,
      PC_WEBHOOK_NAME: "deploy",
      PC_COMPANY_ID: COMPANY,
      PC_REQUEST_ID: "req-1",
      PC_BODY_FILE: "/tmp/body.json",
      PC_QUERY_BRANCH: "main",
      PC_QUERY_ORDER_ID: "7",
      PC_QUERY_TAG: "a",
      PC_QUERY_JSON: JSON.stringify({ branch: "main", "order-id": "7", tag: ["a", "b"], "--": "x" }),
      PC_BODY_REF: "refs/heads/main",
      PC_BODY_COUNT: "3",
      PC_BODY_COMMIT: '{"id":"abc"}',
      PC_BODY_NOTE: "ab",
    });
  });

  it("keeps the first key that claims a variable name", () => {
    const env = requestEnv(webhook(), request({ query: { "a-b": "first", a_b: "second" } }), "/tmp/b");
    expect(env.PC_QUERY_A_B).toBe("first");
  });
});

describe("runScript", () => {
  it("runs bash as the worker's OS user with its own variables, the request variables and the body on stdin and in a file", async () => {
    const script = [
      'echo "uid=$(id -u) region=$REGION branch=$PC_QUERY_BRANCH ref=$PC_BODY_REF"',
      'echo "stdin=$(cat)"',
      'echo "file=$(cat "$PC_BODY_FILE")"',
      'echo "home=$HOME"',
      "exit 3",
    ].join("\n");
    const result = await runScript(webhook({ script }), request({
      query: { branch: "main" }, body: { ref: "r1" }, rawBody: '{"ref":"r1"}',
    }), { REGION: "eu" });
    expect(result).toMatchObject({ exitCode: 3, timedOut: false, error: null });
    expect(result.stdout).toBe([
      `uid=${process.getuid!()} region=eu branch=main ref=r1`,
      'stdin={"ref":"r1"}',
      'file={"ref":"r1"}',
      `home=${(await import("node:os")).homedir()}`,
      "",
    ].join("\n"));
  });

  it("stops a script at its timeout, with what it started", async () => {
    const result = await runScript(webhook({ script: "sleep 30 & sleep 30", timeoutSeconds: 0.2 }), request(), {});
    expect(result).toMatchObject({ timedOut: true, exitCode: null, signal: "SIGTERM" });
    expect(result.durationMs).toBeLessThan(5_000);
  });

  it("reports a shell that can't start", async () => {
    const result = await runScript(webhook(), request(), { PATH: "/nonexistent" });
    expect(result.error).toMatch(/ENOENT/);
  });

  it.skipIf(!hasPwsh)("runs PowerShell with the request variables", async () => {
    const script = '$body = Get-Content $env:PC_BODY_FILE -Raw | ConvertFrom-Json\nWrite-Output "$($env:PC_QUERY_BRANCH) $($body.ref)"';
    const result = await runScript(webhook({ shell: "pwsh", script }), request({ query: { branch: "main" }, rawBody: '{"ref":"r1"}' }), {});
    expect(result).toMatchObject({ exitCode: 0, error: null });
    expect(result.stdout.trim()).toBe("main r1");
  }, 30_000);
});

describe("inbound requests", () => {
  let harness: TestHarness;

  const inbound = (overrides: Record<string, unknown> = {}) => ({
    id: ID, name: "deploy", shell: "bash", script: 'echo "$TOKEN $PC_QUERY_BRANCH $PC_BODY_REF"',
    env: [{ name: "TOKEN", secret: secret("token") }], ...overrides,
  });

  async function start(config: Record<string, unknown>) {
    harness = createTestHarness({ manifest, config });
    vi.spyOn(harness.ctx.secrets, "resolve").mockImplementation((async (ref: { secretId: string }) =>
      ({ token: "token-value", signing: "signing-secret" })[ref.secretId] ?? "") as never);
    await plugin.definition.onConfigChanged?.({}, { companyId: COMPANY } as never);
    await plugin.definition.setup(harness.ctx);
  }

  /** A call from a person the host lets change the plugin's settings, and one from a member it doesn't. */
  const settingsManager = { actor: { type: "user" as const, userId: "admin-1", canManagePluginSettings: true }, companyId: COMPANY };
  const member = { actor: { type: "user" as const, userId: "member-1" }, companyId: COMPANY };

  async function overview() {
    return harness.getData<InboundOverview>("inbound.webhooks", { companyId: COMPANY }, settingsManager);
  }

  async function urlParams() {
    const url = new URL((await overview()).webhooks[0].url!);
    return { hook: url.searchParams.get("hook")!, sig: url.searchParams.get("sig")! };
  }

  function input(query: Record<string, string>, body: unknown = { ref: "r1" }, headers: Record<string, string> = {}): PluginWebhookInput {
    return {
      endpointKey: "inbound", headers: { "content-type": "application/json", ...headers }, rawBody: JSON.stringify(body),
      parsedBody: body, query, requestId: "req-1",
    };
  }

  const finished = (result: Partial<ScriptResult> = {}): ScriptResult => ({
    exitCode: 0, signal: null, timedOut: false, error: null, stdout: "ok", stderr: "", durationMs: 5, ...result,
  });

  beforeEach(() => vi.useRealTimers());
  afterEach(async () => {
    await inboundIdle();
    vi.restoreAllMocks();
  });

  it("shows no URL until the public base URL is set, then a signed URL for each webhook", async () => {
    await start({ inboundWebhooks: [inbound()] });
    expect((await overview()).webhooks[0]).toMatchObject({ id: ID, name: "deploy", url: null, runs: [] });
    await start({ inboundBaseUrl: BASE, inboundWebhooks: [inbound()] });
    expect((await overview()).webhooks[0].url).toMatch(new RegExp(`^${BASE}/api/plugins/paperclip.event-webhooks/webhooks/inbound\\?hook=${ID}&sig=`));
  });

  it("answers 202 for a signed URL, runs the script with the resolved secret and the request, and records the run", async () => {
    await start({ inboundBaseUrl: BASE, inboundWebhooks: [inbound()] });
    const run = vi.fn(async () => finished());
    const answer = await handleInbound(harness.ctx, input({ ...(await urlParams()), branch: "main" }), [COMPANY], { run });
    expect(answer).toEqual({ status: 202, body: { status: "accepted", requestId: "req-1" } });
    await inboundIdle();
    expect(run).toHaveBeenCalledWith(expect.objectContaining({ id: ID }), {
      companyId: COMPANY, requestId: "req-1", query: expect.objectContaining({ branch: "main" }), body: { ref: "r1" },
      rawBody: '{"ref":"r1"}',
    }, { TOKEN: "token-value" });
    expect((await overview()).webhooks[0].runs).toEqual([expect.objectContaining({ requestId: "req-1", exitCode: 0, stdout: "ok" })]);
  });

  it("runs the real script through the plugin's webhook handler", async () => {
    await start({ inboundBaseUrl: BASE, inboundWebhooks: [inbound()] });
    const answer = await plugin.definition.onWebhook!(input({ ...(await urlParams()), branch: "main" }));
    expect(answer).toMatchObject({ status: 202 });
    await inboundIdle();
    expect((await overview()).webhooks[0].runs[0]).toMatchObject({ exitCode: 0, stdout: "token-value main r1\n" });
  });

  it("refuses a wrong signature, an unknown webhook, a URL without parameters and a non-JSON body, and runs nothing", async () => {
    await start({ inboundBaseUrl: BASE, inboundWebhooks: [inbound()] });
    const run = vi.fn(async () => finished());
    const { hook, sig } = await urlParams();
    const invalid = { status: 401, body: { error: "invalid webhook URL" } };
    expect(await handleInbound(harness.ctx, input({ hook, sig: `${sig}x` }), [COMPANY], { run })).toEqual(invalid);
    expect(await handleInbound(harness.ctx, input({ hook: "f".repeat(32), sig }), [COMPANY], { run })).toEqual(invalid);
    expect(await handleInbound(harness.ctx, input({}), [COMPANY], { run })).toEqual(invalid);
    expect(await handleInbound(harness.ctx, { ...input({ hook, sig }), headers: { "content-type": "text/plain" } }, [COMPANY], { run }))
      .toMatchObject({ status: 415 });
    expect(run).not.toHaveBeenCalled();
  });

  it("stops the old URL working when the URL version is raised or the signing key is replaced", async () => {
    await start({ inboundBaseUrl: BASE, inboundWebhooks: [inbound()] });
    const run = vi.fn(async () => finished());
    const first = await urlParams();
    await start({ inboundBaseUrl: BASE, inboundWebhooks: [inbound({ urlVersion: 2 })] });
    expect(await handleInbound(harness.ctx, input(first), [COMPANY], { run })).toMatchObject({ status: 401 });
    const second = await urlParams();
    expect(second.sig).not.toBe(first.sig);
    expect(await handleInbound(harness.ctx, input(second), [COMPANY], { run })).toMatchObject({ status: 202 });
    await harness.performAction("inbound.replace-signing-key", { companyId: COMPANY }, settingsManager);
    expect(await handleInbound(harness.ctx, input(second), [COMPANY], { run })).toMatchObject({ status: 401 });
  });

  it("shows the signed URLs and replaces the signing key only for a person who may change the plugin's settings", async () => {
    await start({ inboundBaseUrl: BASE, inboundWebhooks: [inbound()] });
    const run = vi.fn(async () => finished());
    const params = await urlParams();

    await expect(harness.getData("inbound.webhooks", { companyId: COMPANY }, member)).rejects.toThrow(/change this plugin's settings/);
    await expect(harness.getData("inbound.webhooks", { companyId: COMPANY })).rejects.toThrow(/change this plugin's settings/);
    await expect(harness.performAction("inbound.replace-signing-key", { companyId: COMPANY }, member))
      .rejects.toThrow(/change this plugin's settings/);
    expect(await handleInbound(harness.ctx, input(params), [COMPANY], { run })).toMatchObject({ status: 202 });
  });

  it("answers 403 for a disabled webhook", async () => {
    await start({ inboundBaseUrl: BASE, inboundWebhooks: [inbound({ enabled: false })] });
    expect(await handleInbound(harness.ctx, input(await urlParams()), [COMPANY])).toEqual({ status: 403, body: { error: "this webhook is disabled" } });
  });

  it("requires the request signature when the webhook has a signing secret", async () => {
    await start({ inboundBaseUrl: BASE, inboundWebhooks: [inbound({ requestSigningSecret: secret("signing") })] });
    const run = vi.fn(async () => finished());
    const params = await urlParams();
    expect(await handleInbound(harness.ctx, input(params), [COMPANY], { run }))
      .toEqual({ status: 401, body: { error: "missing X-Paperclip-Timestamp or X-Paperclip-Signature" } });
    const now = 1_800_000_000_000;
    const ts = String(now / 1000);
    const headers = { "x-paperclip-timestamp": ts, "x-paperclip-signature": requestSignature("signing-secret", ts, '{"ref":"r1"}') };
    expect(await handleInbound(harness.ctx, input(params, { ref: "r1" }, headers), [COMPANY], { run, now: () => now })).toMatchObject({ status: 202 });
  });

  it("answers 429 while the webhook already has two runs in progress", async () => {
    await start({ inboundBaseUrl: BASE, inboundWebhooks: [inbound()] });
    let finish!: () => void;
    const gate = new Promise<void>((resolve) => { finish = resolve; });
    const run = vi.fn(async () => { await gate; return finished(); });
    const params = await urlParams();
    expect(await handleInbound(harness.ctx, input(params), [COMPANY], { run })).toMatchObject({ status: 202 });
    expect(await handleInbound(harness.ctx, input(params), [COMPANY], { run })).toMatchObject({ status: 202 });
    expect(await handleInbound(harness.ctx, input(params), [COMPANY], { run })).toMatchObject({ status: 429 });
    finish();
    await inboundIdle();
    expect(await handleInbound(harness.ctx, input(params), [COMPANY], { run })).toMatchObject({ status: 202 });
  });
});
