import { spawn, type ChildProcess } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { InboundShell, InboundWebhook } from "./inbound-config.js";

/** How many characters of the end of stdout and of stderr a run keeps. */
export const OUTPUT_TAIL_CHARS = 4_096;
/** Query parameters the signed URL uses itself, kept out of the script's variables. */
export const URL_PARAMS = new Set(["hook", "sig"]);
/** The longest top-level body field put in a PC_BODY_<KEY> variable, and the most those variables hold in all. */
export const BODY_FIELD_MAX_BYTES = 32 * 1024;
export const BODY_FIELDS_MAX_BYTES = 256 * 1024;
/** How long a script has to exit after SIGTERM at its timeout before SIGKILL. */
const KILL_GRACE_MS = 5_000;

export interface ScriptRequest {
  companyId: string;
  requestId: string;
  query: Record<string, string | string[]>;
  /** The parsed JSON body; null when the request had none. */
  body: unknown;
  rawBody: string;
}

export interface ScriptResult {
  exitCode: number | null;
  signal: string | null;
  timedOut: boolean;
  /** Set when the script couldn't start, e.g. the shell isn't installed. */
  error: string | null;
  stdout: string;
  stderr: string;
  durationMs: number;
}

/** `PC_QUERY_` + `order-id` → `PC_QUERY_ORDER_ID`; null for a key with no letter, digit or _. */
export function envName(prefix: string, key: string): string | null {
  const suffix = key.toUpperCase().replace(/[^A-Z0-9_]/g, "_");
  return /[A-Z0-9]/.test(suffix) ? `${prefix}${suffix}` : null;
}

/** Environment values can't hold NUL. */
const clean = (value: string) => value.replace(/\0/g, "");

/** The variables every run starts from: the worker's PATH and TZ, and the server user's home, name and locale. */
export function baseEnv(): Record<string, string> {
  const user = os.userInfo();
  return {
    PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
    HOME: os.homedir(),
    USER: user.username,
    LOGNAME: user.username,
    LANG: process.env.LANG ?? "C.UTF-8",
    TZ: process.env.TZ ?? "UTC",
  };
}

/** The PC_ variables describing the request. The first query key or body field to claim a name keeps it. */
export function requestEnv(webhook: InboundWebhook, request: ScriptRequest, bodyFile: string): Record<string, string> {
  const env: Record<string, string> = {
    PC_WEBHOOK_ID: webhook.id,
    PC_WEBHOOK_NAME: clean(webhook.name),
    PC_COMPANY_ID: request.companyId,
    PC_REQUEST_ID: request.requestId,
    PC_BODY_FILE: bodyFile,
  };
  const query: Record<string, string | string[]> = {};
  for (const [key, value] of Object.entries(request.query)) {
    if (URL_PARAMS.has(key)) continue;
    query[key] = value;
    const name = envName("PC_QUERY_", key);
    if (name && !(name in env)) env[name] = clean(Array.isArray(value) ? value[0] ?? "" : value);
  }
  env.PC_QUERY_JSON = clean(JSON.stringify(query));
  const body = request.body;
  if (body && typeof body === "object" && !Array.isArray(body)) {
    let total = 0;
    for (const [key, value] of Object.entries(body as Record<string, unknown>)) {
      const name = envName("PC_BODY_", key);
      if (!name || name in env || name === "PC_BODY_FILE") continue;
      const text = clean(typeof value === "string" ? value : JSON.stringify(value) ?? "");
      const bytes = Buffer.byteLength(text);
      if (bytes > BODY_FIELD_MAX_BYTES || total + bytes > BODY_FIELDS_MAX_BYTES) continue;
      total += bytes;
      env[name] = text;
    }
  }
  return env;
}

function command(shell: InboundShell, file: string): [string, string[]] {
  return shell === "bash"
    ? ["bash", ["--noprofile", "--norc", file]]
    : ["pwsh", ["-NoProfile", "-NonInteractive", "-File", file]];
}

const tail = (text: string) => (text.length > OUTPUT_TAIL_CHARS ? text.slice(-OUTPUT_TAIL_CHARS) : text);

/** Process groups of the scripts running now, so a worker shutdown can stop them. */
export const runningGroups = new Set<number>();

function killGroup(child: ChildProcess, signal: NodeJS.Signals): void {
  if (!child.pid) return;
  try {
    process.kill(-child.pid, signal);
  } catch {
    // The group has already exited.
  }
}

/** Stop every running script, e.g. when the worker shuts down. */
export function stopAllScripts(): void {
  for (const pid of runningGroups) {
    try {
      process.kill(-pid, "SIGTERM");
    } catch {
      // Already gone.
    }
  }
}

/**
 * Run a webhook's script in a new private temporary directory, as the worker's OS user, in its own process group.
 * The raw body is on stdin and in PC_BODY_FILE. At the timeout the group gets SIGTERM, then SIGKILL.
 */
export async function runScript(
  webhook: InboundWebhook,
  request: ScriptRequest,
  ownEnv: Record<string, string>,
): Promise<ScriptResult> {
  const started = Date.now();
  const dir = await mkdtemp(path.join(os.tmpdir(), "pc-inbound-"));
  try {
    const scriptFile = path.join(dir, webhook.shell === "bash" ? "script.sh" : "script.ps1");
    const bodyFile = path.join(dir, "body.json");
    await writeFile(scriptFile, webhook.script, { mode: 0o700 });
    await writeFile(bodyFile, request.rawBody, { mode: 0o600 });
    const env = { ...baseEnv(), ...ownEnv, ...requestEnv(webhook, request, bodyFile) };
    const [file, args] = command(webhook.shell, scriptFile);
    return await new Promise<ScriptResult>((resolve) => {
      let stdout = "";
      let stderr = "";
      let timedOut = false;
      let killTimer: NodeJS.Timeout | undefined;
      const child = spawn(file, args, { cwd: dir, env, detached: true, stdio: ["pipe", "pipe", "pipe"] });
      if (child.pid) runningGroups.add(child.pid);
      const timer = setTimeout(() => {
        timedOut = true;
        killGroup(child, "SIGTERM");
        killTimer = setTimeout(() => killGroup(child, "SIGKILL"), KILL_GRACE_MS);
      }, webhook.timeoutSeconds * 1000);
      const finish = (result: Omit<ScriptResult, "stdout" | "stderr" | "durationMs" | "timedOut">) => {
        clearTimeout(timer);
        if (killTimer) clearTimeout(killTimer);
        if (child.pid) runningGroups.delete(child.pid);
        resolve({ ...result, timedOut, stdout: tail(stdout), stderr: tail(stderr), durationMs: Date.now() - started });
      };
      child.stdout?.setEncoding("utf8").on("data", (chunk: string) => { stdout = tail(stdout + chunk); });
      child.stderr?.setEncoding("utf8").on("data", (chunk: string) => { stderr = tail(stderr + chunk); });
      child.stdin?.on("error", () => undefined);
      child.stdin?.end(request.rawBody);
      child.on("error", (error) => finish({ exitCode: null, signal: null, error: error.message }));
      child.on("close", (code, signal) => finish({ exitCode: code, signal, error: null }));
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
