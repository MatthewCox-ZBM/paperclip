import { describe, expect, it, vi } from "vitest";
import { AzureCliTokenError, type AzureCliSignInState, type AzureCliTokenSource } from "../services/azure-cli-token.js";
import {
  checkFoundryHostSignIn,
  foundryHostSignInFailure,
  foundryHostSignInMessage,
  isFoundryHostSignInFailure,
  withFoundryHostHealth,
} from "../services/foundry-host-sign-in.js";

const jwt = (claims: Record<string, unknown>) =>
  ["header", Buffer.from(JSON.stringify(claims)).toString("base64url"), "signature"].join(".");
/** A host whose state a test sets; getToken follows it. */
function host(state: AzureCliSignInState | undefined, token = jwt({ upn: "operator@contoso.com", tid: "tenant-1" })) {
  const source = {
    state,
    getToken: vi.fn(async (_tenantId?: string, _options?: { recheck?: boolean }) => {
      if (source.state?.state === "unavailable") throw new AzureCliTokenError(source.state.code, "fixed");
      return token;
    }),
    forget: vi.fn(),
    signInState: () => source.state,
  };
  return source as typeof source & AzureCliTokenSource;
}
const signedOut: AzureCliSignInState = { state: "unavailable", observedAt: 1, code: "azure_cli_signed_out", message: "fixed" };
const signedIn: AzureCliSignInState = { state: "signed_in", observedAt: 1, expiresOnTimestamp: Date.parse("2026-12-05T13:00:00Z") };
const foundryRow = {
  connectionPurpose: "ai" as const, healthStatus: "ok" as const, healthMessage: null,
  config: { ai: { provider: "anthropic", method: "api_key", routing: { kind: "azure_foundry", tenantId: "contoso.onmicrosoft.com" } } },
};

describe("the Paperclip host's Azure CLI sign-in for Foundry", () => {
  it("tells the operator what to do for each kind of az failure", () => {
    expect(foundryHostSignInMessage("azure_cli_signed_out")).toMatch(/signed out or its sign-in expired\. Run az login there/);
    expect(foundryHostSignInMessage("azure_cli_missing")).toMatch(/not installed .* run az login/);
    expect(foundryHostSignInMessage("azure_cli_timeout")).toMatch(/did not answer in time/);
    expect(foundryHostSignInMessage("azure_cli_invalid_response")).toMatch(/Run az login there again/);
  });

  it("shows a Foundry connection as needing attention only while the host's last attempt failed", () => {
    expect(withFoundryHostHealth(foundryRow, host(signedOut))).toMatchObject({
      healthStatus: "error", healthMessage: expect.stringContaining("Run az login there"),
    });
    expect(withFoundryHostHealth(foundryRow, host(signedIn))).toBe(foundryRow);
    expect(withFoundryHostHealth(foundryRow, host(undefined))).toBe(foundryRow);
    const keyed = { ...foundryRow, config: { ai: { provider: "anthropic", method: "api_key" } } };
    expect(withFoundryHostHealth(keyed, host(signedOut))).toBe(keyed);
    const tool = { ...foundryRow, connectionPurpose: "tool" as const };
    expect(withFoundryHostHealth(tool, host(signedOut))).toBe(tool);
  });

  it("checks now and names the signed-in user or application from the token's claims", async () => {
    const user = host(signedIn);
    expect(await checkFoundryHostSignIn({ tenantId: "contoso.onmicrosoft.com" }, user)).toEqual({
      ok: true, account: "operator@contoso.com", tenant: "tenant-1", expiresAt: "2026-12-05T13:00:00.000Z",
    });
    expect(user.getToken).toHaveBeenCalledWith("contoso.onmicrosoft.com", { recheck: true });
    expect(await checkFoundryHostSignIn({}, host(signedIn, jwt({ appid: "app-1", tid: "tenant-2" })))).toMatchObject({ account: "Application app-1", tenant: "tenant-2" });
    expect(await checkFoundryHostSignIn({}, host(signedIn, "not-a-jwt"))).toMatchObject({ ok: true, account: null, tenant: null });
    expect(await checkFoundryHostSignIn({}, host(signedOut))).toEqual({
      ok: false, code: "azure_cli_signed_out", message: foundryHostSignInMessage("azure_cli_signed_out"),
    });
  });

  it("marks the error run preparation raises, and only that error", () => {
    const failure = foundryHostSignInFailure(new AzureCliTokenError("azure_cli_signed_out", "fixed"));
    expect(isFoundryHostSignInFailure(failure)).toBe(true);
    expect(failure).toMatchObject({ status: 422, details: { code: "azure_cli_unavailable", azureCli: "azure_cli_signed_out" } });
    expect(isFoundryHostSignInFailure(new Error(failure.message))).toBe(false);
  });
});
