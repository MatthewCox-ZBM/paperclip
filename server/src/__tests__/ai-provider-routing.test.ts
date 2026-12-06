import { describe, it, expect } from "vitest";
import {
  aiConnectionCatalogSlug,
  aiProviderRoutingSchema,
  aiProviderSetupPreset,
  aiRoutingBaseUrl,
  aiRoutingBiller,
  aiRoutingHarness,
  aiRoutingModel,
  aiRoutingStoresCredential,
  createAiConnectionSchema,
  decisionModelForConnection,
  decisionProviderForConnection,
  isAiConnectionCompatible,
  promptInjectionProviderForConnection,
} from "@paperclipai/shared";
import { managedProviderRouting } from "../services/ai-provider-routing.js";

describe("provider routing", () => {
  it("routes managed OpenRouter accounts to direct and native Pi without OpenCode configuration", () => {
    const routing = aiProviderRoutingSchema.parse({ kind: "openrouter", protocol: "chat" });
    expect(aiRoutingHarness("paperclip_runner", "acpx", "pi")).toBe("pi_local");
    for (const adapterType of ["pi_local", "paperclip_runner"]) {
      expect(isAiConnectionCompatible({ provider: "openrouter", method: "api_key", routing }, adapterType, "openrouter/anthropic/model", "acpx", "pi")).toBe(true);
    }
    expect(aiRoutingModel(routing, "pi_local", "anthropic/model")).toBe("openrouter/anthropic/model");
    expect(aiRoutingModel(routing, "pi_local", "openrouter/anthropic/model")).toBe("openrouter/anthropic/model");
    const projected = managedProviderRouting(routing, "pi_local", "selected-pi-key", "anthropic/model");
    expect(projected).toMatchObject({ config: { model: "openrouter/anthropic/model" }, env: { OPENROUTER_API_KEY: "selected-pi-key" } });
    expect(projected.env).not.toHaveProperty("OPENCODE_CONFIG_CONTENT");
    expect(isAiConnectionCompatible({ provider: "openai", method: "api_key", routing: aiProviderRoutingSchema.parse({ kind: "gateway", protocol: "chat", baseUrl: "https://gateway.example/v1" }) }, "pi_local", "custom/model")).toBe(false);
  });
  it.each(["openai", "anthropic", "google", "openrouter"] as const)("accepts Pi %s API keys only for matching models", provider => {
    expect(isAiConnectionCompatible({ provider, method: "api_key" }, "paperclip_runner", `${provider}/model`, "acpx", "pi")).toBe(true);
    expect(isAiConnectionCompatible({ provider, method: "subscription" }, "pi_local", `${provider}/model`)).toBe(false);
    expect(isAiConnectionCompatible({ provider, method: "subscription", mode: "responsible_user" }, "pi_local", `${provider}/model`)).toBe(true);
    expect(isAiConnectionCompatible({ provider, method: "api_key" }, "pi_local", "different/model")).toBe(false);
  });
  it.each(["openai", "anthropic", "google", "xai", "openrouter"] as const)("accepts OpenCode %s API keys only for matching models and rejects subscriptions", provider => {
    expect(isAiConnectionCompatible({ provider, method: "api_key" }, "opencode_local", `${provider}/model`)).toBe(true);
    expect(isAiConnectionCompatible({ provider, method: "api_key" }, "paperclip_runner", `${provider}/model`, "opencode")).toBe(true);
    expect(isAiConnectionCompatible({ provider, method: "subscription" }, "opencode_local", `${provider}/model`)).toBe(false);
    expect(isAiConnectionCompatible({ provider, method: "subscription", mode: "responsible_user" }, "opencode_local", `${provider}/model`)).toBe(true);
    expect(isAiConnectionCompatible({ provider, method: "api_key" }, "opencode_local", "different/model")).toBe(false);
  });
  it.each([
    "https://user:secret@gateway.example/v1",
    "https://gateway.example/v1?key=secret",
    "http://169.254.169.254/",
    "file:///tmp/secret",
    "https://gateway.example/#secret",
  ])("rejects unsafe or credential-bearing endpoint %s", (baseUrl) => {
    expect(
      aiProviderRoutingSchema.safeParse({
        kind: "gateway",
        protocol: "responses",
        baseUrl,
      }).success,
    ).toBe(false);
  });
  it("requires exactly the selected credential and disallows routed subscriptions", () => {
    const input = {
      provider: "openai",
      method: "api_key",
      name: "Local",
      ownership: "personal",
      routing: {
        kind: "local",
        protocol: "responses",
        auth: "none",
        baseUrl: "http://localhost:11434/v1",
      },
    };
    expect(createAiConnectionSchema.safeParse(input).success).toBe(true);
    expect(
      createAiConnectionSchema.safeParse({ ...input, apiKey: "unwanted" })
        .success,
    ).toBe(false);
    expect(
      createAiConnectionSchema.safeParse({
        ...input,
        method: "subscription",
        loginSessionId: "session",
      }).success,
    ).toBe(false);
  });
  it("rejects unsupported protocols and excluded remote adapters", () => {
    const routing = aiProviderRoutingSchema.parse({
      kind: "gateway",
      protocol: "chat",
      baseUrl: "https://gateway.example/v1",
    });
    for (const adapter of [
      "codex_local",
      "claude_local",
      "http",
      "process",
      "openclaw_gateway",
      "hermes_gateway",
      "acpx_local",
    ])
      expect(
        isAiConnectionCompatible(
          { provider: "openai", method: "api_key", routing },
          adapter,
        ),
      ).toBe(false);
    expect(
      isAiConnectionCompatible(
        { provider: "openai", method: "api_key", routing },
        "opencode_local",
      ),
    ).toBe(true);
    expect(
      isAiConnectionCompatible(
        { provider: "openai", method: "api_key", routing },
        "paperclip_runner",
        "model",
        "aws_agentcore",
      ),
    ).toBe(false);
  });
  it.each(["gateway", "openrouter"] as const)("uses a terminal-filtered secret variable for Hermes %s authentication", kind => {
    const route = aiProviderRoutingSchema.parse({ kind, protocol: "chat", auth: "bearer", ...(kind === "gateway" ? { baseUrl: "https://gateway.example/v1" } : {}) });
    const projected = managedProviderRouting(route, "hermes_local", "selected-key", "fixture-model");
    expect(projected.env.OPENAI_API_KEY).toBe("selected-key");
    expect(projected.env.PAPERCLIP_AI_PROVIDER_KEY).toBeUndefined();
    expect(projected.hermesConfig).toContain('api_key: "${OPENAI_API_KEY}"');
    expect(projected.hermesConfig).not.toContain("selected-key");
    expect(Object.entries(projected.env).filter(([, value]) => value === "selected-key").map(([name]) => name)).toEqual(kind === "openrouter" ? ["OPENAI_API_KEY", "OPENROUTER_API_KEY"] : ["OPENAI_API_KEY"]);
  });
  it("routes OpenRouter through each harness's protocol without putting secrets in Codex config", () => {
    const routing = aiProviderRoutingSchema.parse({
      kind: "openrouter",
      protocol: "responses",
    });
    const codex = managedProviderRouting(
      routing,
      "codex_local",
      "fixture-secret",
      "openai/gpt-5.4",
    );
    expect(codex.codexConfig).toContain('wire_api = "responses"');
    expect(codex.codexConfig).not.toContain("fixture-secret");
    const claude = managedProviderRouting(
      routing,
      "claude_local",
      "fixture-secret",
      "anthropic/claude-sonnet-4.6",
    );
    expect(claude.env.ANTHROPIC_BASE_URL).toBe("https://openrouter.ai/api");
    expect(claude.env.ANTHROPIC_AUTH_TOKEN).toBe("fixture-secret");
    expect(claude.env.ANTHROPIC_DEFAULT_HAIKU_MODEL).toBe(
      "anthropic/claude-sonnet-4.6",
    );
    const opencode = managedProviderRouting(
      routing,
      "opencode_local",
      "fixture-secret",
      "anthropic/claude-sonnet-4.6",
    );
    expect(opencode.config.model).toBe(
      "openrouter/anthropic/claude-sonnet-4.6",
    );
  });
  it("projects only a Bedrock API key and rejects general AWS access keys", () => {
    const routing = aiProviderRoutingSchema.parse({
      kind: "bedrock",
      protocol: "bedrock",
      auth: "bearer",
      region: "us-east-1",
    });
    const projected = managedProviderRouting(
      routing,
      "claude_local",
      "fixture-bedrock-key",
      "bedrock-model",
    );
    expect(projected.env).toMatchObject({
      CLAUDE_CODE_USE_BEDROCK: "1",
      AWS_REGION: "us-east-1",
      AWS_BEARER_TOKEN_BEDROCK: "fixture-bedrock-key",
      AWS_EC2_METADATA_DISABLED: "true",
    });
    expect(aiProviderRoutingSchema.safeParse({ ...routing, auth: "aws_credentials" }).success).toBe(false);
    for (const key of ["AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "AWS_SESSION_TOKEN"]) expect(projected.env).not.toHaveProperty(key);
  });
});

describe("Azure AI Foundry routing through the host's Azure CLI sign-in", () => {
  const foundry = {
    kind: "azure_foundry",
    protocol: "messages",
    auth: "azure_cli",
    baseUrl: "https://my-res.services.ai.azure.com",
    models: [{ id: "claude-haiku-5-5" }],
  } as const;

  it("accepts a resource endpoint with deployments and an optional tenant, and stores no credential", () => {
    const route = aiProviderRoutingSchema.parse({ ...foundry, tenantId: "contoso.onmicrosoft.com" });
    expect(route.tenantId).toBe("contoso.onmicrosoft.com");
    expect(aiRoutingStoresCredential(route)).toBe(false);
    expect(aiRoutingStoresCredential(aiProviderRoutingSchema.parse({ kind: "gateway", protocol: "messages", baseUrl: "https://gw.example" }))).toBe(true);
    expect(aiRoutingStoresCredential(undefined)).toBe(true);
    expect(aiRoutingBaseUrl(route, "claude_local")).toBe("https://my-res.services.ai.azure.com/anthropic");
    expect(aiRoutingBaseUrl(aiProviderRoutingSchema.parse({ ...foundry, baseUrl: "https://my-res.services.ai.azure.com/" }), "claude_local"))
      .toBe("https://my-res.services.ai.azure.com/anthropic");
  });

  it.each([
    ["a project URL", { baseUrl: "https://my-res.services.ai.azure.com/api/projects/p1" }],
    ["plain http", { baseUrl: "http://my-res.services.ai.azure.com" }],
    ["credentials in the URL", { baseUrl: "https://user:pw@my-res.services.ai.azure.com" }],
    ["a query", { baseUrl: "https://my-res.services.ai.azure.com/?key=x" }],
    ["no endpoint", { baseUrl: undefined }],
    ["no deployments", { models: [] }],
    ["a stored-key auth", { auth: "bearer" }],
    ["another protocol", { protocol: "responses" }],
    ["an AWS region", { region: "us-east-1" }],
    ["a malformed tenant", { tenantId: "contoso; rm -rf" }],
  ])("rejects %s", (_label, change) => {
    expect(aiProviderRoutingSchema.safeParse({ ...foundry, ...change }).success).toBe(false);
  });

  it("keeps the Azure CLI sign-in and tenant to Foundry routing", () => {
    expect(aiProviderRoutingSchema.safeParse({ kind: "gateway", protocol: "messages", baseUrl: "https://gw.example", auth: "azure_cli" }).success).toBe(false);
    expect(aiProviderRoutingSchema.safeParse({ kind: "gateway", protocol: "messages", baseUrl: "https://gw.example", tenantId: "contoso.onmicrosoft.com" }).success).toBe(false);
  });

  it("creates an Anthropic connection with no key or sign-in session", () => {
    const input = { provider: "anthropic", method: "api_key", name: "Foundry", ownership: "shared", routing: foundry };
    expect(createAiConnectionSchema.safeParse(input).success).toBe(true);
    expect(createAiConnectionSchema.safeParse({ ...input, apiKey: "sk-should-not-be-sent" }).success).toBe(false);
    expect(createAiConnectionSchema.safeParse({ ...input, provider: "openai" }).success).toBe(false);
    expect(createAiConnectionSchema.safeParse({ ...input, method: "subscription" }).success).toBe(false);
  });

  it("serves only Claude, including the runner's ACPX Claude, and has its own catalog entry", () => {
    const route = aiProviderRoutingSchema.parse(foundry);
    expect(isAiConnectionCompatible({ provider: "anthropic", method: "api_key", routing: route }, "claude_local")).toBe(true);
    expect(isAiConnectionCompatible({ provider: "anthropic", method: "api_key", routing: route }, "paperclip_runner", undefined, "acpx", "claude")).toBe(true);
    for (const adapter of ["codex_local", "opencode_local", "pi_local", "hermes_local"]) {
      expect(isAiConnectionCompatible({ provider: "anthropic", method: "api_key", routing: route }, adapter)).toBe(false);
    }
    expect(aiConnectionCatalogSlug("anthropic", route)).toBe("azure-foundry");
    expect(aiProviderSetupPreset("azure-foundry")).toEqual({ provider: "azure_foundry", protocol: "messages", label: "Azure AI Foundry" });
  });

  it("bills Foundry and Bedrock routes to their cloud and leaves every other route to the provider", () => {
    expect(aiRoutingBiller(aiProviderRoutingSchema.parse(foundry))).toBe("azure_foundry");
    expect(aiRoutingBiller({ kind: "bedrock", region: "eu-central-1" })).toBe("aws_bedrock");
    for (const other of [{ kind: "gateway" }, { kind: "local" }, { kind: "openrouter" }, {}, null, undefined, "azure_foundry"]) {
      expect(aiRoutingBiller(other)).toBeUndefined();
    }
  });

  it("projects Claude onto Paperclip's Foundry proxy with only the proxy token, never the resource URL", () => {
    const route = aiProviderRoutingSchema.parse(foundry);
    const projected = managedProviderRouting(route, "claude_local", "pcfoundry_v1.token", "claude-haiku-5-5", { baseUrl: "http://127.0.0.1:3100/api/internal/foundry-inference" });
    expect(projected.env).toMatchObject({
      ANTHROPIC_BASE_URL: "http://127.0.0.1:3100/api/internal/foundry-inference",
      ANTHROPIC_AUTH_TOKEN: "pcfoundry_v1.token",
      ANTHROPIC_MODEL: "claude-haiku-5-5",
      ANTHROPIC_DEFAULT_HAIKU_MODEL: "claude-haiku-5-5",
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    });
    expect(projected.env).not.toHaveProperty("ANTHROPIC_API_KEY");
    expect(JSON.stringify(projected)).not.toContain("services.ai.azure.com");
    expect(() => managedProviderRouting(route, "claude_local", "token", "claude-haiku-5-5")).toThrow(/Foundry proxy/);
    expect(() => managedProviderRouting(route, "codex_local", "token", "claude-haiku-5-5", { baseUrl: "http://127.0.0.1:3100/x" })).toThrow(/Foundry proxy/);
  });

  it("names a decision deployment only on Foundry, apart from the Claude deployments, and uses it for decisions", () => {
    const withDecisions = aiProviderRoutingSchema.parse({ ...foundry, decisionDeployment: "decision-model-1" });
    expect(withDecisions.decisionDeployment).toBe("decision-model-1");
    expect(aiProviderRoutingSchema.safeParse({ ...foundry, decisionDeployment: "claude-haiku-5-5" }).success).toBe(false);
    expect(aiProviderRoutingSchema.safeParse({ kind: "gateway", protocol: "messages", baseUrl: "https://gw.example", decisionDeployment: "decision-model-1" }).success).toBe(false);

    const connection = (routing: unknown) => ({ provider: "anthropic", method: "api_key", routing: routing as { kind: string } });
    expect(decisionProviderForConnection(connection(withDecisions))).toBe("azure_foundry");
    expect(decisionModelForConnection(connection(withDecisions))).toBe("decision-model-1");
    expect(decisionProviderForConnection(connection(aiProviderRoutingSchema.parse(foundry)))).toBeNull();
    expect(decisionModelForConnection({ provider: "openai", method: "api_key" })).toBe("gpt-6-luna");
    expect(decisionModelForConnection({ provider: "openrouter", method: "api_key" })).toBe("typesafe/jev-1.13");
  });

  it("lets any Foundry connection run prompt injection checks, which use a Claude deployment", () => {
    const connection = (routing: unknown) => ({ provider: "anthropic", method: "api_key", routing: routing as { kind: string } });
    expect(promptInjectionProviderForConnection(connection(aiProviderRoutingSchema.parse(foundry)))).toBe("azure_foundry");
    expect(promptInjectionProviderForConnection({ provider: "openrouter", method: "api_key" })).toBe("openrouter");
    expect(promptInjectionProviderForConnection({ provider: "anthropic", method: "api_key" })).toBeNull();
    expect(promptInjectionProviderForConnection({ ...connection(aiProviderRoutingSchema.parse(foundry)), method: "subscription" })).toBeNull();
  });
});
