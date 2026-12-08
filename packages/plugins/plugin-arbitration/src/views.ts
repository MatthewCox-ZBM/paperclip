import type { AgentSummary, ExchangeEntry, RecordRow } from "./records.js";

export interface ProjectOption {
  id: string;
  name: string;
  count: number;
}

export interface RecordsView {
  rows: RecordRow[];
  projects: ProjectOption[];
  noProjectCount: number;
  total: number;
  agents: AgentSummary[];
}

export interface ExchangeView {
  record: RecordRow;
  projectName: string | null;
  entries: ExchangeEntry[];
  agents: AgentSummary[];
}
