import type { AnalysisOrigin, AnalysisStatus, AnalysisView } from "./analysis.js";
import type { ConversationView } from "./questions.js";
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
  /** Null for a record that isn't a decision, or a decision with no done analysis. */
  conversation: ConversationView | null;
}

/** The `latest` data key's answer: the newest record that matches the filters, with its record page's view. */
export interface LatestView {
  matches: number;
  record: ReviewedRecord | null;
  exchange: ExchangeView | null;
}

export interface ReviewResult {
  review: DecisionReview;
  status: ReviewStatus;
}

export interface AnalyzeResult {
  analysisId: string;
  runId: string;
}

export interface AskResult {
  questionId: string;
  analysisId: string;
  runId: string;
}

export interface EndConversationResult {
  analysisId: string;
  conversationClosedAt: string;
}

/**
 * What the worker emits on `analysisStreamChannel(companyId)` each time an
 * analysis or a question about it starts or ends, and when its conversation ends.
 */
export interface AnalysisStreamEvent {
  issueId: string;
  analysisId: string;
  /** The analysis's status; on a question's event, the question's status. */
  status: AnalysisStatus;
  origin: AnalysisOrigin;
  /** Set on a question's events. */
  questionId?: string;
  /** Set when a board user ended the analysis's conversation. */
  conversationEnded?: boolean;
}
