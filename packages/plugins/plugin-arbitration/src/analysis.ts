import type { Agent, IssueComment, PluginDatabaseClient } from "@paperclipai/plugin-sdk";
import { oneOf, type DecisionState } from "./contract.js";
import { iso, snapshotMatches, type ExchangeEntry, type RecordRow, type RecordSnapshot } from "./records.js";

export const ANALYSIS_STATUSES = ["running", "done", "failed", "interrupted"] as const;
export type AnalysisStatus = (typeof ANALYSIS_STATUSES)[number];
/** Who started an analysis: a board user's click, or the plugin when the decision's state changed. */
export const ANALYSIS_ORIGINS = ["click", "automatic"] as const;
export type AnalysisOrigin = (typeof ANALYSIS_ORIGINS)[number];
export const ANALYSIS_ACTIVITY_ACTION = "arbitration.decision_analyzed";
export const ANALYSIS_MESSAGE_MAX_CHARS = 12_000;
export const ANALYSIS_HISTORY_MAX_CHARS = 300_000;
export const ANALYSIS_LISTEN_WINDOW_MS = 30 * 60 * 1000;
export const ANALYSIS_STALE_AFTER_MS = ANALYSIS_LISTEN_WINDOW_MS + 2 * 60 * 1000;
/**
 * Who acts next on a decision still open, so whose next run on the issue
 * reads an analysis posted in its thread (`decision_where` in the team's
 * `handoff.py`). The Analyze dialog and the worker's refusal both name the
 * reader from this table.
 */
export const NEXT_THREAD_READER = {
  proposed: { reader: "Arbiter", step: "reviews the proposal" },
  rejected: { reader: "coordinator", step: "revises the rejected proposal" },
  reserved: { reader: "coordinator", step: "writes the developer's card" },
  exhausted: { reader: "coordinator", step: "writes the developer's card" },
  developer: { reader: "coordinator", step: "records the developer's answer" },
} as const satisfies Partial<Record<DecisionState, { reader: string; step: string }>>;
export type OpenDecisionState = keyof typeof NEXT_THREAD_READER;
export type NextThreadReader = (typeof NEXT_THREAD_READER)[OpenDecisionState];
export const OPEN_DECISION_STATES = Object.keys(NEXT_THREAD_READER) as readonly OpenDecisionState[];
/** The states whose arrival starts an automatic analysis while Automatic Analysis is on. */
export const AUTOMATIC_ANALYSIS_STATES: readonly DecisionState[] = ["decided", "answered", "overruled", "developer", "reserved", "exhausted"];
/** Paperclip stores an agent on the Paperclip Runner with this adapter type. */
export const PAPERCLIP_RUNNER_ADAPTER = "paperclip_runner";
export const REPLY_HEADINGS = ["## 1. Problem encountered", "## 2. Rejected proposals", "## 3. Approved proposal"] as const;
export const SCOPE_RETRY_DELAYS_MS: readonly number[] = [250, 500, 1000, 2000, 4000];
/** Paperclip creates every agent paused in one of these lifecycle states, then readies it moments later. */
export const ANALYST_SETUP_STATES: readonly string[] = ["preparing", "verifying"];
export const ANALYST_SETUP_WAIT_DELAYS_MS: readonly number[] = [250, 500, 1000, 2000, 4000];
export const INTERRUPTED_BY_RESTART = "The plugin's worker restarted while the analysis ran, so the analyst's reply can't reach the plugin. Analyze again.";
export const INTERRUPTED_BY_TIMEOUT = "No reply reached the plugin within Paperclip's 30-minute listening window. Analyze again.";
export const CONVERSATION_ENDED = "This conversation has ended. Analyze again to start a new one.";
export const ANALYSIS_COMMENT_HEADING = "**Decision analysis**";

export interface DecisionAnalysis extends RecordSnapshot {
  id: string;
  companyId: string;
  issueId: string;
  status: AnalysisStatus;
  agentId: string;
  sessionId: string | null;
  runId: string | null;
  commentId: string | null;
  error: string | null;
  origin: AnalysisOrigin;
  requestedByUserId: string | null;
  createdAt: string | null;
  finishedAt: string | null;
  /** When the plugin closed the analysis's agent session; null while a question can continue it. */
  conversationClosedAt: string | null;
  /** The adapter's own session id the analysis's last run left (for Claude, the conversation id). */
  adapterSessionId: string | null;
  /** The folder Paperclip ran the analysis's last run in. */
  workspaceCwd: string | null;
}

export type AnalysisBadge = "current" | "superseded";

export interface AnalysisAvailability {
  allowed: boolean;
  reason: string | null;
  /** The question the page asks before a click on a decision still open; null when it asks nothing. */
  confirmation: string | null;
}

export interface AnalystSummary {
  id: string;
  name: string;
  status: string;
}

export interface AnalysisView {
  analyses: DecisionAnalysis[];
  latest: DecisionAnalysis | null;
  running: DecisionAnalysis | null;
  lastFailure: DecisionAnalysis | null;
  outOfDate: boolean;
  badges: Record<string, AnalysisBadge>;
  analyst: AnalystSummary | null;
  availability: AnalysisAvailability;
}

export type ReplyCheck = { ok: true; synopsis: string } | { ok: false; reason: string };

export interface AnalysisFinish {
  status: Exclude<AnalysisStatus, "running">;
  runId?: string | null;
  commentId?: string | null;
  error?: string | null;
  finishedAt: string;
  adapterSessionId?: string | null;
  workspaceCwd?: string | null;
}

export interface AnalysisInterrupt {
  error: string;
  finishedAt: string;
  companyId: string | null;
  startedBefore: string | null;
}

export interface AnalysisStore {
  listForIssue(companyId: string, issueId: string): Promise<DecisionAnalysis[]>;
  startRunning(analysis: DecisionAnalysis): Promise<boolean>;
  attachRun(id: string, sessionId: string, runId: string): Promise<void>;
  finish(id: string, finish: AnalysisFinish): Promise<boolean>;
  interruptRunning(input: AnalysisInterrupt): Promise<number>;
  /** Records an analysis that isn't done as done with the comment its run posted; false when it was done already. */
  markPosted(id: string, commentId: string, finishedAt: string): Promise<boolean>;
  /** Marks every analysis of the company on this agent session as having its conversation closed. */
  closeConversation(companyId: string, sessionId: string, closedAt: string): Promise<number>;
  /** Replaces the adapter's session id and folder after a run in the analysis's conversation; null keeps the stored value. */
  updateConversation(id: string, adapterSessionId: string | null, workspaceCwd: string | null): Promise<void>;
}

export function nextThreadReader(state: string | null): NextThreadReader | null {
  return Object.hasOwn(NEXT_THREAD_READER, state ?? "") ? NEXT_THREAD_READER[state as OpenDecisionState] : null;
}

export function needsConfirmation(state: string | null): boolean {
  return nextThreadReader(state) !== null;
}

/** The Analyze dialog's question on a decision still open; null on a finished one. */
export function confirmationQuestion(state: string | null): string | null {
  const next = nextThreadReader(state);
  if (!next) return null;
  return `This decision is still open. The ${next.reader}'s next run on this issue, which ${next.step}, will read the analysis in its thread. Analyze anyway?`;
}

/** The worker's refusal of an unconfirmed click on a decision still open; null on a finished one. */
export function confirmationRefusal(state: string | null): string | null {
  const next = nextThreadReader(state);
  if (!next) return null;
  return `This decision is still open: confirm that the ${next.reader}'s next run on this issue, which ${next.step}, may read the analysis`;
}

export function isStale(analysis: Pick<DecisionAnalysis, "status" | "createdAt">, now: Date): boolean {
  if (analysis.status !== "running" || !analysis.createdAt) return false;
  return now.getTime() - new Date(analysis.createdAt).getTime() > ANALYSIS_STALE_AFTER_MS;
}

export function staleCutoff(now: Date): string {
  return new Date(now.getTime() - ANALYSIS_STALE_AFTER_MS).toISOString();
}

export function effectiveAnalysis(analysis: DecisionAnalysis, now: Date): DecisionAnalysis {
  if (!isStale(analysis, now)) return analysis;
  return { ...analysis, status: "interrupted", error: INTERRUPTED_BY_TIMEOUT };
}

export function historySize(entries: readonly ExchangeEntry[]): number {
  return entries.reduce((total, entry) => total + (entry.deleted ? 0 : entry.body.length), 0);
}

function minute(value: string | null): string {
  return value ? `${value.slice(0, 16).replace("T", " ")} UTC` : "time unknown";
}

function authorName(entry: ExchangeEntry): string {
  if (entry.authorType === "agent") return entry.authorAgentName ?? `agent ${entry.authorAgentId?.slice(0, 8) ?? ""}`.trim();
  return entry.authorType === "user" ? "a board user" : "the system";
}

function verdictText(entry: ExchangeEntry): string {
  if (entry.verdict === "decided") return `decided, Option ${entry.option ?? "?"}`;
  if (entry.verdict === "reserved") return `reserved${entry.category ? ` (${entry.category})` : ""}`;
  return entry.verdict ?? "no verdict label";
}

export function entryHeading(entry: ExchangeEntry, analysisCommentIds: ReadonlySet<string>): string {
  if (analysisCommentIds.has(entry.id)) return "Earlier analysis (leave it out)";
  if (entry.source === "description") return "Proposal 1 (the issue's description)";
  const proposal = entry.proposal ?? "?";
  switch (entry.step) {
    case "proposal":
      return `Proposal ${proposal}`;
    case "verdict":
      return `Verdict on proposal ${proposal}: ${verdictText(entry)}`;
    case "progress":
      return `Arbiter progress on proposal ${proposal}`;
    case "developer":
      return `Put to the developer (proposal ${proposal})`;
    case "answered":
      return `Developer's answer (proposal ${proposal})`;
    case "overruled":
      return `Developer overruled the verdict (proposal ${proposal})`;
    case null:
      return "Comment (no step label)";
    default:
      return `Comment (step ${entry.step})`;
  }
}

export function exchangeIndex(entries: readonly ExchangeEntry[], analysisCommentIds: ReadonlySet<string>): string[] {
  return entries
    .filter((entry) => !entry.deleted)
    .map((entry) => {
      const id = entry.source === "description" ? "description" : entry.id;
      return `- ${id}: ${entryHeading(entry, analysisCommentIds)} (${minute(entry.at)}, ${authorName(entry)})`;
    });
}

export function buildAnalysisMessage(
  record: RecordRow,
  entries: readonly ExchangeEntry[],
  analysisCommentIds: ReadonlySet<string>,
): string {
  const lines = [
    "Analyze this Arbitration decision and reply with the synopsis your instructions describe.",
    "",
    "## Decision",
    `- Issue: ${record.identifier ?? "(no identifier)"} (id ${record.issueId})`,
    `- Title: ${record.title}`,
    `- State: ${record.state ?? "no state label"}`,
    `- Latest proposal: ${record.proposal ?? "unknown"}`,
    `- Chosen option: ${record.option ?? "none"}`,
    `- Subject items: ${record.subject.join(", ") || "none"}`,
    "",
    "## Read the full text",
    `- The description (proposal 1): GET /api/issues/${record.issueId}`,
    `- Every comment, oldest first: GET /api/issues/${record.issueId}/comments?order=asc`,
    "- Match each comment to the index below by its id, and leave out the comments the index marks as an earlier analysis.",
    "",
    "## Exchange, oldest first",
    ...exchangeIndex(entries, analysisCommentIds),
  ];
  const message = lines.join("\n");
  if (message.length > ANALYSIS_MESSAGE_MAX_CHARS) {
    throw new Error(
      `This decision's index is ${message.length} characters, over the ${ANALYSIS_MESSAGE_MAX_CHARS} Paperclip passes to an agent: it has too many entries to analyze in one run`,
    );
  }
  return message;
}

function headingLine(lines: readonly string[], heading: string, from: number): number {
  for (let index = from; index < lines.length; index += 1) {
    if (lines[index].trimEnd().startsWith(heading)) return index;
  }
  return -1;
}

export function checkReply(text: string | null): ReplyCheck {
  const reply = (text ?? "").trim();
  if (!reply) {
    return { ok: false, reason: "The analyst's run ended without a reply Paperclip passes back as its final message, so nothing was posted." };
  }
  const lines = reply.split(/\r?\n/);
  let from = 0;
  let first = -1;
  for (const heading of REPLY_HEADINGS) {
    const at = headingLine(lines, heading, from);
    if (at < 0) {
      return { ok: false, reason: `The analyst's reply has no "${heading}" heading where the synopsis needs one, so nothing was posted.` };
    }
    if (first < 0) first = at;
    from = at + 1;
  }
  return { ok: true, synopsis: lines.slice(first).join("\n").trim() };
}

const AGENT_MENTION_LINK = /\[([^\]]*)\]\(agent:\/\/[^)]*\)/gi;
const BARE_AGENT_ADDRESS = /agent:\/\/[^\s)\]]*/gi;

export function stripAgentMentions(text: string): string {
  return text.replace(AGENT_MENTION_LINK, (_link, label: string) => label.replace(/^@/, "")).replace(BARE_AGENT_ADDRESS, "");
}

export function snapshotText(snapshot: RecordSnapshot): string {
  const option = snapshot.recordOption;
  switch (snapshot.recordState) {
    case "decided":
      return `decided, Option ${option ?? "?"}`;
    case "overruled":
      return `overruled, was Option ${option ?? "?"}`;
    case null:
      return "no state";
    default:
      return snapshot.recordState;
  }
}

export function originText(origin: AnalysisOrigin): string {
  return origin === "automatic" ? "started automatically when the decision reached this state" : "requested by a board user";
}

/** The comment's first line, which `analysisCommentBody` writes, names the run that wrote it. */
export function postedAnalysisComment(
  analysis: Pick<DecisionAnalysis, "status" | "agentId" | "runId">,
  comments: readonly IssueComment[],
  claimedCommentIds: ReadonlySet<string>,
): IssueComment | null {
  if (analysis.status === "done" || !analysis.runId) return null;
  const runTag = `, run ${analysis.runId.slice(0, 8)}.`;
  return comments.find((comment) => {
    if (comment.deletedAt || comment.authorAgentId !== analysis.agentId || claimedCommentIds.has(comment.id)) return false;
    const firstLine = comment.body.split("\n", 1)[0].trimEnd();
    return firstLine.startsWith(`${ANALYSIS_COMMENT_HEADING} `) && firstLine.endsWith(runTag);
  }) ?? null;
}

/**
 * The done analyses whose conversations stay open needlessly: every one but
 * the newest done analysis, unless it shares that analysis's agent session.
 */
export function supersededConversations(newestFirst: readonly DecisionAnalysis[]): DecisionAnalysis[] {
  const done = newestFirst.filter((analysis) => analysis.status === "done");
  const current = done[0];
  if (!current) return [];
  return done.slice(1).filter((analysis) =>
    analysis.sessionId !== null && analysis.conversationClosedAt === null && analysis.sessionId !== current.sessionId);
}

export function analysisCommentBody(input: {
  snapshot: RecordSnapshot;
  origin: AnalysisOrigin;
  agentName: string;
  runId: string;
  synopsis: string;
}): string {
  const proposal = input.snapshot.recordProposal;
  const subject = proposal === null ? "the decision" : `proposal ${proposal} of ${proposal}`;
  const header = `${ANALYSIS_COMMENT_HEADING} of ${subject} (${snapshotText(input.snapshot)}), ${originText(input.origin)}. ${input.agentName}, run ${input.runId.slice(0, 8)}.`;
  return `${header}\n\n${stripAgentMentions(input.synopsis)}`;
}

export function analysisBadges(newestFirst: readonly DecisionAnalysis[]): Record<string, AnalysisBadge> {
  const badges: Record<string, AnalysisBadge> = {};
  let current = true;
  for (const analysis of newestFirst) {
    if (analysis.status !== "done" || !analysis.commentId) continue;
    badges[analysis.commentId] = current ? "current" : "superseded";
    current = false;
  }
  return badges;
}

export function analysisView(
  record: Pick<RecordRow, "state" | "proposal" | "option">,
  newestFirst: readonly DecisionAnalysis[],
  analyst: AnalystSummary | null,
  refusal: string | null,
  now: Date,
): AnalysisView {
  const analyses = newestFirst.map((analysis) => effectiveAnalysis(analysis, now));
  const latest = analyses.find((analysis) => analysis.status === "done") ?? null;
  const running = analyses.find((analysis) => analysis.status === "running") ?? null;
  const newest = analyses[0] ?? null;
  const lastFailure = newest && (newest.status === "failed" || newest.status === "interrupted") ? newest : null;
  const reason = refusal ?? (running ? "An analysis of this decision is running." : null);
  return {
    analyses,
    latest,
    running,
    lastFailure,
    outOfDate: latest !== null && !snapshotMatches(latest, record),
    badges: analysisBadges(analyses),
    analyst,
    availability: { allowed: reason === null, reason, confirmation: confirmationQuestion(record.state) },
  };
}

export function isScopeDenied(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /invocation scope/i.test(message);
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function withScopeRetry<T>(
  call: () => Promise<T>,
  delaysMs: readonly number[] = SCOPE_RETRY_DELAYS_MS,
  sleep: (ms: number) => Promise<void> = delay,
): Promise<T> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await call();
    } catch (error) {
      if (!isScopeDenied(error) || attempt >= delaysMs.length) throw error;
      await sleep(delaysMs[attempt]);
    }
  }
}

export function analystInSetup(agent: { lifecycleState?: string | null }): boolean {
  return typeof agent.lifecycleState === "string" && ANALYST_SETUP_STATES.includes(agent.lifecycleState);
}

function boardCommand(agentId: string, payload: Record<string, unknown>): string {
  return `paperclipai agent update ${agentId} --payload-json '${JSON.stringify(payload)}'`;
}

/**
 * Why the analyst can't take an analysis on its current runner or engine, with
 * the board commands that fix it, or null when it can. Every analysis run has
 * no issue, which the Paperclip Runner refuses; a `claude_local` analyst on any
 * engine but `cli` runs the Claude Code bundled with Paperclip instead of the
 * one installed on the server.
 */
export function analystLaneRefusal(agent: Pick<Agent, "id" | "name" | "adapterType" | "adapterConfig">): string | null {
  const engineFix = boardCommand(agent.id, { adapterConfig: { engine: "cli" } });
  if (agent.adapterType === PAPERCLIP_RUNNER_ADAPTER) {
    return `${agent.name} runs on the Paperclip Runner, which refuses a run with no issue, and an analysis run has none. A board user can move it to the legacy runner and the CLI engine with two commands: ${boardCommand(agent.id, { runner: "legacy" })}, then ${engineFix}.`;
  }
  if (agent.adapterType !== "claude_local") return null;
  const engine = typeof agent.adapterConfig?.engine === "string" ? agent.adapterConfig.engine.trim().toLowerCase() : "";
  if (engine === "cli") return null;
  return `${agent.name} would run on Claude Code's ACP engine, which uses the Claude Code bundled with Paperclip instead of the one installed on the server, and the bundled one has been too old for the analyst's model. A board user can switch it to the CLI engine: ${engineFix}.`;
}

export type AutomaticAnalysisCheck = "not-a-listed-state" | "running" | "already-analyzed" | "due";

/**
 * Whether the decision's current state calls for an automatic analysis: its
 * state is one of AUTOMATIC_ANALYSIS_STATES, no analysis of it runs, and the
 * newest analysis (of any origin and outcome) was not of this same state,
 * proposal and option. Pass the analyses with stale running ones already
 * resolved (`effectiveAnalysis`).
 */
export function automaticAnalysisCheck(
  record: Pick<RecordRow, "state" | "proposal" | "option">,
  newestFirst: readonly DecisionAnalysis[],
): AutomaticAnalysisCheck {
  if (!(AUTOMATIC_ANALYSIS_STATES as readonly string[]).includes(record.state ?? "")) return "not-a-listed-state";
  if (newestFirst.some((analysis) => analysis.status === "running")) return "running";
  const newest = newestFirst[0];
  return newest && snapshotMatches(newest, record) ? "already-analyzed" : "due";
}

/**
 * Reads the analyst again after each delay while Paperclip is still setting it
 * up. Returns the first reading out of setup, or the last reading when the
 * delays run out (null when the analyst is gone).
 */
export async function waitForAnalystSetup<T extends { lifecycleState?: string | null }>(
  agent: T,
  read: () => Promise<T | null>,
  delaysMs: readonly number[] = ANALYST_SETUP_WAIT_DELAYS_MS,
  sleep: (ms: number) => Promise<void> = delay,
): Promise<T | null> {
  let current: T | null = agent;
  for (const ms of delaysMs) {
    if (current === null || !analystInSetup(current)) return current;
    await sleep(ms);
    current = await read();
  }
  return current;
}

interface AnalysisDbRow {
  id: string;
  company_id: string;
  issue_id: string;
  record_state: string | null;
  record_proposal: number | null;
  record_option: string | null;
  status: string;
  agent_id: string;
  session_id: string | null;
  run_id: string | null;
  comment_id: string | null;
  error: string | null;
  origin: string;
  requested_by_user_id: string | null;
  created_at: string | Date | null;
  finished_at: string | Date | null;
  conversation_closed_at: string | Date | null;
  adapter_session_id: string | null;
  workspace_cwd: string | null;
}

const ANALYSIS_COLUMNS = "id, company_id, issue_id, record_state, record_proposal, record_option, status, agent_id, session_id, run_id, comment_id, error, origin, requested_by_user_id, created_at, finished_at, conversation_closed_at, adapter_session_id, workspace_cwd";

function fromDbRow(row: AnalysisDbRow): DecisionAnalysis {
  return {
    id: row.id,
    companyId: row.company_id,
    issueId: row.issue_id,
    recordState: row.record_state,
    recordProposal: row.record_proposal === null ? null : Number(row.record_proposal),
    recordOption: row.record_option,
    status: oneOf(ANALYSIS_STATUSES, row.status) ?? "failed",
    agentId: row.agent_id,
    sessionId: row.session_id,
    runId: row.run_id,
    commentId: row.comment_id,
    error: row.error,
    origin: oneOf(ANALYSIS_ORIGINS, row.origin) ?? "click",
    requestedByUserId: row.requested_by_user_id,
    createdAt: iso(row.created_at),
    finishedAt: iso(row.finished_at),
    conversationClosedAt: iso(row.conversation_closed_at),
    adapterSessionId: row.adapter_session_id,
    workspaceCwd: row.workspace_cwd,
  };
}

export function sqlAnalysisStore(db: PluginDatabaseClient): AnalysisStore {
  const table = `${db.namespace}.decision_analyses`;
  return {
    async listForIssue(companyId, issueId) {
      const rows = await db.query<AnalysisDbRow>(
        `SELECT ${ANALYSIS_COLUMNS} FROM ${table} WHERE company_id = $1 AND issue_id = $2 ORDER BY created_at DESC, id DESC`,
        [companyId, issueId],
      );
      return rows.map(fromDbRow);
    },
    async startRunning(analysis) {
      const result = await db.execute(
        `INSERT INTO ${table} (${ANALYSIS_COLUMNS}) SELECT $1::uuid, $2::uuid, $3::uuid, $4::text, $5::integer, $6::text, 'running', $7::uuid, NULL, NULL, NULL, NULL, $8::text, $9::text, $10::timestamptz, NULL, NULL, NULL, NULL WHERE NOT EXISTS (SELECT 1 FROM ${table} WHERE issue_id = $3::uuid AND status = 'running')`,
        [
          analysis.id,
          analysis.companyId,
          analysis.issueId,
          analysis.recordState,
          analysis.recordProposal,
          analysis.recordOption,
          analysis.agentId,
          analysis.origin,
          analysis.requestedByUserId,
          analysis.createdAt,
        ],
      );
      return result.rowCount === 1;
    },
    async attachRun(id, sessionId, runId) {
      await db.execute(`UPDATE ${table} SET session_id = $2, run_id = $3 WHERE id = $1`, [id, sessionId, runId]);
    },
    async finish(id, finish) {
      const result = await db.execute(
        `UPDATE ${table} SET status = $2, run_id = COALESCE($3::uuid, run_id), comment_id = $4::uuid, error = $5, finished_at = $6::timestamptz, adapter_session_id = COALESCE($7::text, adapter_session_id), workspace_cwd = COALESCE($8::text, workspace_cwd) WHERE id = $1 AND status = 'running'`,
        [
          id,
          finish.status,
          finish.runId ?? null,
          finish.commentId ?? null,
          finish.error ?? null,
          finish.finishedAt,
          finish.adapterSessionId ?? null,
          finish.workspaceCwd ?? null,
        ],
      );
      return result.rowCount === 1;
    },
    async interruptRunning(input) {
      const result = await db.execute(
        `UPDATE ${table} SET status = 'interrupted', error = $1, finished_at = $2::timestamptz WHERE status = 'running' AND ($3::uuid IS NULL OR company_id = $3::uuid) AND created_at < COALESCE($4::timestamptz, 'infinity'::timestamptz)`,
        [input.error, input.finishedAt, input.companyId, input.startedBefore],
      );
      return result.rowCount;
    },
    async markPosted(id, commentId, finishedAt) {
      const result = await db.execute(
        `UPDATE ${table} SET status = 'done', comment_id = $2::uuid, error = NULL, finished_at = $3::timestamptz WHERE id = $1 AND status <> 'done'`,
        [id, commentId, finishedAt],
      );
      return result.rowCount === 1;
    },
    async closeConversation(companyId, sessionId, closedAt) {
      const result = await db.execute(
        `UPDATE ${table} SET conversation_closed_at = $3::timestamptz WHERE company_id = $1 AND session_id = $2::uuid AND conversation_closed_at IS NULL`,
        [companyId, sessionId, closedAt],
      );
      return result.rowCount;
    },
    async updateConversation(id, adapterSessionId, workspaceCwd) {
      await db.execute(
        `UPDATE ${table} SET adapter_session_id = COALESCE($2::text, adapter_session_id), workspace_cwd = COALESCE($3::text, workspace_cwd) WHERE id = $1`,
        [id, adapterSessionId, workspaceCwd],
      );
    },
  };
}
