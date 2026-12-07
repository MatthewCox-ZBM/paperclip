import { centsToUnits, unitsToCents } from "@paperclipai/shared";

/** A Microsoft decision model call priced from Azure's retail rate card. */
export interface MicrosoftDecisionCharge {
  costCents: string;
  costStatus: "estimated";
  pricingProvenance: { source: "rate_card"; version: string; inputCentsPerMillion: string; evidence: string };
}

/**
 * Azure's retail prices for Microsoft decision models charge input and output tokens alike, per million: Microsoft
 * Decision 1 is $0.042 in every region (2026-12-05). The deployment name does not identify the model, so any other
 * model Foundry reports takes the highest decision-model price, $0.05 (Decision 1.1, Data Zone). Used for Paperclip's
 * own decisions and for decisions a tool inside a run sends through the Foundry tools route.
 */
export function priceMicrosoftDecision(input: { modelId: unknown; inputTokens: number; outputTokens: number }): MicrosoftDecisionCharge {
  const known = input.modelId === "microsoft-decision-1";
  const centsPerMillion = known ? "4.2" : "5";
  return {
    costCents: unitsToCents(centsToUnits(centsPerMillion) * BigInt(input.inputTokens + input.outputTokens) / 1_000_000n),
    costStatus: "estimated",
    pricingProvenance: {
      source: "rate_card", version: "azure-retail-microsoft-decision-2026-12-05",
      inputCentsPerMillion: known ? "4.2000000" : "5.0000000",
      evidence: (known ? "Azure retail price for Microsoft Decision 1" : "highest Azure retail price for Microsoft decision models")
        + ", input and output tokens alike; negotiated Azure discounts are not applied; not an invoice",
    },
  };
}
