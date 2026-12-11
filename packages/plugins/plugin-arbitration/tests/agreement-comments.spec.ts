import { describe, expect, it } from "vitest";
import type { PluginDatabaseClient } from "@paperclipai/plugin-sdk";
import { AGREEMENT_COMMENTS_SQL, readAgreementComments } from "../src/agreement-comments.js";
import { agreementIssue, auditIssue, decisionIssue, issue } from "./fixtures.js";

function recordingDb(rows: Record<string, unknown>[]) {
  const calls: Array<{ sql: string; params: unknown[] }> = [];
  const db = {
    namespace: "plugin_arbitration_test",
    async query(sql: string, params: unknown[] = []) {
      calls.push({ sql, params });
      return rows;
    },
    async execute() {
      throw new Error("readAgreementComments never writes");
    },
  } as unknown as PluginDatabaseClient;
  return { db, calls };
}

const secondAgreement = issue({
  id: "i2",
  kvLabels: { "arbitration.kind": "agreement", "arbitration.agreements": "aaaaaaaa,eeeeeeee" },
});

describe("readAgreementComments", () => {
  it("asks once for the agreement issues' comments that start with one of their prefixes", async () => {
    const { db, calls } = recordingDb([]);
    await readAgreementComments(db, "company-1", [decisionIssue, agreementIssue, auditIssue, secondAgreement]);
    expect(calls).toEqual([{ sql: AGREEMENT_COMMENTS_SQL, params: ["company-1", "i1,i2", "aaaaaaaa,bbbbbbbb,cccccccc,eeeeeeee"] }]);
  });

  it("reads only public.issue_comments, without comment bodies", () => {
    expect(AGREEMENT_COMMENTS_SQL).toMatch(/^SELECT id, issue_id, created_at, deleted_at, kv_labels FROM public\.issue_comments WHERE company_id = \$1 /);
    expect(AGREEMENT_COMMENTS_SQL).not.toContain("body");
  });

  it("doesn't query when no issue holds an agreement", async () => {
    const { db, calls } = recordingDb([]);
    const comments = await readAgreementComments(db, "company-1", [decisionIssue, auditIssue]);
    expect(calls).toEqual([]);
    expect([...comments.keys()]).toEqual([]);
    const unlabelled = issue({ id: "i3", kvLabels: { "arbitration.kind": "agreement" } });
    expect(await readAgreementComments(db, "company-1", [unlabelled])).toEqual(new Map([["i3", []]]));
    expect(calls).toEqual([]);
  });

  it("groups the rows by issue, with their times as dates and no labels as none", async () => {
    const { db } = recordingDb([
      { id: "aaaaaaaa-1", issue_id: "i1", created_at: "2026-12-07T09:00:00.000Z", deleted_at: null, kv_labels: { "arbitration.party": "reviewer" } },
      { id: "eeeeeeee-1", issue_id: "i2", created_at: "2026-12-07T10:00:00.000Z", deleted_at: "2026-12-08T10:00:00.000Z", kv_labels: null },
      { id: "ffffffff-1", issue_id: "other", created_at: "2026-12-07T11:00:00.000Z", deleted_at: null, kv_labels: {} },
    ]);
    const comments = await readAgreementComments(db, "company-1", [agreementIssue, secondAgreement]);
    expect(comments).toEqual(new Map([
      ["i1", [{ id: "aaaaaaaa-1", createdAt: new Date("2026-12-07T09:00:00.000Z"), deletedAt: null, kvLabels: { "arbitration.party": "reviewer" } }]],
      ["i2", [{ id: "eeeeeeee-1", createdAt: new Date("2026-12-07T10:00:00.000Z"), deletedAt: new Date("2026-12-08T10:00:00.000Z"), kvLabels: {} }]],
    ]));
  });
});
