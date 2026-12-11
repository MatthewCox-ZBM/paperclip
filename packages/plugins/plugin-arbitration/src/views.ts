import type { AnalysisOrigin, AnalysisStatus, AnalysisView, AnalystSummary } from "./analysis.js";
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

/**
 * The `records` data key's answer: one page of the records that match its
 * `project`, `kind`, `review` and `state` filters, newest first.
 */
export interface RecordsView {
  /** The page's rows: at most `pageSize`. */
  rows: ReviewedRecord[];
  /** The records that match every filter, on all pages. */
  matches: number;
  /** The page shown, counted from 1. A requested page past the last gives the last. */
  page: number;
  pageSize: number;
  /** Each project's record count, whatever the filters. */
  projects: ProjectOption[];
  noProjectCount: number;
  /** Every record in the company, whatever the filters. */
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

/**
 * The `instructions` data key: the instructions the plugin writes to the
 * company's analyst, where they come from, and the analyst they go to.
 */
export interface InstructionsView {
  /** `saved`: the settings' Analyst instructions; `shipped`: the box is empty or the settings aren't saved, so the analyst gets the instructions this plugin version ships. */
  source: "saved" | "shipped";
  instructions: string;
  /** The analyst's file the plugin writes them to. */
  entryFile: string;
  /** The longest instructions the settings accept. */
  maxChars: number;
  /** The company's analyst, or null before the first analysis creates it (the plugin writes the instructions then). */
  analyst: AnalystSummary | null;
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
