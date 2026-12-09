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

export type ReviewRow = Record<(typeof REVIEW_COLUMNS)[number], unknown>;

export interface MemoryDb extends PluginDatabaseClient {
  reviews: ReviewRow[];
  statements: string[];
}

export function memoryDb(namespace: string): MemoryDb {
  const reviews: ReviewRow[] = [];
  const statements: string[] = [];
  const table = `${namespace}.decision_reviews`;
  return {
    namespace,
    reviews,
    statements,
    async query<T>(sql: string, params: unknown[] = []): Promise<T[]> {
      statements.push(sql);
      if (!sql.includes(table)) throw new Error(`query outside ${table}: ${sql}`);
      let out = reviews.filter((row) => row.company_id === params[0]);
      if (params.length === 3) out = out.filter((row) => row.issue_id === params[1] && row.comment_prefix === params[2]);
      return [...out].sort(
        (a, b) => String(b.created_at).localeCompare(String(a.created_at)) || String(b.id).localeCompare(String(a.id)),
      ) as T[];
    },
    async execute(sql: string, params: unknown[] = []) {
      statements.push(sql);
      if (!sql.startsWith(`INSERT INTO ${table}`)) throw new Error(`unexpected statement: ${sql}`);
      reviews.push(Object.fromEntries(REVIEW_COLUMNS.map((column, index) => [column, params[index]])) as ReviewRow);
      return { rowCount: 1 };
    },
  };
}
