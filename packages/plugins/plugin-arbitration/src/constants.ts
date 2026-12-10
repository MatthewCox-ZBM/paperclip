export const PLUGIN_ID = "paperclip.arbitration";
export const PAGE_ROUTE = "arbitration";
export const DATA_KEYS = {
  records: "records",
  exchange: "exchange",
  latest: "latest",
  instructions: "instructions",
} as const;
export const ACTION_KEYS = {
  review: "review",
  analyze: "analyze",
  ask: "ask",
  endConversation: "end-conversation",
} as const;
export const ANALYST_AGENT_KEY = "analyst";
/** The analyst's instructions file, which the settings' Analyst instructions replace. */
export const ANALYST_INSTRUCTIONS_ENTRY_FILE = "AGENTS.md";
/** The longest instructions the settings form accepts. */
export const ANALYST_INSTRUCTIONS_MAX_CHARS = 100_000;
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
