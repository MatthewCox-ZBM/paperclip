import type { PluginDatabaseClient } from "@paperclipai/plugin-sdk";
import { AGREEMENT_ID_LENGTH, oneOf, type RecordKind } from "./contract.js";
import { iso, snapshotMatches, type RecordRow, type RecordSnapshot } from "./records.js";

export const REVIEW_VERDICTS = ["approved", "flagged"] as const;
export type ReviewVerdict = (typeof REVIEW_VERDICTS)[number];
export const REVIEW_NOTE_MAX_LENGTH = 4000;
export const REVIEW_ACTIVITY_ACTION = "arbitration.decision_reviewed";

export interface DecisionReview extends RecordSnapshot {
  id: string;
  companyId: string;
  issueId: string;
  commentPrefix: string | null;
  recordKind: RecordKind;
  verdict: ReviewVerdict;
  note: string | null;
  reviewerUserId: string;
  createdAt: string | null;
}

export type ReviewState = "unreviewed" | "approved" | "flagged" | "changed";
/** The Arbitration page's Review filter, which `paperclipai arbitration latest --review` also applies. */
export const REVIEW_FILTERS = ["all", "pending", "approved", "flagged"] as const;
export type ReviewFilter = (typeof REVIEW_FILTERS)[number];
/** The Review filter the Arbitration page opens on: the records still to review. */
export const PAGE_DEFAULT_REVIEW_FILTER: ReviewFilter = "pending";

export interface ReviewStatus {
  state: ReviewState;
  latest: DecisionReview | null;
}

export interface ReviewInput {
  issueId: string;
  commentPrefix: string | null;
  verdict: ReviewVerdict;
  note: string | null;
}

export interface ReviewStore {
  listForCompany(companyId: string): Promise<DecisionReview[]>;
  listForRecord(companyId: string, issueId: string, commentPrefix: string | null): Promise<DecisionReview[]>;
  add(review: DecisionReview): Promise<void>;
}

export function recordKey(issueId: string, commentPrefix: string | null): string {
  return `${issueId}:${commentPrefix ?? ""}`;
}

export function reviewStatus(row: Pick<RecordRow, "state" | "proposal" | "option">, newestFirst: readonly DecisionReview[]): ReviewStatus {
  const latest = newestFirst[0] ?? null;
  if (!latest) return { state: "unreviewed", latest: null };
  if (!snapshotMatches(latest, row)) return { state: "changed", latest };
  return { state: latest.verdict, latest };
}

/** "pending" is a record not reviewed yet, or changed since its last review. */
export function matchesReviewFilter(state: ReviewState, filter: ReviewFilter): boolean {
  if (filter === "all") return true;
  if (filter === "pending") return state === "unreviewed" || state === "changed";
  return state === filter;
}

export function groupReviews(newestFirst: readonly DecisionReview[]): Map<string, DecisionReview[]> {
  const groups = new Map<string, DecisionReview[]>();
  for (const review of newestFirst) {
    const key = recordKey(review.issueId, review.commentPrefix);
    const group = groups.get(key);
    if (group) group.push(review);
    else groups.set(key, [review]);
  }
  return groups;
}

export function parseReviewInput(params: Record<string, unknown>): ReviewInput {
  const issueId = typeof params.issueId === "string" ? params.issueId.trim() : "";
  if (!issueId) throw new Error("issueId is required");
  const comment = params.comment;
  if (comment !== undefined && comment !== null && comment !== "" && (typeof comment !== "string" || comment.length !== AGREEMENT_ID_LENGTH)) {
    throw new Error(`comment must be the first ${AGREEMENT_ID_LENGTH} characters of a comment id`);
  }
  const verdict = oneOf(REVIEW_VERDICTS, typeof params.verdict === "string" ? params.verdict : undefined);
  if (!verdict) throw new Error(`verdict must be one of: ${REVIEW_VERDICTS.join(", ")}`);
  const rawNote = params.note;
  if (rawNote !== undefined && rawNote !== null && typeof rawNote !== "string") throw new Error("note must be text");
  const note = typeof rawNote === "string" && rawNote.trim().length > 0 ? rawNote.trim() : null;
  if (note && note.length > REVIEW_NOTE_MAX_LENGTH) throw new Error(`note must be at most ${REVIEW_NOTE_MAX_LENGTH} characters`);
  return { issueId, commentPrefix: typeof comment === "string" && comment ? comment : null, verdict, note };
}

interface ReviewDbRow {
  id: string;
  company_id: string;
  issue_id: string;
  comment_prefix: string;
  record_kind: RecordKind;
  record_state: string | null;
  record_proposal: number | null;
  record_option: string | null;
  verdict: ReviewVerdict;
  note: string | null;
  reviewer_user_id: string;
  created_at: string | Date | null;
}

const REVIEW_COLUMNS = "id, company_id, issue_id, comment_prefix, record_kind, record_state, record_proposal, record_option, verdict, note, reviewer_user_id, created_at";

function fromDbRow(row: ReviewDbRow): DecisionReview {
  return {
    id: row.id,
    companyId: row.company_id,
    issueId: row.issue_id,
    commentPrefix: row.comment_prefix ? row.comment_prefix : null,
    recordKind: row.record_kind,
    recordState: row.record_state,
    recordProposal: row.record_proposal === null ? null : Number(row.record_proposal),
    recordOption: row.record_option,
    verdict: row.verdict,
    note: row.note,
    reviewerUserId: row.reviewer_user_id,
    createdAt: iso(row.created_at),
  };
}

export function sqlReviewStore(db: PluginDatabaseClient): ReviewStore {
  const table = `${db.namespace}.decision_reviews`;
  return {
    async listForCompany(companyId) {
      const rows = await db.query<ReviewDbRow>(
        `SELECT ${REVIEW_COLUMNS} FROM ${table} WHERE company_id = $1 ORDER BY created_at DESC, id DESC`,
        [companyId],
      );
      return rows.map(fromDbRow);
    },
    async listForRecord(companyId, issueId, commentPrefix) {
      const rows = await db.query<ReviewDbRow>(
        `SELECT ${REVIEW_COLUMNS} FROM ${table} WHERE company_id = $1 AND issue_id = $2 AND comment_prefix = $3 ORDER BY created_at DESC, id DESC`,
        [companyId, issueId, commentPrefix ?? ""],
      );
      return rows.map(fromDbRow);
    },
    async add(review) {
      await db.execute(
        `INSERT INTO ${table} (id, company_id, issue_id, comment_prefix, record_kind, record_state, record_proposal, record_option, verdict, note, reviewer_user_id, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
        [
          review.id,
          review.companyId,
          review.issueId,
          review.commentPrefix ?? "",
          review.recordKind,
          review.recordState,
          review.recordProposal,
          review.recordOption,
          review.verdict,
          review.note,
          review.reviewerUserId,
          review.createdAt,
        ],
      );
    },
  };
}
