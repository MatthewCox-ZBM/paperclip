// The Paperclip host's Azure CLI sign-in, as Azure AI Foundry connections depend on it. It belongs to the host, not to
// any connection: when it is missing or expired, every Foundry connection needs `az login` on the host, and all of
// them recover on their own as soon as a token can be issued again. So nothing here is stored; the views below read
// the token source's last attempt.
import type { AiProviderRouting, ToolConnection } from "@paperclipai/shared";
import { unprocessable } from "../errors.js";
import {
  AzureCliTokenError,
  getDefaultAzureCliTokenSource,
  type AzureCliTokenErrorCode,
  type AzureCliTokenSource,
} from "./azure-cli-token.js";

/** The error code and paused-task reason for a Foundry request the host's Azure CLI could not authenticate. */
export const FOUNDRY_HOST_SIGN_IN_REASON = "azure_cli_unavailable";

type FoundryRouting = Pick<AiProviderRouting, "tenantId">;

/** What an operator should do, by what `az` reported. Fixed text: never anything `az` printed. */
export function foundryHostSignInMessage(code: AzureCliTokenErrorCode): string {
  switch (code) {
    case "azure_cli_missing":
      return "The Azure CLI (az) is not installed on the Paperclip host. Install it and run az login there.";
    case "azure_cli_timeout":
      return "The Azure CLI on the Paperclip host did not answer in time. Check it there, for example with az account show.";
    case "azure_cli_invalid_response":
      return "The Azure CLI on the Paperclip host returned no usable token. Run az login there again.";
    case "azure_cli_signed_out":
      return "The Azure CLI on the Paperclip host is signed out or its sign-in expired. Run az login there; Azure AI Foundry connections resume on their own.";
  }
}

/** Why a Foundry connection cannot be used right now, from the last attempt only; undefined when it can or nothing has tried. */
export function foundryHostUnavailableReason(routing: FoundryRouting, tokens: AzureCliTokenSource = getDefaultAzureCliTokenSource()): string | undefined {
  const state = tokens.signInState?.(routing.tenantId);
  return state?.state === "unavailable" ? foundryHostSignInMessage(state.code) : undefined;
}

function foundryRouting(config: Record<string, unknown> | undefined): FoundryRouting | undefined {
  const ai = config?.ai;
  const routing = ai && typeof ai === "object" ? (ai as { routing?: unknown }).routing : undefined;
  if (!routing || typeof routing !== "object" || (routing as { kind?: unknown }).kind !== "azure_foundry") return undefined;
  const tenantId = (routing as { tenantId?: unknown }).tenantId;
  return { tenantId: typeof tenantId === "string" ? tenantId : undefined };
}

/**
 * A tool-connection row as the Apps pages should see it: an Azure AI Foundry AI connection whose host sign-in failed
 * reads as needing attention, with the fix, without changing the stored row.
 */
export function withFoundryHostHealth<T extends Pick<ToolConnection, "connectionPurpose" | "config" | "healthStatus" | "healthMessage">>(
  connection: T,
  tokens: AzureCliTokenSource = getDefaultAzureCliTokenSource(),
): T {
  if (connection.connectionPurpose !== "ai") return connection;
  const routing = foundryRouting(connection.config);
  const reason = routing ? foundryHostUnavailableReason(routing, tokens) : undefined;
  return reason ? { ...connection, healthStatus: "error", healthMessage: reason } : connection;
}

/** The signed-in identity named in an Entra access token's claims; display only, never trusted for access. */
function tokenIdentity(token: string): { account: string | null; tenant: string | null } {
  try {
    const claims = JSON.parse(Buffer.from(token.split(".")[1] ?? "", "base64url").toString("utf8")) as Record<string, unknown>;
    const text = (value: unknown) => (typeof value === "string" && value.trim() ? value.trim().slice(0, 256) : null);
    const user = text(claims.upn) ?? text(claims.preferred_username) ?? text(claims.unique_name) ?? text(claims.email);
    const app = text(claims.appid) ?? text(claims.azp);
    return { account: user ?? (app ? `Application ${app}` : null), tenant: text(claims.tid) };
  } catch {
    return { account: null, tenant: null };
  }
}

export type FoundryHostSignIn =
  | { ok: true; account: string | null; tenant: string | null; expiresAt: string | null }
  | { ok: false; code: AzureCliTokenErrorCode; message: string };

/**
 * Checks the host's sign-in now, ignoring a remembered failure, so `az login` on the host shows up at once. A cached
 * token that is still valid counts as signed in: Foundry accepts it until it expires.
 */
export async function checkFoundryHostSignIn(routing: FoundryRouting, tokens: AzureCliTokenSource = getDefaultAzureCliTokenSource()): Promise<FoundryHostSignIn> {
  try {
    const token = await tokens.getToken(routing.tenantId, { recheck: true });
    const state = tokens.signInState?.(routing.tenantId);
    return {
      ok: true,
      ...tokenIdentity(token),
      expiresAt: state?.state === "signed_in" ? new Date(state.expiresOnTimestamp).toISOString() : null,
    };
  } catch (error) {
    if (!(error instanceof AzureCliTokenError)) throw error;
    return { ok: false, code: error.code, message: foundryHostSignInMessage(error.code) };
  }
}

const hostSignInFailures = new WeakSet<Error>();

/** The error run preparation raises when the host cannot authenticate Foundry, recognized by isFoundryHostSignInFailure. */
export function foundryHostSignInFailure(error: AzureCliTokenError): Error {
  const failure = unprocessable(foundryHostSignInMessage(error.code), { code: FOUNDRY_HOST_SIGN_IN_REASON, azureCli: error.code });
  hostSignInFailures.add(failure);
  return failure;
}

export function isFoundryHostSignInFailure(error: unknown): error is Error {
  return error instanceof Error && hostSignInFailures.has(error);
}
