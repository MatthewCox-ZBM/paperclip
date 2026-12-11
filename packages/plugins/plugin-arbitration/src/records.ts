import type { Agent, Issue, IssueComment } from "@paperclipai/plugin-sdk";
import {
  ABOUTS,
  AGREEMENT_ID_LENGTH,
  AUDIT_STATES,
  COMMENT_LABEL,
  DECISION_STATES,
  ISSUE_LABEL,
  PARTIES,
  RECORD_KINDS,
  STEPS,
  VERDICTS,
  listValue,
  oneOf,
  positiveInt,
  type About,
  type AuditState,
  type DecisionState,
  type Party,
  type RecordKind,
  type Step,
  type Verdict,
} from "./contract.js";

export interface RecordRow {
  id: string;
  kind: RecordKind;
  issueId: string;
  identifier: string | null;
  title: string;
  issueStatus: string;
  assigneeAgentId: string | null;
  assigneeUserId: string | null;
  projectId: string | null;
  subject: string[];
  subjectIssue: string | null;
  state: DecisionState | AuditState | null;
  proposal: number | null;
  option: string | null;
  category: string | null;
  flagged: string[] | null;
  commentPrefix: string | null;
  commentId: string | null;
  party: Party | null;
  about: About | null;
  at: string | null;
}

export interface AgentSummary {
  id: string;
  name: string;
  role: string;
  title: string | null;
}

export interface ExchangeEntry {
  id: string;
  source: "description" | "comment";
  at: string | null;
  authorType: "agent" | "user" | "system";
  authorAgentId: string | null;
  authorAgentName: string | null;
  authorUserId: string | null;
  runId: string | null;
  step: Step | null;
  proposal: number | null;
  verdict: Verdict | null;
  option: string | null;
  category: string | null;
  flagged: string[] | null;
  party: Party | null;
  about: About | null;
  body: string;
  deleted: boolean;
  focus: boolean;
}

/** The comment fields an agreement's row reads: the comment holding the agreement, without its body. */
export type AgreementComment = Pick<IssueComment, "id" | "createdAt" | "deletedAt" | "kvLabels">;

/**
 * The `kvLabel` filter that lists only the issues holding a record: their
 * `arbitration.kind` label names a record kind.
 */
export const RECORD_ISSUE_FILTER = `${ISSUE_LABEL.kind}=${RECORD_KINDS.join("|")}`;

/** The most rows one page of the Arbitration page's list holds. */
export const RECORDS_PAGE_SIZE = 50;

export type ProjectFilter = { kind: "all" } | { kind: "none" } | { kind: "project"; projectId: string };
/** The Arbitration page's Kind filter, which `paperclipai arbitration latest --kind` also applies. */
export const KIND_FILTERS = ["all", ...RECORD_KINDS] as const;
export type KindFilter = (typeof KIND_FILTERS)[number];
/** Every state a record's `arbitration.state` label may hold: a decision's or an audit's. */
export const RECORD_STATES = [...DECISION_STATES, ...AUDIT_STATES] as const;
export type RecordState = (typeof RECORD_STATES)[number];

/** A record's state, latest proposal and chosen option as a review or an analysis saw them. */
export interface RecordSnapshot {
  recordState: string | null;
  recordProposal: number | null;
  recordOption: string | null;
}

export function recordSnapshot(row: Pick<RecordRow, "state" | "proposal" | "option">): RecordSnapshot {
  return { recordState: row.state, recordProposal: row.proposal, recordOption: row.option };
}

export function snapshotMatches(snapshot: RecordSnapshot, row: Pick<RecordRow, "state" | "proposal" | "option">): boolean {
  return snapshot.recordState === row.state && snapshot.recordProposal === row.proposal && snapshot.recordOption === row.option;
}

export function iso(value: Date | string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

export function recordKind(issue: Pick<Issue, "kvLabels">): RecordKind | null {
  return oneOf(RECORD_KINDS, issue.kvLabels?.[ISSUE_LABEL.kind]);
}

export function flaggedValue(value: string | undefined): string[] | null {
  if (value === undefined) return null;
  return value === "none" ? [] : listValue(value);
}

export function agreementPrefixes(issue: Pick<Issue, "kvLabels">): string[] {
  return listValue(issue.kvLabels?.[ISSUE_LABEL.agreements]).filter(
    (prefix) => prefix.length === AGREEMENT_ID_LENGTH,
  );
}

function issueState(kind: RecordKind, value: string | undefined): DecisionState | AuditState | null {
  if (kind === "decision") return oneOf(DECISION_STATES, value);
  if (kind === "audit") return oneOf(AUDIT_STATES, value);
  return null;
}

function holderBase(issue: Issue, kind: RecordKind): Omit<RecordRow, "id" | "commentPrefix" | "commentId" | "party" | "about" | "at"> {
  const labels = issue.kvLabels ?? {};
  return {
    kind,
    issueId: issue.id,
    identifier: issue.identifier ?? null,
    title: issue.title,
    issueStatus: issue.status,
    assigneeAgentId: issue.assigneeAgentId ?? null,
    assigneeUserId: issue.assigneeUserId ?? null,
    projectId: labels[ISSUE_LABEL.project] ?? null,
    subject: listValue(labels[ISSUE_LABEL.subject]),
    subjectIssue: labels[ISSUE_LABEL.subjectIssue] ?? null,
    state: issueState(kind, labels[ISSUE_LABEL.state]),
    proposal: kind === "decision" ? positiveInt(labels[ISSUE_LABEL.proposal]) : null,
    option: kind === "decision" ? labels[ISSUE_LABEL.option] ?? null : null,
    category: kind === "decision" ? labels[ISSUE_LABEL.category] ?? null : null,
    flagged: kind === "audit" ? flaggedValue(labels[ISSUE_LABEL.flagged]) : null,
  };
}

export function findComment<T extends Pick<IssueComment, "id" | "deletedAt">>(comments: readonly T[], prefix: string): T | null {
  const matches = comments.filter((comment) => comment.id.startsWith(prefix) && !comment.deletedAt);
  return matches.length === 1 ? matches[0] : null;
}

export function holderRecords(issue: Issue, comments: readonly AgreementComment[] | null): RecordRow[] {
  const kind = recordKind(issue);
  if (!kind) return [];
  const base = holderBase(issue, kind);
  if (kind !== "agreement") {
    return [{ ...base, id: issue.id, commentPrefix: null, commentId: null, party: null, about: null, at: iso(issue.updatedAt) }];
  }
  return agreementPrefixes(issue).map((prefix) => {
    const comment = comments ? findComment(comments, prefix) : null;
    const labels = comment?.kvLabels ?? {};
    return {
      ...base,
      id: `${issue.id}:${prefix}`,
      commentPrefix: prefix,
      commentId: comment?.id ?? null,
      party: oneOf(PARTIES, labels[COMMENT_LABEL.party]),
      about: oneOf(ABOUTS, labels[COMMENT_LABEL.about]),
      at: iso(comment?.createdAt ?? null),
    };
  });
}

export function matchesProject(row: Pick<RecordRow, "projectId">, filter: ProjectFilter): boolean {
  if (filter.kind === "all") return true;
  if (filter.kind === "none") return row.projectId === null;
  return row.projectId === filter.projectId;
}

export function matchesKindFilter(row: Pick<RecordRow, "kind">, filter: KindFilter): boolean {
  return filter === "all" || row.kind === filter;
}

/** Newest first: a decision's or audit's issue by its last update, an agreement by its comment's time. */
export function sortRows(rows: RecordRow[]): RecordRow[] {
  return [...rows].sort((a, b) => (b.at ?? "").localeCompare(a.at ?? "") || a.id.localeCompare(b.id));
}

/**
 * One page of rows, counted from 1. A page past the last gives the last page,
 * so a list that shrank since the link was made still shows rows.
 */
export function pageOf<T>(rows: readonly T[], page: number, size = RECORDS_PAGE_SIZE): { rows: T[]; page: number } {
  const last = Math.max(1, Math.ceil(rows.length / size));
  const shown = Math.min(Math.max(1, page), last);
  return { rows: rows.slice((shown - 1) * size, shown * size), page: shown };
}

export function agentSummaries(agents: Agent[]): Map<string, AgentSummary> {
  return new Map(agents.map((agent) => [agent.id, { id: agent.id, name: agent.name, role: agent.role, title: agent.title ?? null }]));
}

function commentStepFields(labels: Record<string, string>) {
  return {
    step: oneOf(STEPS, labels[COMMENT_LABEL.step]),
    proposal: positiveInt(labels[COMMENT_LABEL.proposal]),
    verdict: oneOf(VERDICTS, labels[COMMENT_LABEL.verdict]),
    option: labels[COMMENT_LABEL.option] ?? null,
    category: labels[COMMENT_LABEL.category] ?? null,
    flagged: flaggedValue(labels[COMMENT_LABEL.flagged]),
    party: oneOf(PARTIES, labels[COMMENT_LABEL.party]),
    about: oneOf(ABOUTS, labels[COMMENT_LABEL.about]),
  };
}

function authorType(agentId: string | null, userId: string | null): ExchangeEntry["authorType"] {
  if (agentId) return "agent";
  if (userId) return "user";
  return "system";
}

export function exchangeEntries(
  issue: Issue,
  comments: IssueComment[],
  agents: Map<string, AgentSummary>,
  focusPrefix: string | null,
): ExchangeEntry[] {
  const kind = recordKind(issue);
  const creatorAgentId = issue.createdByAgentId ?? null;
  const description: ExchangeEntry = {
    id: `${issue.id}:description`,
    source: "description",
    at: iso(issue.createdAt),
    authorType: authorType(creatorAgentId, issue.createdByUserId ?? null),
    authorAgentId: creatorAgentId,
    authorAgentName: creatorAgentId ? agents.get(creatorAgentId)?.name ?? null : null,
    authorUserId: issue.createdByUserId ?? null,
    runId: null,
    step: kind === "decision" ? "proposal" : null,
    proposal: kind === "decision" ? 1 : null,
    verdict: null,
    option: null,
    category: null,
    flagged: null,
    party: null,
    about: null,
    body: issue.description ?? "",
    deleted: false,
    focus: false,
  };
  const ordered = [...comments].sort(
    (a, b) => (iso(a.createdAt) ?? "").localeCompare(iso(b.createdAt) ?? "") || a.id.localeCompare(b.id),
  );
  const entries = ordered.map((comment): ExchangeEntry => {
    const agentId = comment.authorAgentId ?? null;
    const deleted = Boolean(comment.deletedAt);
    return {
      id: comment.id,
      source: "comment",
      at: iso(comment.createdAt),
      authorType: authorType(agentId, comment.authorUserId ?? null),
      authorAgentId: agentId,
      authorAgentName: agentId ? agents.get(agentId)?.name ?? null : null,
      authorUserId: comment.authorUserId ?? null,
      runId: comment.createdByRunId ?? null,
      ...commentStepFields(comment.kvLabels ?? {}),
      body: deleted ? "" : comment.body,
      deleted,
      focus: focusPrefix !== null && comment.id.startsWith(focusPrefix),
    };
  });
  return [description, ...entries];
}
