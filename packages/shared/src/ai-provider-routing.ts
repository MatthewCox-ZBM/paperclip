import { z } from "zod";

/** Value-free routing stored on the connection, never supplied by an agent binding. */
export const aiProviderRoutingSchema = z
  .object({
    kind: z.enum(["openrouter", "bedrock", "gateway", "local", "azure_foundry"]),
    protocol: z.enum(["responses", "messages", "chat", "bedrock"]),
    baseUrl: z.string().trim().max(2048).optional(),
    // azure_cli: the Paperclip host's Azure CLI sign-in. Paperclip's Foundry
    // proxy holds it; the connection stores no credential.
    auth: z
      .enum(["bearer", "api_key", "none", "azure_cli"])
      .default("bearer"),
    region: z
      .string()
      .regex(/^[a-z]{2}(?:-[a-z]+)+-\d$/)
      .optional(),
    /** Entra tenant (ID or domain) the host's Azure CLI issues Foundry tokens from. */
    tenantId: z
      .string()
      .trim()
      .regex(/^[0-9A-Za-z.-]{1,256}$/)
      .optional(),
    /** Azure AI Foundry only: the decision deployment (such as Microsoft-Decision-1) that answers Paperclip decisions. */
    decisionDeployment: z.string().trim().min(1).max(256).optional(),
    models: z
      .array(
        z
          .object({
            id: z.string().trim().min(1).max(256),
            label: z.string().trim().max(160).optional(),
          })
          .strict(),
      )
      .max(200)
      .default([]),
  })
  .strict()
  .superRefine((route, ctx) => {
    const invalid = (message: string) =>
      ctx.addIssue({ code: "custom", message });
    if (route.kind === "azure_foundry") {
      if (route.protocol !== "messages" || route.auth !== "azure_cli")
        invalid("Azure AI Foundry uses Anthropic Messages and the host's Azure CLI sign-in.");
      if (!isFoundryResourceUrl(route.baseUrl))
        invalid(
          "Enter the Foundry resource endpoint, such as https://<resource>.services.ai.azure.com, not a project URL.",
        );
      if (route.models.length === 0)
        invalid("List at least one Foundry deployment.");
      // Agents choose among the models; a decision deployment cannot answer a Claude request.
      if (route.decisionDeployment && route.models.some((model) => model.id === route.decisionDeployment))
        invalid("List the decision deployment apart from the Claude deployments.");
    } else if (route.auth === "azure_cli" || route.tenantId || route.decisionDeployment) {
      invalid("The Azure CLI sign-in, tenant, and decision deployment apply only to Azure AI Foundry.");
    }
    if (route.kind === "bedrock") {
      if (
        route.protocol !== "bedrock" ||
        !route.region ||
        route.auth !== "bearer" ||
        route.baseUrl
      )
        invalid(
          "Bedrock requires a region and a Bedrock API key.",
        );
    } else if (
      route.protocol === "bedrock" ||
      route.region
    )
      invalid("AWS settings require Bedrock.");
    if (
      route.kind === "openrouter" &&
      (route.baseUrl || route.auth !== "bearer")
    )
      invalid("OpenRouter uses its official endpoint and an API key.");
    if (route.auth === "api_key" && route.protocol !== "messages")
      invalid("API-key header authentication requires Anthropic Messages.");
    if (route.kind === "gateway" || route.kind === "local") {
      try {
        const url = new URL(route.baseUrl ?? "");
        const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(
          url.hostname,
        );
        if (
          url.username ||
          url.password ||
          url.search ||
          url.hash ||
          (url.protocol !== "https:" && !(url.protocol === "http:" && loopback))
        )
          throw new Error();
        if (route.kind === "local" && !loopback)
          invalid("A local endpoint must use localhost or a loopback address.");
      } catch {
        invalid(
          "Enter an HTTPS base URL without credentials, query parameters, or a fragment. Local endpoints may use HTTP.",
        );
      }
    }
  });
export type AiProviderRouting = z.infer<typeof aiProviderRoutingSchema>;

/**
 * A Foundry resource endpoint: https, the resource root, no credentials. Model
 * APIs answer only at the root; a project's /api/projects/<name> URL refuses
 * model tokens, so it is not accepted.
 */
function isFoundryResourceUrl(value: string | undefined): boolean {
  try {
    const url = new URL(value ?? "");
    return url.protocol === "https:" && !url.username && !url.password && !url.search && !url.hash && url.pathname === "/";
  } catch {
    return false;
  }
}

/**
 * Whether the connection keeps a credential in the vault. A local endpoint
 * without authentication has none, and an Azure AI Foundry connection uses the
 * Paperclip host's Azure CLI sign-in, which never leaves the Paperclip server.
 */
export function aiRoutingStoresCredential(route: Pick<AiProviderRouting, "auth"> | undefined): boolean {
  return route?.auth !== "none" && route?.auth !== "azure_cli";
}
export function aiRoutingHarness(
  adapter: string,
  provider?: unknown,
  acpxAgent?: unknown,
): string {
  if (adapter !== "paperclip_runner") return adapter;
  if (provider === "acpx" && acpxAgent === "copilot") return "copilot_runtime";
  if (provider === "acpx" && acpxAgent === "antigravity") return "antigravity_runtime";
  const runner =
    provider === "acpx" && ["claude", "grok", "pi"].includes(String(acpxAgent))
      ? acpxAgent
      : provider;
  return (
    (
      {
        claude: "claude_local",
        codex: "codex_local",
        opencode: "opencode_local",
        grok: "grok_local",
        pi: "pi_local",
      } as Record<string, string>
    )[String(runner)] ?? "unsupported"
  );
}
export function isAiRoutingCompatible(
  route: AiProviderRouting,
  harness: string,
): boolean {
  if (route.kind === "bedrock" || route.kind === "azure_foundry") return harness === "claude_local";
  if (route.kind === "openrouter")
    return [
      "claude_local",
      "codex_local",
      "opencode_local",
      "pi_local",
      "hermes_local",
    ].includes(harness);
  if (route.protocol === "responses") return harness === "codex_local";
  if (route.protocol === "messages") return harness === "claude_local";
  return ["opencode_local", "hermes_local"].includes(harness);
}
export function aiRoutingBaseUrl(
  route: AiProviderRouting,
  harness: string,
): string {
  if (route.kind === "azure_foundry")
    return `${(route.baseUrl ?? "").replace(/\/+$/, "")}/anthropic`;
  return route.kind === "openrouter"
    ? `https://openrouter.ai/api${harness === "claude_local" ? "" : "/v1"}`
    : (route.baseUrl ?? "").replace(/\/+$/, "");
}

export function aiRoutingModel(
  route: AiProviderRouting,
  harness: string,
  model: string,
): string {
  if (!model || (harness !== "opencode_local" && !(harness === "pi_local" && route.kind === "openrouter"))) return model;
  const prefix = route.kind === "openrouter" ? "openrouter" : "paperclip";
  return model.startsWith(`${prefix}/`) ? model : `${prefix}/${model}`;
}

/**
 * Who bills usage on a routed connection when that is not the provider: Amazon Bedrock and Azure AI Foundry bill for
 * Claude served from their own endpoints. Other routes (gateways, local endpoints, OpenRouter) return undefined, so
 * callers keep the biller they derive from the provider. Accepts the stored `managedAiRouting` value as it is.
 */
export function aiRoutingBiller(routing: unknown): "aws_bedrock" | "azure_foundry" | undefined {
  const kind = routing && typeof routing === "object" ? (routing as { kind?: unknown }).kind : undefined;
  return kind === "bedrock" ? "aws_bedrock" : kind === "azure_foundry" ? "azure_foundry" : undefined;
}

/** Quota source of an Azure AI Foundry connection's per-minute rate limits, as the Foundry proxy observed them. */
export const AZURE_FOUNDRY_QUOTA_SOURCE = "azure-foundry-rate-limits";

/** Catalog identity is derived from routing, including accounts saved before these rows existed. */
export function aiConnectionCatalogSlug(provider: string, routing?: Pick<AiProviderRouting, "kind" | "protocol">): string {
  if (routing?.kind === "gateway") {
    return routing.protocol === "messages" ? "messages-api"
      : routing.protocol === "chat" ? "chat-completions-api" : "responses-api";
  }
  if (routing?.kind === "azure_foundry") return "azure-foundry";
  if (!routing && provider === "github") return "github-copilot";
  if (!routing && provider === "google") return "antigravity";
  return routing?.kind ?? provider;
}

/** Direct catalog setup presets; legacy gateway links still open their existing setup. */
export function aiProviderSetupPreset(source: string | null): {
  provider: "openrouter" | "bedrock" | "gateway" | "local" | "google" | "azure_foundry";
  protocol?: AiProviderRouting["protocol"];
  label?: string;
} | undefined {
  switch (source) {
    case "responses-api": return { provider: "gateway", protocol: "responses", label: "Responses API" };
    case "messages-api": return { provider: "gateway", protocol: "messages", label: "Messages API" };
    case "chat-completions-api": return { provider: "gateway", protocol: "chat", label: "Chat Completions API" };
    case "antigravity":
    case "google":
    case "google-ai":
      return { provider: "google", label: "Antigravity" };
    case "azure-foundry": return { provider: "azure_foundry", protocol: "messages", label: "Azure AI Foundry" };
    case "openrouter": case "bedrock": case "gateway": case "local": return { provider: source };
    default: return undefined;
  }
}
