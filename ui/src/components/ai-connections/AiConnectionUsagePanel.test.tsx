// @vitest-environment jsdom
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AiConnectionUsage, AiManagedConnectionSummary } from "@paperclipai/shared";

vi.mock("@/api/ai-connections", () => ({ aiConnectionsApi: { probeUsage: vi.fn() } }));

import { AiConnectionUsagePanel } from "./AiConnectionUsagePanel";

let root: Root | undefined;
afterEach(() => {
  root?.unmount();
  root = undefined;
  document.body.innerHTML = "";
});

function render(observation?: AiConnectionUsage, cachedOnly = false) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  flushSync(() => root!.render(
    <QueryClientProvider client={new QueryClient()}>
      <AiConnectionUsagePanel account={foundry} observation={observation} cachedOnly={cachedOnly} />
    </QueryClientProvider>,
  ));
  return container;
}

const foundry = {
  id: "11111111-1111-4111-8111-111111111111",
  grantId: "22222222-2222-4222-8222-222222222222",
  companyId: "company-1",
  provider: "anthropic",
  method: "api_key",
  status: "connected",
  routing: {
    kind: "azure_foundry", protocol: "messages", auth: "azure_cli",
    baseUrl: "https://my-res.services.ai.azure.com", models: [{ id: "claude-haiku-5-5" }],
  },
} as AiManagedConnectionSummary;

const observed: AiConnectionUsage = {
  connectionId: foundry.id,
  grantId: foundry.grantId,
  provider: "anthropic",
  method: "api_key",
  status: "ok",
  checkedAt: "2026-12-05T12:00:10.000Z",
  source: "azure-foundry-rate-limits",
  planType: null,
  overage: null,
  limits: [{
    id: "claude-haiku-5-5:tokens", label: "claude-haiku-5-5 · tokens", scope: "claude-haiku-5-5", windowDurationSeconds: 60,
    resetsAt: "2026-12-05T12:01:00.000Z", usedPercent: 25, remainingPercent: 75,
    used: 143_250, limit: 573_000, remaining: 429_750, unit: "tokens", limitReached: false, allowed: null,
  }],
};

describe("AiConnectionUsagePanel for Azure AI Foundry", () => {
  it("offers Check usage for a Foundry connection, which has no subscription", () => {
    const text = render().textContent ?? "";
    expect(text).toContain("Check usage");
    expect(text).not.toContain("Unavailable for this sign-in method.");
  });

  it("labels per-minute limits in minutes with token counts", () => {
    const text = render(observed, true).textContent ?? "";
    expect(text).toContain("claude-haiku-5-5 · tokens · 1m");
    expect(text).toContain("143,250 tokens / 573,000 tokens used");
    expect(text).not.toContain("0.0166");
  });
});
