import type { StatusBadgeVariant } from "@paperclipai/plugin-sdk/ui";
import type { AnalysisBadge, AnalysisOrigin, DecisionAnalysis } from "../analysis.js";
import { QUESTION_MAX_LENGTH, type AnalysisQuestion } from "../questions.js";
import { PAGE_ROUTE } from "../constants.js";
import type { About, Party, RecordKind } from "../contract.js";
import { KIND_FILTERS, type ExchangeEntry, type KindFilter, type RecordRow, type RecordSnapshot } from "../records.js";
import { PAGE_DEFAULT_REVIEW_FILTER, REVIEW_FILTERS, type ReviewFilter, type ReviewStatus } from "../reviews.js";
import type { AnalysisStreamEvent, RecordsView } from "../views.js";

export const KIND_LABELS: Record<RecordKind, string> = { decision: "Decision", audit: "Release audit", agreement: "Agreement" };

export interface Route {
  issueId: string | null;
  comment: string | null;
  project: string;
  kind: KindFilter;
  review: ReviewFilter;
  /** The list's page, counted from 1. */
  page: number;
}

export function readRoute(pathname: string, search: string): Route {
  const segments = pathname.split("/").filter(Boolean);
  const at = segments.indexOf(PAGE_ROUTE);
  const rest = at >= 0 ? segments.slice(at + 1) : [];
  const query = new URLSearchParams(search);
  const kind = query.get("kind");
  const review = query.get("review");
  const page = query.get("page") ?? "";
  return {
    issueId: rest[0] ?? null,
    comment: rest[1] ?? null,
    project: query.get("project") ?? "all",
    kind: (KIND_FILTERS as readonly string[]).includes(kind ?? "") ? (kind as KindFilter) : "all",
    review: (REVIEW_FILTERS as readonly string[]).includes(review ?? "") ? (review as ReviewFilter) : PAGE_DEFAULT_REVIEW_FILTER,
    page: /^[1-9]\d*$/.test(page) ? Number(page) : 1,
  };
}

/** The list's path for a route. The query leaves out each default: all projects and kinds, the default review filter, and page 1. */
export function listPath(route: Pick<Route, "project" | "kind" | "review"> & Partial<Pick<Route, "page">>): string {
  const query = new URLSearchParams();
  if (route.project !== "all") query.set("project", route.project);
  if (route.kind !== "all") query.set("kind", route.kind);
  if (route.review !== PAGE_DEFAULT_REVIEW_FILTER) query.set("review", route.review);
  if (route.page !== undefined && route.page > 1) query.set("page", String(route.page));
  const text = query.toString();
  return `/${PAGE_ROUTE}${text ? `?${text}` : ""}`;
}

export function detailPath(row: RecordRow, route: Route): string {
  const base = `/${PAGE_ROUTE}/${row.issueId}${row.commentPrefix ? `/${row.commentPrefix}` : ""}`;
  const list = listPath(route);
  const at = list.indexOf("?");
  return at >= 0 ? `${base}${list.slice(at)}` : base;
}

/** Which rows of the matching records a page shows, as "51–100 of 198". */
export function pageRange(view: Pick<RecordsView, "page" | "pageSize" | "matches" | "rows">): string {
  if (view.matches === 0) return "None shown";
  const first = (view.page - 1) * view.pageSize + 1;
  return `${first}–${first + view.rows.length - 1} of ${view.matches}`;
}

/** How many pages the matching records fill: at least one. */
export function pageCount(view: Pick<RecordsView, "pageSize" | "matches">): number {
  return Math.max(1, Math.ceil(view.matches / view.pageSize));
}

export function formatTime(value: string | null): string {
  if (!value) return "";
  return new Date(value).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
}

const PARTY_LABELS: Record<Party, string> = { reviewer: "Reviewer", builder: "Builder" };
const ABOUT_LABELS: Record<About, string> = { finding: "Finding", question: "Question", escalation: "Escalation" };

/** An agreement's Outcome: who raised the point and what it was, since the Kind column already says "Agreement". */
export function agreementOutcome(party: Party | null, about: About | null): string {
  if (party && about) return `${PARTY_LABELS[party]}'s ${about}`;
  if (party) return PARTY_LABELS[party];
  if (about) return ABOUT_LABELS[about];
  return "Not labelled";
}

export function outcome(row: RecordRow): { label: string; status: StatusBadgeVariant } {
  if (row.kind === "agreement") return { label: agreementOutcome(row.party, row.about), status: "info" };
  if (row.kind === "audit") {
    if (row.state !== "ruled") return { label: "Audit pending", status: "pending" };
    if (!row.flagged || row.flagged.length === 0) return { label: "Nothing flagged", status: "ok" };
    return { label: `Flagged ${row.flagged.join(", ")}`, status: "warning" };
  }
  switch (row.state) {
    case "proposed":
      return { label: `Waiting for a verdict (proposal ${row.proposal ?? "?"})`, status: "pending" };
    case "decided":
      return { label: `Decided: Option ${row.option ?? "?"}`, status: "ok" };
    case "rejected":
      return { label: `Rejected proposal ${row.proposal ?? "?"}`, status: "warning" };
    case "reserved":
      return { label: `Reserved for a person${row.category ? `: ${row.category}` : ""}`, status: "warning" };
    case "exhausted":
      return { label: "Proposals used up", status: "warning" };
    case "developer":
      return { label: "With a person", status: "warning" };
    case "answered":
      return { label: "Answered by a person", status: "info" };
    case "overruled":
      return { label: `Overruled (was Option ${row.option ?? "?"})`, status: "error" };
    default:
      return { label: "No state", status: "pending" };
  }
}

export function stepLabel(entry: ExchangeEntry): string | null {
  switch (entry.step) {
    case "proposal":
      return `Proposal ${entry.proposal ?? "?"}`;
    case "verdict":
      if (entry.verdict === "decided") return `Verdict: Option ${entry.option ?? "?"}`;
      if (entry.verdict === "reserved") return `Verdict: reserved${entry.category ? ` (${entry.category})` : ""}`;
      return `Verdict: ${entry.verdict ?? "?"}`;
    case "progress":
      return `Progress on proposal ${entry.proposal ?? "?"}`;
    case "developer":
      return "Put to a person";
    case "answered":
      return "A person answered";
    case "overruled":
      return "A person overruled";
    case "audit-verdict":
      return `Audit result: ${entry.flagged && entry.flagged.length > 0 ? `flagged ${entry.flagged.join(", ")}` : "nothing flagged"}`;
    case "agreement":
      return `Agreement${entry.party ? ` with the ${entry.party}` : ""}${entry.about ? ` (${entry.about})` : ""}`;
    default:
      return null;
  }
}

/**
 * The exchange as the record page lists it: newest first, ending with the
 * issue description. `entries` is in the worker's order, oldest first. The
 * comment the Analysis panel shows is left out unless the page is focused on it.
 */
export function exchangeNewestFirst(entries: readonly ExchangeEntry[], analysisPanelCommentId: string | null): ExchangeEntry[] {
  return entries.filter((entry) => entry.id !== analysisPanelCommentId || entry.focus).reverse();
}

export function reviewBadge(status: ReviewStatus): { label: string; status: StatusBadgeVariant } {
  switch (status.state) {
    case "approved":
      return { label: "Approved", status: "ok" };
    case "flagged":
      return { label: "Flagged", status: "error" };
    case "changed":
      return { label: "Changed since review", status: "warning" };
    default:
      return { label: "Not reviewed", status: "pending" };
  }
}

const ISSUE_STATUS_VARIANTS: Record<string, StatusBadgeVariant> = {
  backlog: "pending",
  todo: "warning",
  in_progress: "info",
  in_review: "info",
  done: "ok",
  blocked: "error",
  cancelled: "pending",
};

export function issueStatusBadge(issueStatus: string): { label: string; status: StatusBadgeVariant } {
  const text = issueStatus.replace(/_/g, " ");
  return {
    label: text.charAt(0).toUpperCase() + text.slice(1),
    status: ISSUE_STATUS_VARIANTS[issueStatus] ?? "pending",
  };
}

export function snapshotLabel(snapshot: RecordSnapshot): string {
  const parts = [snapshot.recordState ?? "no state"];
  if (snapshot.recordOption) parts.push(`Option ${snapshot.recordOption}`);
  if (snapshot.recordProposal !== null) parts.push(`proposal ${snapshot.recordProposal}`);
  return parts.join(", ");
}

/** How often the record page reloads while an analysis of the record runs and the worker's stream isn't connected. */
export const ANALYSIS_REFRESH_MS = 10_000;

/** The record page reloads on its own timer only while an analysis runs and no stream event can tell it the analysis ended. */
export function pollWhileRunning(running: boolean, streamConnected: boolean): boolean {
  return running && !streamConnected;
}

/** Whether a stream event from the worker is about the record the page shows. */
export function streamEventConcernsRecord(event: AnalysisStreamEvent | null, issueId: string | null): boolean {
  return event !== null && issueId !== null && event.issueId === issueId;
}

export function originLabel(origin: AnalysisOrigin): string {
  return origin === "automatic" ? "Automatic" : "Requested by a board user";
}

export function analysisBadgeLabel(badge: AnalysisBadge): { label: string; status: StatusBadgeVariant } {
  return badge === "current" ? { label: "Analysis", status: "info" } : { label: "Analysis (superseded)", status: "pending" };
}

/**
 * The text of a failed plugin action. The host's bridge rejects with a plain
 * `PluginBridgeError` object (`{ code, message, details? }`), not an `Error`.
 */
export function failureText(cause: unknown): string {
  if (cause instanceof Error) return cause.message;
  if (typeof cause === "object" && cause !== null && "message" in cause && typeof cause.message === "string") {
    return cause.message;
  }
  return typeof cause === "string" ? cause : "The action failed without a message";
}

export function analysisFailureText(analysis: Pick<DecisionAnalysis, "status" | "error" | "origin">): string {
  const what = analysis.status === "interrupted" ? "was interrupted" : "failed";
  const which = analysis.origin === "automatic" ? "last automatic analysis" : "last analysis";
  return `The ${which} ${what}: ${analysis.error ?? "no reason recorded"}`;
}

export const TERMINAL_COMMAND_NOTE =
  "Opens a copy of this conversation in the Claude CLI, with your own login, model and permissions. What you ask there doesn't appear here, and the conversation here doesn't change.";

/** Why the Ask button is off for the text typed so far; null when the text can be sent. */
export function questionBlocker(text: string): string | null {
  const length = text.trim().length;
  if (length === 0) return "Write a question first.";
  if (length > QUESTION_MAX_LENGTH) return `A question is at most ${QUESTION_MAX_LENGTH} characters; this one is ${length}.`;
  return null;
}

export function questionFailureText(question: Pick<AnalysisQuestion, "status" | "error">): string {
  const what = question.status === "interrupted" ? "was interrupted" : "failed";
  return `This question ${what}: ${question.error ?? "no reason recorded"}`;
}

/** The analysis whose comment this is, for an earlier analysis's thread and terminal command under its comment. */
export function analysisOfComment(analyses: readonly DecisionAnalysis[], commentId: string): DecisionAnalysis | null {
  return analyses.find((analysis) => analysis.commentId === commentId) ?? null;
}
