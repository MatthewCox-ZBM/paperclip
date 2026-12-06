import { describe, expect, it } from "vitest";
import { providerDisplayName } from "./utils";

describe("providerDisplayName", () => {
  it.each([
    ["ollama-cloud", "Ollama Cloud"],
    ["ollama", "Ollama"],
    ["OLLAMA-CLOUD", "Ollama Cloud"],
    ["OLLAMA", "Ollama"],
  ])("displays %s as %s", (provider, name) => {
    expect(providerDisplayName(provider)).toBe(name);
  });

  it.each([
    ["openrouter", "OpenRouter"],
    ["anthropic", "Anthropic"],
    ["azure_foundry", "Azure AI Foundry"],
    ["azure-foundry", "Azure AI Foundry"],
    ["microsoft", "Microsoft"],
    ["custom-provider", "custom-provider"],
    ["", ""],
  ])("preserves the display name for %s", (provider, name) => {
    expect(providerDisplayName(provider)).toBe(name);
  });
});
