import { describe, expect, it } from "vitest";
import { buildConfigurationIncompleteRecoveryNoticeSeed } from "./stranded-notice.js";

describe("Azure CLI sign-in configuration notice", () => {
  it("asks for az login on the Paperclip host instead of a reconnected AI account", () => {
    const notice = buildConfigurationIncompleteRecoveryNoticeSeed({ reason: "azure_cli_unavailable", provider: "anthropic", method: "api_key" });

    expect(notice).toEqual({
      title: "Azure CLI sign-in needed on the Paperclip host",
      body: "Paperclip stopped before the agent started because the Azure CLI on the Paperclip host could not issue an Azure AI Foundry token: "
        + "its sign-in is missing or has expired. The agent's AI connection itself is unchanged.",
      nextAction: "Run az login on the Paperclip host, then continue the task.",
      tone: "danger",
    });
    expect(JSON.stringify(notice)).not.toMatch(/reconnect|secret/i);
  });
});
