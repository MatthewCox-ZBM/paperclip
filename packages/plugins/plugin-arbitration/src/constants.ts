export const PLUGIN_ID = "paperclip.arbitration";
export const PAGE_ROUTE = "arbitration";
export const DATA_KEYS = {
  records: "records",
  exchange: "exchange",
  latest: "latest",
} as const;
export const ACTION_KEYS = {
  review: "review",
  analyze: "analyze",
  ask: "ask",
  endConversation: "end-conversation",
} as const;
export const ANALYST_AGENT_KEY = "analyst";
export const CONFIG_KEYS = {
  analysisEnabled: "analysisEnabled",
  automaticAnalysis: "automaticAnalysis",
  analystInstructions: "analystInstructions",
} as const;
export const STREAM_CHANNELS = {
  analyses: "analyses",
} as const;

/** The stream channel that carries one company's analysis and question status changes to its record pages. */
export function analysisStreamChannel(companyId: string): string {
  return `${STREAM_CHANNELS.analyses}.${companyId}`;
}
