import type { Issue, PluginDatabaseClient } from "@paperclipai/plugin-sdk";
import { AGREEMENT_ID_LENGTH } from "./contract.js";
import { agreementPrefixes, recordKind, type AgreementComment } from "./records.js";

interface AgreementCommentDbRow {
  id: string;
  issue_id: string;
  created_at: string | Date;
  deleted_at: string | Date | null;
  kv_labels: Record<string, string> | null;
}

/**
 * The comment columns the list reads, and the comments it reads them from:
 * on the given issues, with an id that starts with one of their agreements'
 * prefixes. Both lists are passed as comma-separated text, because ctx.db
 * binds each parameter as one value.
 */
export const AGREEMENT_COMMENTS_SQL =
  "SELECT id, issue_id, created_at, deleted_at, kv_labels FROM public.issue_comments"
  + " WHERE company_id = $1 AND issue_id = ANY(string_to_array($2, ',')::uuid[])"
  + ` AND left(id::text, ${AGREEMENT_ID_LENGTH}) = ANY(string_to_array($3, ','))`;

function date(value: string | Date): Date {
  return value instanceof Date ? value : new Date(value);
}

/**
 * Reads, in one query, the comments that hold the agreements on the given
 * issues: their ids, times and labels, without their bodies. It replaces a
 * comment list per agreement issue.
 *
 * Pass only issues `ctx.issues.list` returned. The query reads
 * `public.issue_comments` directly, so the host's issue privacy reaches it
 * only through the issues it is given. Every agreement issue gets an entry,
 * empty when none of its comments are found.
 */
export async function readAgreementComments(
  db: PluginDatabaseClient,
  companyId: string,
  holders: readonly Issue[],
): Promise<Map<string, AgreementComment[]>> {
  const agreements = holders.filter((issue) => recordKind(issue) === "agreement");
  const byIssue = new Map<string, AgreementComment[]>(agreements.map((issue) => [issue.id, []]));
  const prefixes = [...new Set(agreements.flatMap((issue) => agreementPrefixes(issue)))];
  if (prefixes.length === 0) return byIssue;
  const rows = await db.query<AgreementCommentDbRow>(AGREEMENT_COMMENTS_SQL, [
    companyId,
    [...byIssue.keys()].join(","),
    prefixes.join(","),
  ]);
  for (const row of rows) {
    byIssue.get(row.issue_id)?.push({
      id: row.id,
      createdAt: date(row.created_at),
      deletedAt: row.deleted_at === null ? null : date(row.deleted_at),
      kvLabels: row.kv_labels ?? {},
    });
  }
  return byIssue;
}
