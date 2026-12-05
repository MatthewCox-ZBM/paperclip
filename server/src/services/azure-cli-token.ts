// Entra ID tokens for Azure AI Foundry from the Azure CLI sign-in of the account that runs this Paperclip server.
// Only Paperclip's Foundry proxy calls this; no agent receives the sign-in, its config directory, or `az`.
// Tokens are cached per tenant and replaced before they expire, so most requests never start `az`.
import { execFile } from "node:child_process";

/** The Entra scope Foundry's model endpoints accept, including Claude at `/anthropic/v1/messages`. */
export const FOUNDRY_TOKEN_SCOPE = "https://cognitiveservices.azure.com/.default";

/** Replace a cached token this long before it expires, so none expires in flight. */
const REFRESH_MARGIN_MS = 5 * 60_000;
const CLI_TIMEOUT_MS = 20_000;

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

export interface AzureCliTokenSource {
  /** A Foundry token for `tenantId` (the CLI's current tenant when absent), from the cache while it has over five minutes left. */
  getToken(tenantId?: string): Promise<string>;
  /** Drops `token` after Foundry refused it, so the next request gets a new one. */
  forget(token: string, tenantId?: string): void;
}

export interface AzureCliTokenSourceOptions {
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
        reject(new AzureCliTokenError("azure_cli_signed_out", "The Azure CLI on the Paperclip host could not issue a Foundry token. Sign in there with az login."));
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
}

export function createAzureCliTokenSource(options: AzureCliTokenSourceOptions = {}): AzureCliTokenSource {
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
    async getToken(tenantId) {
      const cached = cacheFor(tenantId);
      if (cached.token && cached.token.expiresOnTimestamp - now() > REFRESH_MARGIN_MS) return cached.token.token;
      // Concurrent requests share one `az` run.
      cached.pending ??= (async () => {
        try {
          const args = ["account", "get-access-token", "--output", "json", "--scope", FOUNDRY_TOKEN_SCOPE, ...(tenantId ? ["--tenant", tenantId] : [])];
          const token = parseToken(await runAz(command, args, timeoutMs));
          cached.token = token;
          return token;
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
  };
}

let defaultSource: AzureCliTokenSource | undefined;

/** The process's token source, shared by every Foundry request so one cached token serves them all. */
export function getDefaultAzureCliTokenSource(): AzureCliTokenSource {
  defaultSource ??= createAzureCliTokenSource();
  return defaultSource;
}
