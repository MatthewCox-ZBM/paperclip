// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AiManagedConnectionSummary } from "@paperclipai/shared";

const api = vi.hoisted(() => ({ access: vi.fn(), list: vi.fn(), importCosts: vi.fn() }));
vi.mock("@/api/access", () => ({ accessApi: { getCurrentBoardAccess: api.access } }));
vi.mock("@/api/ai-connections", () => ({ aiConnectionsApi: { list: api.list } }));
vi.mock("@/api/costs", () => ({ costsApi: { importProviderCosts: api.importCosts } }));

import { AzureFoundryCostImport } from "./AzureFoundryCostImport";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterEach(() => {
  vi.resetAllMocks();
  document.body.innerHTML = "";
});

const companyId = "company-1";
const NOW = () => Date.parse("2026-12-06T15:00:00.000Z");
const connection = (id: string, name: string, kind: string) =>
  ({ id, name, companyId, provider: "anthropic", method: "api_key", routing: { kind } }) as unknown as AiManagedConnectionSummary;
const access = (role: string) => ({ source: "session", isInstanceAdmin: false, memberships: [{ companyId, status: "active", membershipRole: role }] });

async function render(role: string, connections: AiManagedConnectionSummary[]) {
  api.access.mockResolvedValue(access(role));
  api.list.mockResolvedValue({ currentUserId: "alice", canManageConnections: true, connections });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  const invalidate = vi.spyOn(client, "invalidateQueries");
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  await act(async () => root.render(<QueryClientProvider client={client}><AzureFoundryCostImport companyId={companyId} now={NOW} /></QueryClientProvider>));
  await act(async () => { await Promise.resolve(); });
  return { container, invalidate, unmount: () => act(() => root.unmount()) };
}
const button = (label: string) => [...document.querySelectorAll("button")].find((entry) => entry.textContent === label);
function setInput(input: HTMLInputElement, value: string) {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

describe("importing Azure costs from the Costs page", () => {
  it("imports the last seven completed UTC days for the chosen Foundry connection and refreshes the finance figures", async () => {
    api.importCosts.mockResolvedValue({ daysRead: 7, eventsCreated: 2 });
    const view = await render("admin", [connection("c-openai", "OpenAI", "openrouter"), connection("c-foundry", "Team Foundry", "azure_foundry"), connection("c-foundry-2", "Lab Foundry", "azure_foundry")]);
    try {
      await vi.waitFor(() => expect(button("Import Azure costs")).toBeDefined());
      await act(async () => button("Import Azure costs")!.click());
      // Only Foundry connections are offered.
      expect([...document.querySelectorAll("option")].map((option) => option.textContent)).toEqual(["Team Foundry", "Lab Foundry"]);
      const [from, through] = [...document.querySelectorAll<HTMLInputElement>("input[type=date]")];
      expect([from!.value, through!.value]).toEqual(["2026-11-29", "2026-12-05"]);
      expect(document.body.textContent).toContain("their charges are included");

      const select = document.querySelector("select")!;
      await act(async () => { select.value = "c-foundry-2"; select.dispatchEvent(new Event("change", { bubbles: true })); });
      await act(async () => button("Import")!.click());
      await vi.waitFor(() => expect(document.body.textContent).toContain("Read 7 days; recorded 2 changes."));
      // The end date is exclusive on the wire.
      expect(api.importCosts).toHaveBeenCalledWith(companyId, { provider: "azure_foundry", connectionId: "c-foundry-2", from: "2026-11-29", to: "2026-12-06" });
      const predicate = view.invalidate.mock.calls.at(-1)![0]!.predicate!;
      expect(predicate({ queryKey: [["finance-summary", companyId, undefined, undefined]] } as never)).toBe(true);
      expect(predicate({ queryKey: [["finance-summary", "company-2", undefined, undefined]] } as never)).toBe(false);
      expect(predicate({ queryKey: ["ai-connections", companyId] } as never)).toBe(false);
    } finally {
      view.unmount();
    }
  });

  it("refuses an unfinished day before asking the server, and shows the server's reason when Azure refuses", async () => {
    api.importCosts.mockRejectedValue(new Error("The Azure CLI sign-in on the Paperclip host cannot read costs for subscription s-1. It needs the Cost Management Reader or Reader role there."));
    const view = await render("owner", [connection("c-foundry", "Team Foundry", "azure_foundry")]);
    try {
      await vi.waitFor(() => expect(button("Import Azure costs")).toBeDefined());
      await act(async () => button("Import Azure costs")!.click());
      const through = document.querySelectorAll<HTMLInputElement>("input[type=date]")[1]!;
      await act(async () => setInput(through, "2026-12-06"));
      expect(document.body.textContent).toContain("Choose completed days");
      expect(button("Import")!.disabled).toBe(true);

      await act(async () => setInput(through, "2026-12-05"));
      await act(async () => button("Import")!.click());
      await vi.waitFor(() => expect(document.body.textContent).toContain("It needs the Cost Management Reader or Reader role there."));
    } finally {
      view.unmount();
    }
  });

  it("is not offered to members who are not admins, or to a company without a Foundry connection", async () => {
    const member = await render("member", [connection("c-foundry", "Team Foundry", "azure_foundry")]);
    await vi.waitFor(() => expect(api.list).toHaveBeenCalled());
    expect(button("Import Azure costs")).toBeUndefined();
    member.unmount();

    const noFoundry = await render("admin", [connection("c-openai", "OpenAI", "openrouter")]);
    await vi.waitFor(() => expect(api.list).toHaveBeenCalled());
    expect(button("Import Azure costs")).toBeUndefined();
    noFoundry.unmount();
  });
});
