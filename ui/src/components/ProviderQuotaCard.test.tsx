// @vitest-environment jsdom
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import type { ProviderQuotaResult } from "@paperclipai/shared";
import { ProviderQuotaCard } from "./ProviderQuotaCard";

let root: Root | undefined;
afterEach(() => {
  root?.unmount();
  root = undefined;
  document.body.innerHTML = "";
});

function render(quotaAccounts: ProviderQuotaResult[]) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  flushSync(() => root!.render(
    <ProviderQuotaCard
      provider="anthropic"
      rows={[]}
      budgetMonthlyCents={0}
      totalCompanySpendCents={0}
      weekSpendCents={0}
      windowRows={[]}
      showDeficitNotch={false}
      quotaAccounts={quotaAccounts}
    />,
  ));
  return container;
}

const foundry: ProviderQuotaResult = {
  provider: "anthropic",
  accountKey: "foundry-account",
  accountLabel: "Company Foundry · Azure AI Foundry",
  source: "azure-foundry-rate-limits",
  ok: true,
  capturedAt: "2026-12-05T12:00:00.000Z",
  windows: [
    { label: "claude-haiku-5-5 · tokens/min", usedPercent: 25, resetsAt: "2026-12-05T12:01:00.000Z", valueLabel: "429,750 of 573,000 tokens left" },
    { label: "claude-sonnet-5-5", usedPercent: null, resetsAt: null, valueLabel: "Not observed yet" },
  ],
};

describe("ProviderQuotaCard with Azure AI Foundry rate limits", () => {
  it("heads the section Quota and shows each deployment's per-minute limits as observed", () => {
    const text = render([foundry]).textContent ?? "";
    expect(text).toContain("Quota");
    expect(text).not.toContain("Subscription quota");
    expect(text).toContain("Company Foundry · Azure AI Foundry");
    expect(text).toContain("429,750 of 573,000 tokens left");
    expect(text).toContain("claude-sonnet-5-5");
    expect(text).toContain("Not observed yet");
    expect(text).toContain("Last observed");
    expect(text).not.toContain("Last checked");
  });

  it("asks to reconnect or enable a Foundry connection that is not usable, not to connect a subscription", () => {
    const text = render([{ ...foundry, ok: false, errorFamily: "connection_unavailable", windows: [] }]).textContent ?? "";
    expect(text).toContain("Reconnect or enable this AI connection in AI connections to use it.");
    expect(text).not.toContain("subscription");
  });

  it("names the host's Azure CLI sign-in when that is why a Foundry account is unavailable", () => {
    const text = render([{ ...foundry, ok: false, errorFamily: "azure_cli_unavailable", windows: [] }]).textContent ?? "";
    expect(text).toContain("The Azure CLI on the Paperclip host is signed out or its sign-in expired. Run az login there.");
    expect(text).not.toContain("Reconnect");
  });

  it("keeps the Subscription quota heading for subscription accounts", () => {
    const text = render([{ provider: "anthropic", accountKey: "sub", accountLabel: "Claude Max", source: "anthropic-oauth", ok: true, windows: [] }]).textContent ?? "";
    expect(text).toContain("Subscription quota");
  });
});
