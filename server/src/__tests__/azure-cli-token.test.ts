import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { AZURE_MANAGEMENT_TOKEN_SCOPE, AzureCliTokenError, createAzureCliTokenSource, FOUNDRY_TOKEN_SCOPE } from "../services/azure-cli-token.js";

const made: string[] = [];
afterAll(async () => {
  for (const dir of made) await rm(dir, { recursive: true, force: true });
});

/** An executable `az` running `script`, recording each run's arguments in `runs`. */
async function fakeAz(script: string) {
  const dir = await mkdtemp(path.join(tmpdir(), "fake-az-"));
  made.push(dir);
  const command = path.join(dir, "az");
  await writeFile(command, `#!/bin/sh\necho "$@" >> "$(dirname "$0")/runs"\n${script}\n`);
  await chmod(command, 0o755);
  const runs = async () => (await readFile(path.join(dir, "runs"), "utf8").catch(() => "")).trim().split("\n").filter(Boolean);
  return { command, runs };
}

const reply = (token: string, expiresOnSeconds: number) =>
  `echo '{"accessToken":"${token}","expires_on":${expiresOnSeconds},"tokenType":"Bearer"}'`;
const HOUR = 3600;

describe.skipIf(process.platform === "win32")("Azure CLI token source", () => {
  it("remembers a failed sign-in briefly, rechecks on request, and records each outcome", async () => {
    const nowMs = 1_800_000_000_000;
    // Signed out until the test creates the signed-in marker, as `az login` would.
    const az = await fakeAz(`if [ -f "$(dirname "$0")/signed-in" ]; then ${reply("entra-token-after-login", nowMs / 1000 + HOUR)}; else echo "AADSTS700082: The refresh token has expired" >&2; exit 1; fi`);
    let now = nowMs;
    const source = createAzureCliTokenSource({ command: az.command, now: () => now });
    expect(source.signInState?.()).toBeUndefined();

    await expect(source.getToken()).rejects.toMatchObject({ code: "azure_cli_signed_out" });
    expect(source.signInState?.()).toMatchObject({ state: "unavailable", code: "azure_cli_signed_out", observedAt: nowMs });
    // Within 30 seconds the failure is repeated without starting az again.
    now += 10_000;
    await expect(source.getToken()).rejects.toMatchObject({ code: "azure_cli_signed_out" });
    expect(await az.runs()).toHaveLength(1);

    // An operator signs in; a recheck notices at once, and the state follows.
    await writeFile(path.join(path.dirname(az.command), "signed-in"), "");
    expect(await source.getToken(undefined, { recheck: true })).toBe("entra-token-after-login");
    expect(source.signInState?.()).toMatchObject({ state: "signed_in", expiresOnTimestamp: nowMs + HOUR * 1000 });
    expect(await az.runs()).toHaveLength(2);
    // No message az printed is ever kept.
    expect(JSON.stringify(source.signInState?.())).not.toContain("AADSTS");
  });

  it("asks az for a Foundry-scoped token, with the tenant when given, and reuses it until it nears expiry", async () => {
    const nowMs = 1_800_000_000_000;
    const az = await fakeAz(reply("entra-token-secret", nowMs / 1000 + HOUR));
    let now = nowMs;
    const source = createAzureCliTokenSource({ command: az.command, now: () => now });
    expect(await source.getToken("contoso.onmicrosoft.com")).toBe("entra-token-secret");
    expect(await source.getToken("contoso.onmicrosoft.com")).toBe("entra-token-secret");
    expect(await az.runs()).toEqual([`account get-access-token --output json --scope ${FOUNDRY_TOKEN_SCOPE} --tenant contoso.onmicrosoft.com`]);
    // Inside the last five minutes, the next request gets a new token.
    now = nowMs + (HOUR - 4 * 60) * 1000;
    await source.getToken("contoso.onmicrosoft.com");
    expect(await az.runs()).toHaveLength(2);
    // Each tenant has its own token; the CLI's current tenant passes no --tenant.
    await source.getToken();
    expect((await az.runs())[2]).toBe(`account get-access-token --output json --scope ${FOUNDRY_TOKEN_SCOPE}`);
  });

  it("issues tokens for another scope, such as Azure Resource Manager's for cost imports", async () => {
    const az = await fakeAz(reply("management-token", Math.floor(Date.now() / 1000) + HOUR));
    const source = createAzureCliTokenSource({ command: az.command, scope: AZURE_MANAGEMENT_TOKEN_SCOPE });
    expect(await source.getToken("contoso.onmicrosoft.com")).toBe("management-token");
    expect(await az.runs()).toEqual([`account get-access-token --output json --scope ${AZURE_MANAGEMENT_TOKEN_SCOPE} --tenant contoso.onmicrosoft.com`]);
  });

  it("shares one az run among concurrent requests, and forgets a token Foundry refused", async () => {
    const az = await fakeAz(`sleep 0.2; ${reply("shared-token", Math.floor(Date.now() / 1000) + HOUR)}`);
    const source = createAzureCliTokenSource({ command: az.command });
    const tokens = await Promise.all([source.getToken(), source.getToken(), source.getToken()]);
    expect(new Set(tokens)).toEqual(new Set(["shared-token"]));
    expect(await az.runs()).toHaveLength(1);
    source.forget("some-other-token");
    await source.getToken();
    expect(await az.runs()).toHaveLength(1);
    source.forget("shared-token");
    await source.getToken();
    expect(await az.runs()).toHaveLength(2);
  });

  it("reads a CLI that prints only expiresOn, in this machine's zone", async () => {
    const az = await fakeAz(`echo '{"accessToken":"older-cli-token","expiresOn":"2999-01-01 00:00:00.000000"}'`);
    expect(await createAzureCliTokenSource({ command: az.command }).getToken()).toBe("older-cli-token");
  });

  it.each([
    ["signed out", `echo "ERROR: Please run 'az login' for user@contoso.com secret-detail" >&2; exit 1`, "azure_cli_signed_out"],
    ["unreadable output", `echo 'not json secret-detail'`, "azure_cli_invalid_response"],
    ["a reply without expiry", `echo '{"accessToken":"secret-detail"}'`, "azure_cli_invalid_response"],
    ["too slow", "sleep 5", "azure_cli_timeout"],
  ])("reports %s as a fixed message, never what az printed", async (_label, script, code) => {
    const az = await fakeAz(script);
    const failure = await createAzureCliTokenSource({ command: az.command, timeoutMs: 1_000 }).getToken().catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(AzureCliTokenError);
    expect((failure as AzureCliTokenError).code).toBe(code);
    expect((failure as Error).message).not.toMatch(/secret-detail|contoso/);
  });

  it("reports a missing az", async () => {
    const failure = await createAzureCliTokenSource({ command: path.join(tmpdir(), "no-such-az-for-this-test") }).getToken().catch((error: unknown) => error);
    expect((failure as AzureCliTokenError).code).toBe("azure_cli_missing");
  });
});
