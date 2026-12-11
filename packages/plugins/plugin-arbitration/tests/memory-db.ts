import type { IssueComment, PluginDatabaseClient } from "@paperclipai/plugin-sdk";
import { AGREEMENT_COMMENTS_SQL } from "../src/agreement-comments.js";

/** Where the fake's `public.issue_comments` reads come from: the test harness's comments. */
export type CommentSource = (issueId: string, companyId: string) => Promise<IssueComment[]>;

export const REVIEW_COLUMNS = [
  "id",
  "company_id",
  "issue_id",
  "comment_prefix",
  "record_kind",
  "record_state",
  "record_proposal",
  "record_option",
  "verdict",
  "note",
  "reviewer_user_id",
  "created_at",
] as const;

export const ANALYSIS_COLUMNS = [
  "id",
  "company_id",
  "issue_id",
  "record_state",
  "record_proposal",
  "record_option",
  "status",
  "agent_id",
  "session_id",
  "run_id",
  "comment_id",
  "error",
  "origin",
  "requested_by_user_id",
  "created_at",
  "finished_at",
  "conversation_closed_at",
  "adapter_session_id",
  "workspace_cwd",
] as const;

export const QUESTION_COLUMNS = [
  "id",
  "company_id",
  "issue_id",
  "analysis_id",
  "question",
  "asked_by_user_id",
  "status",
  "answer",
  "run_id",
  "error",
  "created_at",
  "finished_at",
] as const;

export type ReviewRow = Record<(typeof REVIEW_COLUMNS)[number], unknown>;
export type AnalysisRow = Record<(typeof ANALYSIS_COLUMNS)[number], unknown>;
export type QuestionRow = Record<(typeof QUESTION_COLUMNS)[number], unknown>;

export interface MemoryDb extends PluginDatabaseClient {
  reviews: ReviewRow[];
  analyses: AnalysisRow[];
  questions: QuestionRow[];
  statements: string[];
  /** Makes the next `count` statements that match fail, as a database error would. */
  failNext(match: string, count?: number): void;
}

function newestFirst<T extends { created_at: unknown; id: unknown }>(rows: T[]): T[] {
  return [...rows].sort(
    (a, b) => String(b.created_at).localeCompare(String(a.created_at)) || String(b.id).localeCompare(String(a.id)),
  );
}

function textTime(value: Date | string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  return value instanceof Date ? value.toISOString() : value;
}

export function memoryDb(namespace: string, comments: CommentSource = async () => []): MemoryDb {
  const reviews: ReviewRow[] = [];
  const analyses: AnalysisRow[] = [];
  const questions: QuestionRow[] = [];
  const statements: string[] = [];
  const failures: Array<{ match: string; count: number }> = [];
  const reviewTable = `${namespace}.decision_reviews`;
  const analysisTable = `${namespace}.decision_analyses`;
  const questionTable = `${namespace}.analysis_questions`;

  function maybeFail(sql: string): void {
    const failure = failures.find((candidate) => candidate.count > 0 && sql.includes(candidate.match));
    if (!failure) return;
    failure.count -= 1;
    throw new Error("database unavailable");
  }

  function interrupt<T extends { status: unknown; company_id: unknown; created_at: unknown }>(rows: T[], params: unknown[]): number {
    const [error, finishedAt, companyId, before] = params;
    const matching = rows.filter((row) =>
      row.status === "running"
      && (companyId === null || row.company_id === companyId)
      && (before === null || String(row.created_at) < String(before)));
    for (const row of matching) Object.assign(row, { status: "interrupted", error, finished_at: finishedAt });
    return matching.length;
  }

  function queryReviews(params: unknown[]): ReviewRow[] {
    let out = reviews.filter((row) => row.company_id === params[0]);
    if (params.length === 3) out = out.filter((row) => row.issue_id === params[1] && row.comment_prefix === params[2]);
    return newestFirst(out);
  }

  function queryAnalyses(sql: string, params: unknown[]): AnalysisRow[] {
    if (!sql.includes("WHERE company_id = $1 AND issue_id = $2")) throw new Error(`unexpected analysis query: ${sql}`);
    return newestFirst(analyses.filter((row) => row.company_id === params[0] && row.issue_id === params[1]));
  }

  function executeAnalyses(sql: string, params: unknown[]): number {
    if (sql.startsWith(`INSERT INTO ${analysisTable}`) && sql.includes("WHERE NOT EXISTS")) {
      if (analyses.some((row) => row.issue_id === params[2] && row.status === "running")) return 0;
      analyses.push({
        id: params[0], company_id: params[1], issue_id: params[2], record_state: params[3], record_proposal: params[4],
        record_option: params[5], status: "running", agent_id: params[6], session_id: null, run_id: null, comment_id: null,
        error: null, origin: params[7], requested_by_user_id: params[8], created_at: params[9], finished_at: null,
        conversation_closed_at: null, adapter_session_id: null, workspace_cwd: null,
      });
      return 1;
    }
    if (sql.startsWith(`UPDATE ${analysisTable} SET session_id = $2, run_id = $3 WHERE id = $1`)) {
      const row = analyses.find((candidate) => candidate.id === params[0]);
      if (!row) return 0;
      row.session_id = params[1];
      row.run_id = params[2];
      return 1;
    }
    if (sql.startsWith(`UPDATE ${analysisTable} SET status = $2,`) && sql.endsWith("WHERE id = $1 AND status = 'running'")) {
      const row = analyses.find((candidate) => candidate.id === params[0] && candidate.status === "running");
      if (!row) return 0;
      Object.assign(row, {
        status: params[1], run_id: params[2] ?? row.run_id, comment_id: params[3], error: params[4], finished_at: params[5],
        adapter_session_id: params[6] ?? row.adapter_session_id, workspace_cwd: params[7] ?? row.workspace_cwd,
      });
      return 1;
    }
    if (sql.startsWith(`UPDATE ${analysisTable} SET status = 'interrupted'`)) return interrupt(analyses, params);
    if (sql.startsWith(`UPDATE ${analysisTable} SET status = 'done', comment_id = $2`) && sql.endsWith("WHERE id = $1 AND status <> 'done'")) {
      const row = analyses.find((candidate) => candidate.id === params[0] && candidate.status !== "done");
      if (!row) return 0;
      Object.assign(row, { status: "done", comment_id: params[1], error: null, finished_at: params[2] });
      return 1;
    }
    if (sql.startsWith(`UPDATE ${analysisTable} SET conversation_closed_at = $3`)) {
      const matching = analyses.filter((row) => row.company_id === params[0] && row.session_id === params[1] && row.conversation_closed_at === null);
      for (const row of matching) row.conversation_closed_at = params[2];
      return matching.length;
    }
    if (sql.startsWith(`UPDATE ${analysisTable} SET adapter_session_id = COALESCE($2`)) {
      const row = analyses.find((candidate) => candidate.id === params[0]);
      if (!row) return 0;
      Object.assign(row, { adapter_session_id: params[1] ?? row.adapter_session_id, workspace_cwd: params[2] ?? row.workspace_cwd });
      return 1;
    }
    throw new Error(`unexpected analysis statement: ${sql}`);
  }

  function executeQuestions(sql: string, params: unknown[]): number {
    if (sql.startsWith(`INSERT INTO ${questionTable}`) && sql.includes("WHERE NOT EXISTS")) {
      if (questions.some((row) => row.issue_id === params[2] && row.status === "running")) return 0;
      questions.push({
        id: params[0], company_id: params[1], issue_id: params[2], analysis_id: params[3], question: params[4], asked_by_user_id: params[5],
        status: "running", answer: null, run_id: null, error: null, created_at: params[6], finished_at: null,
      });
      return 1;
    }
    if (sql.startsWith(`UPDATE ${questionTable} SET run_id = $2 WHERE id = $1`)) {
      const row = questions.find((candidate) => candidate.id === params[0]);
      if (!row) return 0;
      row.run_id = params[1];
      return 1;
    }
    if (sql.startsWith(`UPDATE ${questionTable} SET status = $2,`) && sql.endsWith("WHERE id = $1 AND status = 'running'")) {
      const row = questions.find((candidate) => candidate.id === params[0] && candidate.status === "running");
      if (!row) return 0;
      Object.assign(row, { status: params[1], run_id: params[2] ?? row.run_id, answer: params[3], error: params[4], finished_at: params[5] });
      return 1;
    }
    if (sql.startsWith(`UPDATE ${questionTable} SET status = 'interrupted'`)) return interrupt(questions, params);
    throw new Error(`unexpected question statement: ${sql}`);
  }

  /** Answers the agreement comments' read as Postgres would, with times as text as they cross the worker's RPC. */
  async function queryAgreementComments(sql: string, params: unknown[]): Promise<Record<string, unknown>[]> {
    if (sql !== AGREEMENT_COMMENTS_SQL) throw new Error(`unexpected issue_comments query: ${sql}`);
    const [companyId, issueIds, prefixes] = params as [string, string, string];
    const wanted = prefixes.split(",");
    const rows: Record<string, unknown>[] = [];
    for (const issueId of issueIds.split(",")) {
      for (const comment of await comments(issueId, companyId)) {
        if (comment.companyId !== companyId || !wanted.some((prefix) => comment.id.startsWith(prefix))) continue;
        rows.push({
          id: comment.id,
          issue_id: comment.issueId,
          created_at: textTime(comment.createdAt),
          deleted_at: textTime(comment.deletedAt),
          kv_labels: comment.kvLabels ?? {},
        });
      }
    }
    return rows;
  }

  function queryQuestions(sql: string, params: unknown[]): QuestionRow[] {
    if (!sql.includes("WHERE company_id = $1 AND issue_id = $2")) throw new Error(`unexpected question query: ${sql}`);
    return newestFirst(questions.filter((row) => row.company_id === params[0] && row.issue_id === params[1]));
  }

  return {
    namespace,
    reviews,
    analyses,
    questions,
    statements,
    failNext(match: string, count = 1) {
      failures.push({ match, count });
    },
    async query<T>(sql: string, params: unknown[] = []): Promise<T[]> {
      statements.push(sql);
      maybeFail(sql);
      if (sql.includes(questionTable)) return queryQuestions(sql, params) as T[];
      if (sql.includes(analysisTable)) return queryAnalyses(sql, params) as T[];
      if (sql.includes(reviewTable)) return queryReviews(params) as T[];
      if (sql.includes("public.issue_comments")) return (await queryAgreementComments(sql, params)) as T[];
      throw new Error(`query outside the plugin's tables: ${sql}`);
    },
    async execute(sql: string, params: unknown[] = []) {
      statements.push(sql);
      maybeFail(sql);
      if (sql.includes(questionTable)) return { rowCount: executeQuestions(sql, params) };
      if (sql.includes(analysisTable)) return { rowCount: executeAnalyses(sql, params) };
      if (!sql.startsWith(`INSERT INTO ${reviewTable}`)) throw new Error(`unexpected statement: ${sql}`);
      reviews.push(Object.fromEntries(REVIEW_COLUMNS.map((column, index) => [column, params[index]])) as ReviewRow);
      return { rowCount: 1 };
    },
  };
}
