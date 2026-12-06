import { describe, expect, it, vi } from "vitest";
import { DECISION_TEST_REQUEST, type AiProviderRouting } from "@paperclipai/shared";
import { runDecisionProvider } from "../services/decision-model-provider.js";

const routing: AiProviderRouting = {
  kind: "azure_foundry", protocol: "messages", auth: "azure_cli", baseUrl: "https://my-res.services.ai.azure.com",
  tenantId: "contoso.onmicrosoft.com", decisionDeployment: "decision-model-1", models: [{ id: "claude-haiku-5-5" }],
};
// The body a Foundry Microsoft-Decision-1 deployment returned for DECISION_TEST_REQUEST on 2026-12-05.
const observed = {
  model: "microsoft-decision-1",
  answers: {
    billing: { noul: 0.9964063990346121, type: "noul" },
    severity: {
      confidence: 0.9929629236563753,
      legend: { 0: "Product works", 1: "Some functionality is unavailable", 2: "Product cannot be used" },
      probabilities: { 0: 0.9953086157709168, 1: 0.004067597889587107, 2: 0.0006237863394961318 },
      score: 0.00531517056857937,
      type: "score",
    },
    team: { choice: "billing", confidence: 0.9996831276792439, probabilities: { billing: 0.999841563839622, technical: 0.0001584361603779452 }, type: "choice" },
  },
  usage: { input_tokens: 99, output_tokens: 3 },
};
const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
const tokens = (...issued: string[]) => {
  let index = 0;
  return { getToken: vi.fn(async () => issued[Math.min(index++, issued.length - 1)]!), forget: vi.fn() };
};
const decide = (fetch: typeof globalThis.fetch, azureCliTokens = tokens("entra-1")) => runDecisionProvider(
  { provider: "azure_foundry", model: "decision-model-1", apiKey: "", routing, request: DECISION_TEST_REQUEST, signal: AbortSignal.timeout(5_000) },
  { fetch, azureCliTokens },
);

describe("Azure AI Foundry decisions", () => {
  it("asks the decision deployment in the decisions protocol with the host's Entra token and reads its answers", async () => {
    const fetch = vi.fn(async () => json(observed, 200, { "x-request-id": "req-1" }));
    const azureCliTokens = tokens("entra-1");
    const result = await decide(fetch, azureCliTokens);

    expect(azureCliTokens.getToken).toHaveBeenCalledWith("contoso.onmicrosoft.com");
    const [url, init] = fetch.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://my-res.services.ai.azure.com/providers/microsoft/v1/systemone");
    expect(new Headers(init.headers).get("authorization")).toBe("Bearer entra-1");
    expect(JSON.parse(String(init.body))).toEqual({
      model: "decision-model-1",
      state: DECISION_TEST_REQUEST.state,
      questions: {
        billing: { type: "noul", instructions: "Is this a billing problem?" },
        team: { type: "choice", instructions: "Which team should handle the request?", criteria: { billing: "Charges and payments", technical: "Product failures" } },
        severity: { type: "score", instructions: "How severe is the product disruption?", criteria: ["Product works", "Some functionality is unavailable", "Product cannot be used"] },
      },
    });
    expect(result.answers).toEqual({
      billing: { type: "boolean", probability: 0.9964063990346121 },
      team: { type: "choice", choice: "billing", probabilities: observed.answers.team.probabilities, confidence: 0.9996831276792439 },
      severity: { type: "score", score: 0.00531517056857937, probabilities: observed.answers.severity.probabilities, confidence: 0.9929629236563753 },
    });
    // Azure's retail price for Microsoft Decision 1: $0.042 per million tokens, input and output alike.
    expect(result.receipt).toMatchObject({
      inputTokens: 99, outputTokens: 3, providerRequestId: "req-1", costCents: "0.0004284", costStatus: "estimated",
      pricingProvenance: { source: "rate_card", inputCentsPerMillion: "4.2000000" },
    });
  });

  it("prices a decision model Foundry does not name as Microsoft Decision 1 at the highest decision-model price", async () => {
    const result = await decide(vi.fn(async () => json({ ...observed, model: "microsoft-decision-1.1" })));
    expect(result.receipt).toMatchObject({ costCents: "0.0005100", costStatus: "estimated", pricingProvenance: { inputCentsPerMillion: "5.0000000" } });
  });

  it("renews a token Foundry refuses, once", async () => {
    const fetch = vi.fn()
      .mockResolvedValueOnce(json({ error: { code: "401" } }, 401))
      .mockResolvedValueOnce(json(observed));
    const azureCliTokens = tokens("stale-token", "fresh-token");
    const result = await decide(fetch, azureCliTokens);
    expect(result.answers).toBeDefined();
    expect(azureCliTokens.forget).toHaveBeenCalledWith("stale-token", "contoso.onmicrosoft.com");
    expect(fetch.mock.calls.map(([, init]) => new Headers((init as RequestInit).headers).get("authorization")))
      .toEqual(["Bearer stale-token", "Bearer fresh-token"]);
  });

  it("charges nothing when the host's Azure CLI cannot issue a token or Foundry rejects the request", async () => {
    const fetch = vi.fn();
    const signedOut = await decide(fetch, { getToken: vi.fn(async () => { throw new Error("az: secret-detail"); }), forget: vi.fn() });
    expect(fetch).not.toHaveBeenCalled();
    expect(signedOut).toMatchObject({ errorCode: "azure_cli_unavailable", noProviderWork: true, receipt: { costCents: "0.0000000" } });
    expect(JSON.stringify(signedOut)).not.toContain("secret-detail");

    const limited = await decide(vi.fn(async () => json({ error: { code: "429", message: "secret-upstream" } }, 429)));
    expect(limited).toMatchObject({ errorCode: "provider_rate_limited", noProviderWork: true });
    expect(JSON.stringify(limited)).not.toContain("secret-upstream");
  });

  it("fails an answer outside the protocol while keeping the usage Foundry reported", async () => {
    const result = await decide(vi.fn(async () => json({ ...observed, answers: { billing: { type: "verdict", value: "yes" } } })));
    expect(result).toMatchObject({ errorCode: "provider_failed", receipt: { inputTokens: 99, outputTokens: 3 } });
    expect(result.answers).toBeUndefined();
  });
});
