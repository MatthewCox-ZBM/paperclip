import type { AnalysisOrigin, AnalysisStatus, AnalysisView } from "./analysis.js";
import type { AgentSummary, ExchangeEntry, RecordRow } from "./records.js";
import type { DecisionReview, ReviewStatus } from "./reviews.js";

export interface ProjectOption {
  id: string;
  name: string;
  count: number;
}

export interface ReviewedRecord extends RecordRow {
  review: ReviewStatus;
}

export interface RecordsView {
  rows: ReviewedRecord[];
  projects: ProjectOption[];
  noProjectCount: number;
  total: number;
  agents: AgentSummary[];
}

export interface ExchangeView {
  record: ReviewedRecord;
  projectName: string | null;
  entries: ExchangeEntry[];
  agents: AgentSummary[];
  reviews: DecisionReview[];
  analysis: AnalysisView | null;
}

export interface ReviewResult {
  review: DecisionReview;
  status: ReviewStatus;
}

export interface AnalyzeResult {
  analysisId: string;
  runId: string;
}

/** What the worker emits on `analysisStreamChannel(companyId)` each time an analysis starts or ends. */
export interface AnalysisStreamEvent {
  issueId: string;
  analysisId: string;
  status: AnalysisStatus;
  origin: AnalysisOrigin;
}
