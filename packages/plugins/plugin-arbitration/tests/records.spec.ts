import { describe, expect, it } from "vitest";
import {
  KIND_FILTERS,
  RECORD_STATES,
  agentSummaries,
  exchangeEntries,
  holderRecords,
  matchesKindFilter,
  matchesProject,
  recordKind,
  sortRows,
} from "../src/records.js";
import {
  ARBITER,
  COORDINATOR,
  PROJECT,
  agent,
  agreementComments,
  agreementIssue,
  auditIssue,
  comment,
  decisionComments,
  decisionIssue,
  issue,
  plainIssue,
} from "./fixtures.js";

describe("holderRecords", () => {
  it("reads a decision's issue labels into one row", () => {
    const [row] = holderRecords(decisionIssue, null);
    expect(row).toMatchObject({
      id: "d1",
      kind: "decision",
      identifier: "HLA-d1",
      state: "decided",
      proposal: 2,
      option: "A",
      category: null,
      flagged: null,
      subject: ["qa-48"],
      subjectIssue: "HLA-1286",
      projectId: PROJECT,
      assigneeAgentId: ARBITER,
      commentPrefix: null,
      at: "2026-12-08T21:30:00.000Z",
    });
  });

  it("reads an audit's flagged label, with none as an empty list", () => {
    expect(holderRecords(auditIssue, null)[0]).toMatchObject({ kind: "audit", state: "ruled", flagged: [], projectId: null });
    const flagged = issue({ id: "a2", kvLabels: { "arbitration.kind": "audit", "arbitration.state": "ruled", "arbitration.flagged": "1,3" } });
    expect(holderRecords(flagged, null)[0].flagged).toEqual(["1", "3"]);
  });

  it("makes one agreement row per listed comment id, ignoring ids of the wrong length", () => {
    const rows = holderRecords(agreementIssue, agreementComments);
    expect(rows.map((row) => row.commentPrefix)).toEqual(["aaaaaaaa", "bbbbbbbb", "cccccccc"]);
    expect(rows[0]).toMatchObject({
      id: "i1:aaaaaaaa",
      kind: "agreement",
      commentId: "aaaaaaaa-0000-4000-8000-000000000001",
      party: "reviewer",
      about: "finding",
      at: "2026-12-07T09:00:00.000Z",
      state: null,
      proposal: null,
    });
    expect(rows[1]).toMatchObject({ commentId: "bbbbbbbb-0000-4000-8000-000000000002", party: null, about: null });
    expect(rows[2]).toMatchObject({ commentId: null, at: null });
  });

  it("ignores issues without a known kind and drops unknown label values", () => {
    expect(holderRecords(plainIssue, null)).toEqual([]);
    expect(recordKind(issue({ id: "x", kvLabels: { "arbitration.kind": "verdict" } }))).toBeNull();
    const odd = issue({ id: "o1", kvLabels: { "arbitration.kind": "decision", "arbitration.state": "won", "arbitration.proposal": "0" } });
    expect(holderRecords(odd, null)[0]).toMatchObject({ state: null, proposal: null });
  });

  it("treats a deleted agreement comment as missing", () => {
    const deleted = comment({ id: "cccccccc-0000-4000-8000-000000000003", issueId: "i1", deletedAt: new Date() });
    const rows = holderRecords(agreementIssue, [...agreementComments, deleted]);
    expect(rows[2].commentId).toBeNull();
  });
});

describe("matchesProject and sortRows", () => {
  const rows = [
    ...holderRecords(decisionIssue, null),
    ...holderRecords(auditIssue, null),
    ...holderRecords(agreementIssue, agreementComments),
  ];

  it("filters by project, no project, or none", () => {
    expect(rows.filter((row) => matchesProject(row, { kind: "all" }))).toHaveLength(5);
    expect(rows.filter((row) => matchesProject(row, { kind: "none" })).map((row) => row.id)).toEqual(["a1"]);
    expect(rows.filter((row) => matchesProject(row, { kind: "project", projectId: PROJECT })).map((row) => row.id)).toEqual(["d1"]);
  });

  it("sorts newest activity first, rows with no time last", () => {
    expect(sortRows(rows).map((row) => row.id)).toEqual(["d1", "a1", "i1:bbbbbbbb", "i1:aaaaaaaa", "i1:cccccccc"]);
  });
});

describe("exchangeEntries", () => {
  const agents = agentSummaries([agent(ARBITER, "Arbiter"), agent(COORDINATOR, "Coordinator")]);

  it("puts the description first as proposal 1, then the comments oldest first with their step labels", () => {
    const entries = exchangeEntries(decisionIssue, decisionComments, agents, null);
    expect(entries.map((entry) => entry.id)).toEqual(["d1:description", "c-verdict-1", "c-proposal-2", "c-verdict-2"]);
    expect(entries[0]).toMatchObject({ source: "description", step: "proposal", proposal: 1, authorAgentName: "Coordinator" });
    expect(entries[1]).toMatchObject({ step: "verdict", verdict: "rejected", proposal: 1, authorAgentName: "Arbiter" });
    expect(entries[3]).toMatchObject({ step: "verdict", verdict: "decided", option: "A", runId: "run-2" });
  });

  it("marks the focused agreement comment and keeps unlabelled comments without a step", () => {
    const entries = exchangeEntries(agreementIssue, agreementComments, agents, "aaaaaaaa");
    expect(entries[0]).toMatchObject({ source: "description", step: null });
    const focused = entries.filter((entry) => entry.focus);
    expect(focused.map((entry) => entry.id)).toEqual(["aaaaaaaa-0000-4000-8000-000000000001"]);
    expect(entries.find((entry) => entry.id.startsWith("dddddddd"))).toMatchObject({ authorType: "user", step: null });
    expect(entries.find((entry) => entry.id.startsWith("bbbbbbbb"))).toMatchObject({ step: null, party: null });
  });

  it("hides a deleted comment's body", () => {
    const deleted = comment({ id: "gone", issueId: "d1", body: "secret", deletedAt: new Date() });
    const entry = exchangeEntries(decisionIssue, [deleted], agents, null)[1];
    expect(entry).toMatchObject({ deleted: true, body: "" });
  });
});

describe("the Kind filter and record states the page and latest share", () => {
  it("lists all and each record kind, and every decision and audit state", () => {
    expect(KIND_FILTERS).toEqual(["all", "decision", "audit", "agreement"]);
    expect(RECORD_STATES).toEqual(["proposed", "decided", "rejected", "reserved", "exhausted", "developer", "answered", "overruled", "pending", "ruled"]);
    expect(matchesKindFilter({ kind: "audit" }, "all")).toBe(true);
    expect(matchesKindFilter({ kind: "audit" }, "audit")).toBe(true);
    expect(matchesKindFilter({ kind: "audit" }, "decision")).toBe(false);
  });
});
