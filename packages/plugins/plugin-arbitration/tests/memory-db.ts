import type { PluginDatabaseClient } from "@paperclipai/plugin-sdk";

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
] as const;

export type ReviewRow = Record<(typeof REVIEW_COLUMNS)[number], unknown>;
export type AnalysisRow = Record<(typeof ANALYSIS_COLUMNS)[number], unknown>;

export interface MemoryDb extends PluginDatabaseClient {
  reviews: ReviewRow[];
  analyses: AnalysisRow[];
  statements: string[];
}

function newestFirst<T extends { created_at: unknown; id: unknown }>(rows: T[]): T[] {
  return [...rows].sort(
    (a, b) => String(b.created_at).localeCompare(String(a.created_at)) || String(b.id).localeCompare(String(a.id)),
  );
}

export function memoryDb(namespace: string): MemoryDb {
  const reviews: ReviewRow[] = [];
  const analyses: AnalysisRow[] = [];
  const statements: string[] = [];
  const reviewTable = `${namespace}.decision_reviews`;
  const analysisTable = `${namespace}.decision_analyses`;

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
      Object.assign(row, { status: params[1], run_id: params[2] ?? row.run_id, comment_id: params[3], error: params[4], finished_at: params[5] });
      return 1;
    }
    if (sql.startsWith(`UPDATE ${analysisTable} SET status = 'interrupted'`)) {
      const [error, finishedAt, companyId, before] = params;
      const matching = analyses.filter((row) =>
        row.status === "running"
        && (companyId === null || row.company_id === companyId)
        && (before === null || String(row.created_at) < String(before)));
      for (const row of matching) Object.assign(row, { status: "interrupted", error, finished_at: finishedAt });
      return matching.length;
    }
    throw new Error(`unexpected analysis statement: ${sql}`);
  }

  return {
    namespace,
    reviews,
    analyses,
    statements,
    async query<T>(sql: string, params: unknown[] = []): Promise<T[]> {
      statements.push(sql);
      if (sql.includes(analysisTable)) return queryAnalyses(sql, params) as T[];
      if (sql.includes(reviewTable)) return queryReviews(params) as T[];
      throw new Error(`query outside the plugin's tables: ${sql}`);
    },
    async execute(sql: string, params: unknown[] = []) {
      statements.push(sql);
      if (sql.includes(analysisTable)) return { rowCount: executeAnalyses(sql, params) };
      if (!sql.startsWith(`INSERT INTO ${reviewTable}`)) throw new Error(`unexpected statement: ${sql}`);
      reviews.push(Object.fromEntries(REVIEW_COLUMNS.map((column, index) => [column, params[index]])) as ReviewRow);
      return { rowCount: 1 };
    },
  };
}
