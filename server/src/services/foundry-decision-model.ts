// A decision model served by an Azure AI Foundry decision deployment (such as Microsoft-Decision-1). Foundry answers at
// <resource>/providers/microsoft/v1/systemone in the decisions protocol OpenRouter's Decisions API also speaks:
// questions keyed by ID (noul for yes/no, choice, and score, each with instructions and criteria) and answers keyed by
// ID (noul is P(true); choice and score carry their full distribution and a confidence). Observed against a Foundry
// resource on 2026-12-05, with full-precision probabilities.
import { APICallError, type Experimental_DecisionModel, type Experimental_DecisionQuestion } from "ai";
import { z } from "zod";

type DecisionModelV4 = Extract<Experimental_DecisionModel, { doDecide: unknown }>;
type DecideResult = Awaited<ReturnType<DecisionModelV4["doDecide"]>>;

export const FOUNDRY_DECISION_PATH = "/providers/microsoft/v1/systemone";

const probability = z.number().min(0).max(1);
const distribution = z.record(z.string(), probability).optional();
const responseSchema = z.object({
  model: z.string().optional(),
  answers: z.record(z.string(), z.discriminatedUnion("type", [
    z.object({ type: z.literal("noul"), noul: probability }),
    z.object({ type: z.literal("choice"), choice: z.string(), probabilities: distribution, confidence: probability.optional() }),
    z.object({ type: z.literal("score"), score: z.number(), probabilities: distribution, confidence: probability.optional() }),
  ])),
  usage: z.object({ input_tokens: z.number().optional(), output_tokens: z.number().optional() }).optional(),
});

function protocolQuestion(id: string, question: Experimental_DecisionQuestion) {
  switch (question.type) {
    case "boolean": {
      const yes = question.criteria?.true, no = question.criteria?.false;
      if (yes == null && no == null) return { type: "noul", instructions: question.instructions };
      if (yes == null || no == null) throw new Error(`Question "${id}": Foundry decisions need both true and false criteria, or neither.`);
      return { type: "noul", instructions: question.instructions, criteria: { true: yes, false: no } };
    }
    case "choice":
      return { type: "choice", instructions: question.instructions, criteria: question.criteria };
    case "score":
      if (question.criteria.some((criterion) => criterion == null)) throw new Error(`Question "${id}": Foundry decisions need a description for every score level.`);
      return { type: "score", instructions: question.instructions, criteria: question.criteria };
  }
}

/**
 * The deployment as an AI SDK decision model. `fetch` authenticates nothing itself: `token` goes in the Authorization
 * header, and a fetch from foundryServerAuth renews it once if Foundry refuses it. Confidences are reported under
 * providerMetadata.azure_foundry.answers, as OpenRouter reports its own.
 */
export function foundryDecisionModel(
  deployment: string,
  config: { resourceUrl: string; token: string; fetch: typeof fetch },
): DecisionModelV4 {
  const url = `${config.resourceUrl.replace(/\/+$/, "")}${FOUNDRY_DECISION_PATH}`;
  return {
    specificationVersion: "v4",
    provider: "azure_foundry",
    modelId: deployment,
    supportedQuestionTypes: ["choice", "score", "boolean"],
    async doDecide({ state, questions, abortSignal, headers }): Promise<DecideResult> {
      const body = JSON.stringify({
        model: deployment,
        state,
        questions: Object.fromEntries(Object.entries(questions).map(([id, question]) => [id, protocolQuestion(id, question)])),
      });
      const response = await config.fetch(url, {
        method: "POST",
        headers: {
          ...Object.fromEntries(Object.entries(headers ?? {}).filter((entry): entry is [string, string] => entry[1] != null)),
          authorization: `Bearer ${config.token}`,
          accept: "application/json",
          "content-type": "application/json",
        },
        body,
        signal: abortSignal,
        redirect: "error",
      });
      const text = await response.text();
      const responseHeaders = Object.fromEntries(response.headers.entries());
      // The request body holds the caller's state; errors carry only the deployment.
      const failure = (message: string) => new APICallError({
        message, url, requestBodyValues: { model: deployment }, statusCode: response.status, responseHeaders, responseBody: text,
        isRetryable: response.status === 429 || response.status >= 500,
      });
      if (!response.ok) throw failure(`Azure AI Foundry refused the decision request (HTTP ${response.status}).`);
      let raw: unknown;
      try {
        raw = JSON.parse(text);
      } catch {
        throw failure("Azure AI Foundry returned a decision that is not JSON.");
      }
      const parsed = responseSchema.safeParse(raw);
      if (!parsed.success) throw failure("Azure AI Foundry returned a decision in an unexpected shape.");
      const answers: DecideResult["answers"] = {};
      const confidence: Record<string, { confidence: number }> = {};
      for (const [id, answer] of Object.entries(parsed.data.answers)) {
        answers[id] = answer.type === "noul" ? { type: "boolean", probability: answer.noul }
          : answer.type === "choice" ? { type: "choice", choice: answer.choice, ...(answer.probabilities ? { probabilities: answer.probabilities } : {}) }
          : { type: "score", score: answer.score, ...(answer.probabilities ? { probabilities: answer.probabilities } : {}) };
        if (answer.type !== "noul" && answer.confidence !== undefined) confidence[id] = { confidence: answer.confidence };
      }
      const usage = parsed.data.usage;
      return {
        answers,
        ...(usage ? { usage: { inputTokens: usage.input_tokens, outputTokens: usage.output_tokens } } : {}),
        warnings: [],
        providerMetadata: { azure_foundry: { answers: confidence } },
        response: { modelId: parsed.data.model, headers: responseHeaders, body: raw },
      };
    },
  };
}
