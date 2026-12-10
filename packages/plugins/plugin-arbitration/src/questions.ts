import type { Agent, IssueComment, PluginDatabaseClient } from "@paperclipai/plugin-sdk";
import {
  ANALYSIS_MESSAGE_MAX_CHARS,
  ANALYSIS_STALE_AFTER_MS,
  ANALYSIS_STATUSES,
  CONVERSATION_ENDED,
  snapshotText,
  stripAgentMentions,
  type AnalysisStatus,
  type DecisionAnalysis,
} from "./analysis.js";
import { oneOf } from "./contract.js";
import { iso, snapshotMatches, type RecordRow } from "./records.js";

export const QUESTION_MAX_LENGTH = 4000;
export const QUESTION_ACTIVITY_ACTION = "arbitration.decision_question_answered";
export const CONVERSATION_ENDED_ACTIVITY_ACTION = "arbitration.analysis_conversation_ended";
export const QUESTION_INTERRUPTED_BY_RESTART = "The plugin's worker restarted while the analyst answered, so its answer can't reach the plugin. Ask again.";
export const QUESTION_INTERRUPTED_BY_TIMEOUT = "No answer reached the plugin within Paperclip's 30-minute listening window. Ask again.";
export const QUESTION_RUNNING = "A question about this decision is running.";
export const NOT_NEWEST_ANALYSIS = "Questions continue the newest analysis's conversation: ask on that analysis.";
/** The answering rules every question message carries, also in the analyst's instructions under "Questions". */
export const ANSWERING_RULES = [
  "Answer from the decision's issue and comments, your analysis, and the Paperclip issues and documents they link to, read through Paperclip's API. Read no files on disk.",
  "Keep what the record says apart from what you infer: cite the comment or proposal behind each fact, and name the assumptions an answer rests on.",
  "When the record doesn't answer the question, say so. Never guess.",
  "Change nothing: no comment, update, assignment, wake, file or command that changes anything.",
  'Reply with the answer in Markdown and nothing else. Don\'t open with a narration phrase such as "Let me" or "I\'ll": Paperclip then returns no reply.',
] as const;

export type QuestionStatus = AnalysisStatus;

export interface AnalysisQuestion {
  id: string;
  companyId: string;
  issueId: string;
  analysisId: string;
  question: string;
  askedByUserId: string;
  status: QuestionStatus;
  answer: string | null;
  runId: string | null;
  error: string | null;
  createdAt: string | null;
  finishedAt: string | null;
}

export interface QuestionFinish {
  status: Exclude<QuestionStatus, "running">;
  runId?: string | null;
  answer?: string | null;
  error?: string | null;
  finishedAt: string;
}

export interface QuestionInterrupt {
  error: string;
  finishedAt: string;
  companyId: string | null;
  startedBefore: string | null;
}

export interface QuestionStore {
  listForIssue(companyId: string, issueId: string): Promise<AnalysisQuestion[]>;
  startRunning(question: AnalysisQuestion): Promise<boolean>;
  attachRun(id: string, runId: string): Promise<void>;
  finish(id: string, finish: QuestionFinish): Promise<boolean>;
  interruptRunning(input: QuestionInterrupt): Promise<number>;
}

export type AnswerCheck = { ok: true; answer: string } | { ok: false; reason: string };

export interface Availability {
  allowed: boolean;
  reason: string | null;
}

/** The Ask box, its thread and the terminal command, for the decision's newest done analysis. */
export interface ConversationView {
  analysisId: string;
  open: boolean;
  /** Questions about each analysis, oldest first, keyed by analysis id. */
  threads: Record<string, AnalysisQuestion[]>;
  running: AnalysisQuestion | null;
  ask: Availability;
  end: Availability;
  /** The "Continue in your terminal" command for each analysis that has one, keyed by analysis id. */
  terminalCommands: Record<string, string>;
}

export function effectiveQuestion(question: AnalysisQuestion, now: Date): AnalysisQuestion {
  if (question.status !== "running" || !question.createdAt) return question;
  if (now.getTime() - new Date(question.createdAt).getTime() <= ANALYSIS_STALE_AFTER_MS) return question;
  return { ...question, status: "interrupted", error: QUESTION_INTERRUPTED_BY_TIMEOUT };
}

export function parseQuestion(value: unknown): string {
  if (typeof value !== "string" || value.trim().length === 0) throw new Error("Write a question first.");
  const question = value.trim();
  if (question.length > QUESTION_MAX_LENGTH) throw new Error(`A question is at most ${QUESTION_MAX_LENGTH} characters.`);
  return question;
}

export function checkAnswer(text: string | null): AnswerCheck {
  const answer = (text ?? "").trim();
  if (!answer) {
    return { ok: false, reason: "The analyst's run ended without a reply Paperclip passes back as its final message, so no answer was saved." };
  }
  return { ok: true, answer: stripAgentMentions(answer) };
}

function minute(value: string | null): string {
  return value ? `${value.slice(0, 16).replace("T", " ")} UTC` : "time unknown";
}

/** The comments added after the analysis's own comment, other analyses' comments left out. */
export function commentsSince(
  analysis: Pick<DecisionAnalysis, "commentId" | "finishedAt">,
  comments: readonly IssueComment[],
  analysisCommentIds: ReadonlySet<string>,
): string[] {
  const own = analysis.commentId ? comments.find((comment) => comment.id === analysis.commentId) : undefined;
  const since = iso(own?.createdAt ?? null) ?? analysis.finishedAt;
  if (!since) return [];
  return comments
    .filter((comment) => !comment.deletedAt && !analysisCommentIds.has(comment.id) && (iso(comment.createdAt) ?? "") > since)
    .sort((a, b) => (iso(a.createdAt) ?? "").localeCompare(iso(b.createdAt) ?? "") || a.id.localeCompare(b.id))
    .map((comment) => comment.id);
}

export function buildQuestionMessage(input: {
  record: RecordRow;
  analysis: DecisionAnalysis;
  addedCommentIds: readonly string[];
  question: string;
}): string {
  const { record, analysis, addedCommentIds, question } = input;
  const changed = !snapshotMatches(analysis, record) || addedCommentIds.length > 0;
  const lines = [
    "A board user asks about this Arbitration decision and your analysis of it. Answer under the rules below.",
    "",
    "## Decision now",
    `- Issue: ${record.identifier ?? "(no identifier)"} (id ${record.issueId})`,
    `- State: ${record.state ?? "no state label"}`,
    `- Latest proposal: ${record.proposal ?? "unknown"}`,
    `- Chosen option: ${record.option ?? "none"}`,
    `- Your analysis: comment ${analysis.commentId ?? "unknown"}, of ${snapshotText(analysis)}, posted ${minute(analysis.finishedAt)}`,
    "",
    "## Since your analysis",
    ...(changed
      ? [
          addedCommentIds.length > 0
            ? `- Comments added since, oldest first; read them first, in GET /api/issues/${record.issueId}/comments?order=asc: ${addedCommentIds.join(", ")}`
            : "- No comment was added, but the decision's state, proposal or option changed.",
        ]
      : ["- Nothing changed: no comment was added and the state, proposal and option are the same."]),
    "",
    "## Answering rules",
    ...ANSWERING_RULES.map((rule) => `- ${rule}`),
    "",
    "## Question",
    question,
  ];
  const message = lines.join("\n");
  if (message.length > ANALYSIS_MESSAGE_MAX_CHARS) {
    throw new Error(
      `This question's message is ${message.length} characters, over the ${ANALYSIS_MESSAGE_MAX_CHARS} Paperclip passes to an agent: too many comments were added since the analysis. Analyze again.`,
    );
  }
  return message;
}

function shellWord(value: string): string {
  return /^[A-Za-z0-9_./:@%+=,-]+$/.test(value) ? value : `'${value.replace(/'/g, `'\\''`)}'`;
}

/**
 * The one-line command that opens a copy of the analysis's conversation in the
 * Claude CLI. Null unless both values are known and the analyst runs on the
 * Claude adapter in the folder Paperclip gives the run (no `cwd` of its own).
 */
export function terminalCommand(
  analysis: Pick<DecisionAnalysis, "adapterSessionId" | "workspaceCwd">,
  analyst: Pick<Agent, "adapterType" | "adapterConfig"> | null,
): string | null {
  if (!analysis.adapterSessionId || !analysis.workspaceCwd || analyst?.adapterType !== "claude_local") return null;
  const ownCwd = analyst.adapterConfig?.cwd;
  if (typeof ownCwd === "string" && ownCwd.trim().length > 0) return null;
  return `cd ${shellWord(analysis.workspaceCwd)} && claude --resume ${shellWord(analysis.adapterSessionId)} --fork-session`;
}

/**
 * The page's conversation for the decision's newest done analysis. `refusal`
 * is why no run can start now (settings, analyst), as the Analyze button has.
 */
export function conversationView(input: {
  analyses: readonly DecisionAnalysis[];
  questions: readonly AnalysisQuestion[];
  analyst: Pick<Agent, "adapterType" | "adapterConfig"> | null;
  refusal: string | null;
  now: Date;
}): ConversationView | null {
  const current = input.analyses.find((analysis) => analysis.status === "done");
  if (!current) return null;
  const questions = input.questions.map((question) => effectiveQuestion(question, input.now));
  const threads: Record<string, AnalysisQuestion[]> = {};
  for (const question of [...questions].reverse()) (threads[question.analysisId] ??= []).push(question);
  const running = questions.find((question) => question.status === "running") ?? null;
  const open = current.sessionId !== null && current.conversationClosedAt === null;
  const analysisRunning = input.analyses.some((analysis) => analysis.status === "running");
  const askReason = !open
    ? CONVERSATION_ENDED
    : input.refusal ?? (analysisRunning ? "An analysis of this decision is running." : running ? QUESTION_RUNNING : null);
  const endReason = !open ? CONVERSATION_ENDED : running ? QUESTION_RUNNING : null;
  const terminalCommands: Record<string, string> = {};
  for (const analysis of input.analyses) {
    const command = terminalCommand(analysis, input.analyst);
    if (command) terminalCommands[analysis.id] = command;
  }
  return {
    analysisId: current.id,
    open,
    threads,
    running,
    ask: { allowed: askReason === null, reason: askReason },
    end: { allowed: endReason === null, reason: endReason },
    terminalCommands,
  };
}

interface QuestionDbRow {
  id: string;
  company_id: string;
  issue_id: string;
  analysis_id: string;
  question: string;
  asked_by_user_id: string;
  status: string;
  answer: string | null;
  run_id: string | null;
  error: string | null;
  created_at: string | Date | null;
  finished_at: string | Date | null;
}

const QUESTION_COLUMNS = "id, company_id, issue_id, analysis_id, question, asked_by_user_id, status, answer, run_id, error, created_at, finished_at";

function fromDbRow(row: QuestionDbRow): AnalysisQuestion {
  return {
    id: row.id,
    companyId: row.company_id,
    issueId: row.issue_id,
    analysisId: row.analysis_id,
    question: row.question,
    askedByUserId: row.asked_by_user_id,
    status: oneOf(ANALYSIS_STATUSES, row.status) ?? "failed",
    answer: row.answer,
    runId: row.run_id,
    error: row.error,
    createdAt: iso(row.created_at),
    finishedAt: iso(row.finished_at),
  };
}

export function sqlQuestionStore(db: PluginDatabaseClient): QuestionStore {
  const table = `${db.namespace}.analysis_questions`;
  return {
    async listForIssue(companyId, issueId) {
      const rows = await db.query<QuestionDbRow>(
        `SELECT ${QUESTION_COLUMNS} FROM ${table} WHERE company_id = $1 AND issue_id = $2 ORDER BY created_at DESC, id DESC`,
        [companyId, issueId],
      );
      return rows.map(fromDbRow);
    },
    async startRunning(question) {
      const result = await db.execute(
        `INSERT INTO ${table} (${QUESTION_COLUMNS}) SELECT $1::uuid, $2::uuid, $3::uuid, $4::uuid, $5::text, $6::text, 'running', NULL, NULL, NULL, $7::timestamptz, NULL WHERE NOT EXISTS (SELECT 1 FROM ${table} WHERE issue_id = $3::uuid AND status = 'running')`,
        [question.id, question.companyId, question.issueId, question.analysisId, question.question, question.askedByUserId, question.createdAt],
      );
      return result.rowCount === 1;
    },
    async attachRun(id, runId) {
      await db.execute(`UPDATE ${table} SET run_id = $2 WHERE id = $1`, [id, runId]);
    },
    async finish(id, finish) {
      const result = await db.execute(
        `UPDATE ${table} SET status = $2, run_id = COALESCE($3::uuid, run_id), answer = $4, error = $5, finished_at = $6::timestamptz WHERE id = $1 AND status = 'running'`,
        [id, finish.status, finish.runId ?? null, finish.answer ?? null, finish.error ?? null, finish.finishedAt],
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
  };
}
