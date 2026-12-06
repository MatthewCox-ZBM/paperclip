// @vitest-environment jsdom
import type { ReactNode } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";

const create = vi.fn(async () => ({ connectionId: "11111111-1111-4111-8111-111111111111", grantId: "22222222-2222-4222-8222-222222222222" }));
vi.mock("@/api/ai-connections", () => ({
  aiConnectionsApi: {
    list: vi.fn(async () => ({ currentUserId: "user-1", canManageConnections: true, connections: [] })),
    create: (...args: unknown[]) => create(...(args as [])),
  },
}));
vi.mock("@/api/agents", () => ({ agentsApi: { list: vi.fn(async () => []) } }));
vi.mock("@/features/connections/ConnectionSetupFlow", () => ({
  ConnectionAccessDefaults: ({ extra }: { extra?: ReactNode }) => <div>{extra}</div>,
  connectionDefaultSummarySentence: () => "",
}));
vi.mock("../onboarding/ModelSourceTiles", () => ({ AccountProviderTiles: () => null }));
vi.mock("@/pages/apps/PluginMarketplace", () => ({ PluginTile: () => null }));
vi.mock("@/pages/apps/AppLogo", () => ({ AppLogo: () => null }));
vi.mock("./AiConnectionCredentialStep", () => ({ AiConnectionCredentialStep: () => null }));

import { AiProviderSetup } from "./AiProviderSetup";

let root: Root | undefined;
afterEach(() => {
  root?.unmount();
  root = undefined;
  document.body.innerHTML = "";
  create.mockClear();
});

function type(container: HTMLElement, label: string, value: string) {
  const input = container.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)!;
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!;
  setter.call(input, value);
  flushSync(() => input.dispatchEvent(new Event("input", { bubbles: true })));
}

describe("AiProviderSetup for Azure AI Foundry", () => {
  it("asks for the resource, tenant, and deployments, never a key, and saves keyless Foundry routing", async () => {
    const container = document.createElement("div");
    document.body.appendChild(container);
    const onComplete = vi.fn();
    root = createRoot(container);
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    flushSync(() => root!.render(
      <QueryClientProvider client={client}>
        <AiProviderSetup companyId="company-1" initialProvider="azure_foundry" onCancel={() => undefined} onComplete={onComplete} />
      </QueryClientProvider>,
    ));
    await vi.waitFor(() => expect(container.querySelector('input[aria-label="Foundry resource endpoint"]')).not.toBeNull());

    expect(container.querySelector('input[aria-label="API key"]')).toBeNull();
    expect(container.querySelector('[aria-label="Authentication"]')).toBeNull();
    expect(container.textContent).toContain("az login");
    const submit = container.querySelector<HTMLButtonElement>('button[type="submit"]')!;
    expect(submit.disabled).toBe(true);

    type(container, "Foundry resource endpoint", "https://my-res.services.ai.azure.com");
    type(container, "Entra tenant", "contoso.onmicrosoft.com");
    type(container, "Decision deployment", "decision-model-1");
    expect(submit.disabled).toBe(true);
    type(container, "Deployment names", "claude-sonnet-5-5, claude-haiku-5-5");
    expect(submit.disabled).toBe(false);
    flushSync(() => submit.click());

    await vi.waitFor(() => expect(onComplete).toHaveBeenCalled());
    const [companyId, payload] = create.mock.calls[0] as unknown as [string, Record<string, unknown>];
    expect(companyId).toBe("company-1");
    expect(payload).toMatchObject({
      provider: "anthropic",
      method: "api_key",
      ownership: "shared",
      routing: {
        kind: "azure_foundry",
        protocol: "messages",
        auth: "azure_cli",
        baseUrl: "https://my-res.services.ai.azure.com",
        tenantId: "contoso.onmicrosoft.com",
        decisionDeployment: "decision-model-1",
        models: [{ id: "claude-sonnet-5-5" }, { id: "claude-haiku-5-5" }],
      },
    });
    expect(payload).not.toHaveProperty("apiKey");
    expect(onComplete).toHaveBeenCalledWith(expect.objectContaining({ provider: "anthropic", method: "api_key", mode: "shared" }));
  });
});
