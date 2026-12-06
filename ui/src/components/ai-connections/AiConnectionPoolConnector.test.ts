import { describe, expect, it } from "vitest";
import type { AiManagedConnectionSummary } from "@paperclipai/shared";
import { memberOf } from "./AiConnectionPoolConnector";

const account = (overrides: Partial<AiManagedConnectionSummary>) => ({
  id: "11111111-1111-4111-8111-111111111111", grantId: "22222222-2222-4222-8222-222222222222", companyId: "company-1",
  provider: "anthropic", method: "api_key", ownership: "shared", status: "connected", name: "Claude", ...overrides,
}) as AiManagedConnectionSummary;

describe("new pool members", () => {
  it("start a Foundry member on its connection's first deployment, which Claude Code's model IDs may not match", () => {
    const member = memberOf(account({ routing: {
      kind: "azure_foundry", protocol: "messages", auth: "azure_cli", baseUrl: "https://my-res.services.ai.azure.com",
      models: [{ id: "team-sonnet" }, { id: "team-haiku" }],
    } }));
    expect(member.profile).toEqual({ provider: "acpx", acpxAgent: "claude", model: "team-sonnet" });
    expect(member.binding).toMatchObject({ mode: "shared", provider: "anthropic", method: "api_key" });
  });

  it("keep Claude Code's default model for a direct Claude account", () => {
    expect(memberOf(account({})).profile).toEqual({ provider: "acpx", acpxAgent: "claude", model: "claude-sonnet-5" });
  });
});
