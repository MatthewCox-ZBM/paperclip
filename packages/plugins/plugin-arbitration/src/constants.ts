export const PLUGIN_ID = "paperclip.arbitration";
export const PAGE_ROUTE = "arbitration";
export const DATA_KEYS = {
  records: "records",
  exchange: "exchange",
} as const;
export const ACTION_KEYS = {
  review: "review",
  analyze: "analyze",
} as const;
export const ANALYST_AGENT_KEY = "analyst";
export const CONFIG_KEYS = {
  analysisEnabled: "analysisEnabled",
} as const;

export function analysisStreamChannel(issueId: string): string {
  return `analysis:${issueId}`;
}
