import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { spawnSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import * as executionTarget from "@paperclipai/adapter-utils/execution-target";
import { assertManagedAiProjectAuth } from "../services/ai-connection-runtime.js";

let root: string;
let cwd: string;
const commentKeys = ["model_provider =", "env_key =", "experimental_bearer_token", "cli_auth_credentials_store", "OPENAI_API_KEY"];

beforeEach(async () => {
  const temporaryBase = process.platform === "darwin" ? "/private/tmp" : os.tmpdir();
  root = await realpath(await mkdtemp(path.join(temporaryBase, "paperclip-project-auth-")));
  await mkdir(path.join(root, ".git"));
  cwd = path.join(root, "project", "nested");
  await mkdir(cwd, { recursive: true });
});
afterEach(async () => { vi.restoreAllMocks(); await rm(root, { recursive: true, force: true }); });

async function configFile(relative: string, content: string, directory = root) {
  const file = path.join(directory, relative);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, content, { mode: 0o600 });
  return file;
}
function remoteCheck(provider: "openai" | "anthropic" = "openai") {
  const target = { kind: "remote", transport: "sandbox", remoteCwd: cwd } as Parameters<typeof assertManagedAiProjectAuth>[2];
  const execute = vi.spyOn(executionTarget, "runAdapterExecutionTargetProcess").mockImplementation(async (_id, _target, command, args, options) => {
    expect(command).toBe("sh");
    expect(options.timeoutSec).toBe(15);
    const startedAt = new Date().toISOString();
    const result = spawnSync("/bin/sh", args, { cwd, encoding: "utf8", timeout: 5000, env: { PATH: "/usr/bin:/bin" } });
    if (result.error) throw result.error;
    return { exitCode: result.status, stdout: result.stdout, stderr: result.stderr, signal: result.signal, timedOut: false, pid: result.pid, startedAt };
  });
  return { check: () => assertManagedAiProjectAuth({}, provider, target), execute };
}

describe("managed AI project authentication", () => {
  it.each(["\n", "\r\n"])("ignores only TOML comment lines locally with %j line endings", async ending => {
    await configFile(".codex/config.toml", commentKeys.map(key => ` \t# ${key} fixture`).concat('model = "fixture"').join(ending));
    await expect(assertManagedAiProjectAuth({ cwd }, "openai")).resolves.toBeUndefined();
  });

  it.each([
    'model_provider = "fixture"', 'env_key = "OPENAI_API_KEY"', 'experimental_bearer_token = "fixture"',
    'cli_auth_credentials_store = "fixture"', 'OPENAI_API_KEY = "fixture"',
  ])("rejects active local TOML override %s after comment lines", async override => {
    await configFile(".codex/config.toml", `# model_provider = "comment"\n${override} # trailing comment\n`);
    await expect(assertManagedAiProjectAuth({ cwd }, "openai")).rejects.toMatchObject({ status: 422, details: { code: "ai_connection_incompatible" } });
  });

  it("continues to reject active ancestor overrides above a harmless project config", async () => {
    await configFile(".codex/config.toml", '# model_provider = "comment"\n', cwd);
    await configFile(".codex/config.toml", 'model_provider = "fixture"\n');
    await expect(assertManagedAiProjectAuth({ cwd }, "openai")).rejects.toThrow("conflict");
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)("preserves local file read failures instead of treating them as harmless comments", async () => {
    const file = await configFile(".codex/config.toml", '# model_provider = "comment"\n');
    await chmod(file, 0);
    try { await expect(assertManagedAiProjectAuth({ cwd }, "openai")).rejects.toMatchObject({ code: "EACCES" }); }
    finally { await chmod(file, 0o600); }
  });

  it("preserves Claude JSON override checks", async () => {
    await configFile(".claude/settings.json", '{"apiKeyHelper":"fixture"}');
    await expect(assertManagedAiProjectAuth({ cwd }, "anthropic")).rejects.toThrow("conflict");
  });

  it.each(["--config=fixture", "-c", "--settings", "--setting-sources=fixture", "--api-key=fixture", "--auth-token=fixture"])("preserves argument override rejection for %s", async arg => {
    const execute = vi.spyOn(executionTarget, "runAdapterExecutionTargetProcess");
    await expect(assertManagedAiProjectAuth({ cwd, extraArgs: [arg] }, "openai")).rejects.toThrow("overrides");
    expect(execute).not.toHaveBeenCalled();
  });

  it.skipIf(process.platform === "win32").each(["\n", "\r\n"])("runs the remote shell check against ancestor TOML comments with %j line endings", async ending => {
    await configFile(".codex/config.toml", commentKeys.map(key => ` \t# ${key} fixture`).join(ending));
    const { check, execute } = remoteCheck();
    await expect(check()).resolves.toBeUndefined();
    expect(execute).toHaveBeenCalledOnce();
    const result = await execute.mock.results[0].value;
    expect(result.exitCode).toBe(0); expect(result.stdout).toBe(""); expect(result.stderr).toBe("");
  });

  it.skipIf(process.platform === "win32").each(['model_provider = "fixture"', 'env_key = "fixture"', 'experimental_bearer_token = "fixture"'])("rejects active remote TOML override %s after comments", async override => {
    await configFile(".codex/config.toml", `# model_provider = "comment"\n${override}\n`);
    const { check, execute } = remoteCheck();
    await expect(check()).rejects.toThrow("project authentication settings");
    const result = await execute.mock.results[0].value;
    expect(result.exitCode).toBe(42); expect(result.stdout).toBe(""); expect(result.stderr).toBe("");
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)("keeps remote TOML read errors fail closed without exposing content", async () => {
    const file = await configFile(".codex/config.toml", '# model_provider = "comment"\n');
    await chmod(file, 0);
    try {
      const { check, execute } = remoteCheck();
      await expect(check()).rejects.toThrow("project authentication settings");
      const result = await execute.mock.results[0].value;
      expect(result.exitCode).toBe(43); expect(result.stdout).toBe(""); expect(result.stderr).not.toContain("model_provider");
    } finally { await chmod(file, 0o600); }
  });

  it.skipIf(process.platform === "win32")("keeps remote Claude JSON override checks unchanged", async () => {
    await configFile(".claude/settings.local.json", '{"ANTHROPIC_AUTH_TOKEN":"fixture"}');
    const { check, execute } = remoteCheck("anthropic");
    await expect(check()).rejects.toThrow("project authentication settings");
    expect((await execute.mock.results[0].value).exitCode).toBe(42);
  });
});

describe("a managed Claude run that keeps the agent's own home", () => {
  it("keeps it only for claude_local on a connection that stores no credential", async () => {
    const { managedRunKeepsAgentHome } = await import("../services/ai-connection-runtime.js");
    const foundry = { kind: "azure_foundry", protocol: "messages", auth: "azure_cli", baseUrl: "https://my-res.services.ai.azure.com", models: [{ id: "claude-haiku-5-5" }] };
    expect(managedRunKeepsAgentHome("claude_local", {}, foundry)).toBe(true);
    expect(managedRunKeepsAgentHome("claude_local", {}, { ...foundry, kind: "openai_compatible", auth: "none" })).toBe(true);
    // A stored credential keeps the private home that holds it; other harnesses keep theirs, whose config lives there.
    expect(managedRunKeepsAgentHome("claude_local", {}, { ...foundry, kind: "anthropic_compatible", auth: "api_key" })).toBe(false);
    expect(managedRunKeepsAgentHome("claude_local", {}, undefined)).toBe(false);
    expect(managedRunKeepsAgentHome("codex_local", {}, foundry)).toBe(false);
  });

  it("accepts settings that name no credential or route, such as hooks, and refuses any that do, in the project or the user's config", async () => {
    const { assertClaudeSettingsKeepManagedRoute } = await import("../services/ai-connection-runtime.js");
    const home = path.join(root, "home");
    const env = { HOME: home };
    await configFile(".claude/settings.json", JSON.stringify({ hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "/opt/guard.py" }] }] } }), cwd);
    await configFile(".claude/settings.json", JSON.stringify({ env: { CLAUDE_CODE_PLUGIN_DIRS: "/opt/plugins" } }), home);
    await expect(assertClaudeSettingsKeepManagedRoute(cwd, env)).resolves.toBeUndefined();

    for (const [key, directory] of [["CLAUDE_CODE_USE_FOUNDRY", cwd], ["ANTHROPIC_BASE_URL", path.join(root, "project")], ["apiKeyHelper", home]] as const) {
      const file = await configFile(`.claude/${directory === home ? "settings.json" : "settings.local.json"}`, JSON.stringify({ env: { [key]: "1" } }), directory);
      await expect(assertClaudeSettingsKeepManagedRoute(cwd, env)).rejects.toMatchObject({
        status: 422, details: { code: "ai_connection_incompatible" }, message: expect.stringContaining(file),
      });
      await rm(file);
      if (directory === home) await configFile(".claude/settings.json", "{}", home);
    }
    // An agent's own CLAUDE_CONFIG_DIR is the user config that is checked.
    const own = path.join(root, "own-claude");
    await configFile("settings.json", JSON.stringify({ env: { ANTHROPIC_FOUNDRY_BASE_URL: "https://x" } }), own);
    await expect(assertClaudeSettingsKeepManagedRoute(cwd, { ...env, CLAUDE_CONFIG_DIR: own })).rejects.toMatchObject({ status: 422 });
  });
});
