// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { expect, it, vi } from "vitest";
import type { DecisionConnectionChoice, DecisionModelSettings } from "@paperclipai/shared";
import { DecisionModelSettingsView } from "./DecisionModelSettings";
import { choices } from "../../../storybook/support/decision-models/fixtures";

vi.mock("@/context/CompanyContext", () => ({ useCompany: () => ({ selectedCompanyId: "company-storybook" }) }));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const empty: DecisionModelSettings = {
  companyId: "company-storybook", enabled: false, allowBackground: true, connectionId: null, grantId: null, provider: null, model: null,
};

it("offers a Foundry connection by its decision deployment and saves it like any other choice", async () => {
  const foundry: DecisionConnectionChoice = {
    ...choices[0]!, id: "10000000-0000-4000-8000-00000000000f", grantId: "20000000-0000-4000-8000-00000000000f", name: "Company Foundry",
    provider: "anthropic", decisionModel: "decision-model-1",
    routing: { kind: "azure_foundry", protocol: "messages", auth: "azure_cli", baseUrl: "https://my-res.services.ai.azure.com",
      decisionDeployment: "decision-model-1", models: [{ id: "claude-haiku-5-5" }] },
  };
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const onSave = vi.fn();
  try {
    await act(async () => root.render(<MemoryRouter>
      <DecisionModelSettingsView settings={empty} choices={[...choices, foundry]} onSave={onSave} onTest={vi.fn()} onAdd={vi.fn()} />
    </MemoryRouter>));
    expect(container.textContent).toContain("decision-model-1 · Connected");
    expect(container.querySelector('[aria-label="Azure AI Foundry"]')).not.toBeNull();
    await act(async () => [...container.querySelectorAll("button")].find(button => button.textContent?.includes("Company Foundry"))!.click());
    await act(async () => [...container.querySelectorAll("button")].find(button => button.textContent?.startsWith("Save"))!.click());
    expect(onSave).toHaveBeenCalledWith(expect.objectContaining({ connectionId: foundry.id, grantId: foundry.grantId, enabled: true }));
  } finally {
    act(() => root.unmount());
    container.remove();
  }
});
