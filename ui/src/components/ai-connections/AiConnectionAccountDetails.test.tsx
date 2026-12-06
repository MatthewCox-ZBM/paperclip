// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, expect, it, vi } from "vitest";
import type { AiConnectionAccountIdentity, AiManagedConnectionSummary, ConnectionGrant } from "@paperclipai/shared";

const accountIdentity = vi.hoisted(() => vi.fn());
vi.mock("@/api/ai-connections", () => ({ aiConnectionsApi: { accountIdentity } }));

import { AiConnectionAccountDetails } from "./AiConnectionAccountDetails";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterEach(() => {
  accountIdentity.mockReset();
  document.body.innerHTML = "";
});

const foundry = {
  id: "11111111-1111-4111-8111-111111111111", grantId: "22222222-2222-4222-8222-222222222222", companyId: "company-1",
  provider: "anthropic", method: "api_key", status: "needs_attention", ownership: "shared", name: "Company Foundry",
  unavailableReason: "The Azure CLI on the Paperclip host is signed out or its sign-in expired. Run az login there.",
  routing: { kind: "azure_foundry", protocol: "messages", auth: "azure_cli", baseUrl: "https://my-res.services.ai.azure.com", models: [{ id: "claude-haiku-5-5" }] },
} as AiManagedConnectionSummary;
const grant = { id: foundry.grantId, updatedAt: "2026-12-05T12:00:00.000Z" } as unknown as ConnectionGrant;
const identity = (value: Partial<AiConnectionAccountIdentity>): AiConnectionAccountIdentity => ({
  connectionId: foundry.id, grantId: foundry.grantId, checkedAt: "2026-12-05T12:00:00.000Z", accountLabel: null, organizationLabel: null,
  status: "available", ...value,
});

it("checks the Paperclip host's Azure CLI sign-in for a Foundry connection, offers a recheck, and refreshes the connection lists", async () => {
  accountIdentity.mockResolvedValueOnce(identity({
    status: "error", errorCode: "authentication_required",
    message: "The Azure CLI on the Paperclip host is signed out or its sign-in expired. Run az login there.",
  })).mockResolvedValueOnce(identity({
    accountLabel: "operator@contoso.com", organizationLabel: "tenant-1", message: "Signed in with the Azure CLI on the Paperclip host.",
  }));
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const invalidate = vi.spyOn(client, "invalidateQueries");
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () => root.render(<QueryClientProvider client={client}><AiConnectionAccountDetails account={foundry} grant={grant} /></QueryClientProvider>));
    await vi.waitFor(() => expect(container.textContent).toContain("Run az login there."));
    expect(container.textContent).toContain("Azure account (Paperclip host)");
    const recheck = [...container.querySelectorAll("button")].find(button => button.textContent === "Check again")!;
    expect(recheck).toBeDefined();

    await act(async () => recheck.click());
    await vi.waitFor(() => expect(container.textContent).toContain("operator@contoso.com"));
    expect(container.textContent).toContain("Entra tenant");
    expect(container.textContent).toContain("tenant-1");
    expect([...container.querySelectorAll("button")].some(button => button.textContent === "Check again")).toBe(false);
    expect(accountIdentity).toHaveBeenCalledTimes(2);
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ["ai-connections", "company-1"] });
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ["tools", "company-1", "connections"] });
  } finally {
    act(() => root.unmount());
  }
});
