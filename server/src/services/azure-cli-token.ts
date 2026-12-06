// Entra ID tokens from the Azure CLI sign-in of the account that runs this Paperclip server: for Azure AI Foundry's
// model endpoints, and for Azure Resource Manager when the server reads a Foundry resource's charges. Only this server
// uses them (the Foundry proxy, its own fast responses, decisions, and prompt injection checks, and cost imports); no
// agent receives the sign-in, its config directory, or `az`. Each source issues tokens for one scope, cached per tenant
// and replaced before they expire, so most requests never start `az`. A cached token keeps working after the sign-in itself expires, until the
// token does; the first refresh after that fails, and the failure is what reveals an expired sign-in.
import { execFile } from "node:child_process";

/** The Entra scope Foundry's model endpoints accept, including Claude at `/anthropic/v1/messages`. */
export const FOUNDRY_TOKEN_SCOPE = "https://cognitiveservices.azure.com/.default";
/** The Entra scope Azure Resource Manager accepts, for Resource Graph and Cost Management. */
export const AZURE_MANAGEMENT_TOKEN_SCOPE = "https://management.azure.com/.default";

/** Replace a cached token this long before it expires, so none expires in flight. */
const REFRESH_MARGIN_MS = 5 * 60_000;
const CLI_TIMEOUT_MS = 20_000;
/** A failure is answered from memory this long, so a signed-out host does not start `az` for every request. */
const FAILURE_MEMORY_MS = 30_000;

export type AzureCliTokenErrorCode = "azure_cli_missing" | "azure_cli_signed_out" | "azure_cli_timeout" | "azure_cli_invalid_response";

/** A token could not be issued. The message is fixed text: never a token or anything `az` printed. */
export class AzureCliTokenError extends Error {
  constructor(readonly code: AzureCliTokenErrorCode, message: string) {
    super(message);
  }
}

export interface AzureCliToken {
  token: string;
  expiresOnTimestamp: number;
}

/** What the last attempt for a tenant showed, without starting `az`. */
export type AzureCliSignInState =
  | { state: "signed_in"; observedAt: number; expiresOnTimestamp: number }
  | { state: "unavailable"; observedAt: number; code: AzureCliTokenErrorCode; message: string };

export interface AzureCliTokenSource {
  /**
   * A token for the source's scope and `tenantId` (the CLI's current tenant when absent), from the cache while it has
   * over five minutes left. A failure in the last 30 seconds is repeated without starting `az`, unless `recheck` is set.
   */
  getToken(tenantId?: string, options?: { recheck?: boolean }): Promise<string>;
  /** Drops `token` after the service refused it, so the next request gets a new one. */
  forget(token: string, tenantId?: string): void;
  /** The last attempt's outcome for `tenantId`; undefined before any attempt. Never starts `az`. */
  signInState?(tenantId?: string): AzureCliSignInState | undefined;
}

export interface AzureCliTokenSourceOptions {
  /** The Entra scope every token is issued for; Foundry's when absent. */
  scope?: string;
  /** The executable; tests substitute a fake. */
  command?: string;
  timeoutMs?: number;
  now?: () => number;
}

function runAz(command: string, args: string[], timeoutMs: number): Promise<string> {
  const windows = process.platform === "win32";
  return new Promise((resolve, reject) => {
    execFile(command, args, {
      timeout: timeoutMs,
      maxBuffer: 1024 * 1024,
      windowsHide: true,
      // az is az.cmd on Windows, which only a shell starts. The arguments are fixed or validated
      // (tenant IDs match /^[0-9A-Za-z.-]+$/), and the system directory keeps cmd.exe from running
      // an az.cmd planted in the working directory.
      ...(windows ? { shell: true, cwd: process.env.SystemRoot || "C:\\Windows" } : {}),
    }, (error, stdout) => {
      if (!error) {
        resolve(stdout);
        return;
      }
      const failure = error as NodeJS.ErrnoException & { killed?: boolean };
      if (failure.code === "ENOENT") {
        reject(new AzureCliTokenError("azure_cli_missing", "The Azure CLI (az) is not installed on the Paperclip host."));
      } else if (failure.killed) {
        reject(new AzureCliTokenError("azure_cli_timeout", "The Azure CLI on the Paperclip host did not issue a token in time."));
      } else {
        reject(new AzureCliTokenError("azure_cli_signed_out", "The Azure CLI on the Paperclip host could not issue a token. Sign in there with az login."));
      }
    });
  });
}

/** The token in `az account get-access-token --output json`'s reply. */
function parseToken(stdout: string): AzureCliToken {
  let reply: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(stdout);
    if (parsed && typeof parsed === "object") reply = parsed as Record<string, unknown>;
  } catch {
    // An unreadable reply is reported below.
  }
  const token = reply.accessToken;
  // expires_on is epoch seconds. Older CLIs print only expiresOn, a local time with no zone.
  const epoch = typeof reply.expires_on === "number" ? reply.expires_on
    : typeof reply.expires_on === "string" && reply.expires_on.trim() ? Number(reply.expires_on) : Number.NaN;
  const expiresOnTimestamp = Number.isFinite(epoch) ? epoch * 1000
    : typeof reply.expiresOn === "string" ? new Date(reply.expiresOn).getTime() : Number.NaN;
  if (typeof token !== "string" || !token || !Number.isFinite(expiresOnTimestamp)) {
    throw new AzureCliTokenError("azure_cli_invalid_response", "The Azure CLI on the Paperclip host returned no usable token.");
  }
  return { token, expiresOnTimestamp };
}

interface CachedToken {
  token?: AzureCliToken;
  pending?: Promise<AzureCliToken>;
  failure?: { error: AzureCliTokenError; at: number };
  state?: AzureCliSignInState;
}

export function createAzureCliTokenSource(options: AzureCliTokenSourceOptions = {}): AzureCliTokenSource {
  const scope = options.scope ?? FOUNDRY_TOKEN_SCOPE;
  const command = options.command ?? "az";
  const timeoutMs = options.timeoutMs ?? CLI_TIMEOUT_MS;
  const now = options.now ?? Date.now;
  const caches = new Map<string, CachedToken>();
  const cacheFor = (tenantId: string | undefined) => {
    const key = tenantId ?? "";
    let cached = caches.get(key);
    if (!cached) {
      cached = {};
      caches.set(key, cached);
    }
    return cached;
  };
  return {
    async getToken(tenantId, options = {}) {
      const cached = cacheFor(tenantId);
      if (cached.token && cached.token.expiresOnTimestamp - now() > REFRESH_MARGIN_MS) return cached.token.token;
      if (cached.failure && !options.recheck && now() - cached.failure.at < FAILURE_MEMORY_MS) throw cached.failure.error;
      // Concurrent requests share one `az` run.
      cached.pending ??= (async () => {
        try {
          const args = ["account", "get-access-token", "--output", "json", "--scope", scope, ...(tenantId ? ["--tenant", tenantId] : [])];
          const token = parseToken(await runAz(command, args, timeoutMs));
          cached.token = token;
          cached.failure = undefined;
          cached.state = { state: "signed_in", observedAt: now(), expiresOnTimestamp: token.expiresOnTimestamp };
          return token;
        } catch (error) {
          if (error instanceof AzureCliTokenError) {
            cached.token = undefined;
            cached.failure = { error, at: now() };
            cached.state = { state: "unavailable", observedAt: now(), code: error.code, message: error.message };
          }
          throw error;
        } finally {
          cached.pending = undefined;
        }
      })();
      return (await cached.pending).token;
    },
    forget(token, tenantId) {
      const cached = caches.get(tenantId ?? "");
      if (cached?.token?.token === token) cached.token = undefined;
    },
    signInState(tenantId) {
      return caches.get(tenantId ?? "")?.state;
    },
  };
}

let defaultSource: AzureCliTokenSource | undefined;
let managementSource: AzureCliTokenSource | undefined;

/** The process's Foundry token source, shared by every Foundry request so one cached token serves them all. */
export function getDefaultAzureCliTokenSource(): AzureCliTokenSource {
  defaultSource ??= createAzureCliTokenSource();
  return defaultSource;
}

/** Test hook: replace the process's token source (or restore a fresh one), so tests never run the host's `az`. */
export function setDefaultAzureCliTokenSourceForTests(source?: AzureCliTokenSource): void {
  defaultSource = source;
}

/**
 * The process's Azure Resource Manager token source, for reading a Foundry resource's charges. It is separate from the
 * Foundry source so that a sign-in lacking billing access never changes how Foundry connections report their health.
 */
export function getAzureManagementTokenSource(): AzureCliTokenSource {
  managementSource ??= createAzureCliTokenSource({ scope: AZURE_MANAGEMENT_TOKEN_SCOPE });
  return managementSource;
}
