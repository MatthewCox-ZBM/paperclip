import { describe, expect, it } from "vitest";
import { agentModelCostRowDetail, agentModelCostRowKey } from "./utils";

const harness = { provider: "anthropic", biller: "azure_foundry", billingType: "metered_api" as const, model: "claude-haiku-4-5", tool: null };
const typing = { ...harness, tool: "browser-testing" };

describe("agent model cost rows", () => {
  it("gives the harness's row and a tool's row on the same model different keys", () => {
    expect(agentModelCostRowKey(harness)).not.toBe(agentModelCostRowKey(typing));
  });

  it("names the tool that made the calls, and nothing for the harness", () => {
    expect(agentModelCostRowDetail(harness)).toBe("Azure AI Foundry · Metered API");
    expect(agentModelCostRowDetail(typing)).toBe("Azure AI Foundry · Metered API · via browser-testing");
  });
});
