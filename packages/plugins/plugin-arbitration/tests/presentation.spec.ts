import { describe, expect, it } from "vitest";
import { detailPath, listPath, outcome, readRoute, stepLabel } from "../src/ui/presentation.js";
import { exchangeEntries, holderRecords, type RecordRow } from "../src/records.js";
import { agreementComments, agreementIssue, auditIssue, decisionComments, decisionIssue, issue } from "./fixtures.js";

function decision(labels: Record<string, string>): RecordRow {
  return holderRecords(issue({ id: "d", kvLabels: { "arbitration.kind": "decision", ...labels } }), null)[0];
}

describe("readRoute, listPath and detailPath", () => {
  it("reads the list and its filters", () => {
    expect(readRoute("/HLA/arbitration", "?project=none&kind=audit")).toEqual({ issueId: null, comment: null, project: "none", kind: "audit" });
    expect(readRoute("/HLA/arbitration", "?kind=bogus")).toMatchObject({ project: "all", kind: "all" });
  });

  it("reads a record and an agreement's comment", () => {
    expect(readRoute("/HLA/arbitration/d1", "")).toMatchObject({ issueId: "d1", comment: null });
    expect(readRoute("/HLA/arbitration/i1/aaaaaaaa", "?project=p")).toMatchObject({ issueId: "i1", comment: "aaaaaaaa", project: "p" });
  });

  it("keeps the filters between the list and a record", () => {
    const route = readRoute("/HLA/arbitration", "?project=p&kind=agreement");
    expect(listPath(route)).toBe("/arbitration?project=p&kind=agreement");
    expect(listPath({ project: "all", kind: "all" })).toBe("/arbitration");
    const [row] = holderRecords(agreementIssue, agreementComments);
    expect(detailPath(row, route)).toBe("/arbitration/i1/aaaaaaaa?project=p&kind=agreement");
    expect(detailPath(holderRecords(decisionIssue, null)[0], readRoute("/HLA/arbitration", ""))).toBe("/arbitration/d1");
  });
});

describe("outcome", () => {
  it("names each decision state", () => {
    expect(outcome(decision({ "arbitration.state": "decided", "arbitration.option": "B" }))).toEqual({ label: "Decided: Option B", status: "ok" });
    expect(outcome(decision({ "arbitration.state": "proposed", "arbitration.proposal": "2" })).label).toBe("Waiting for a verdict (proposal 2)");
    expect(outcome(decision({ "arbitration.state": "reserved", "arbitration.category": "Cost or other teams" })).label).toBe("Reserved for a person: Cost or other teams");
    expect(outcome(decision({ "arbitration.state": "overruled", "arbitration.option": "A" }))).toEqual({ label: "Overruled (was Option A)", status: "error" });
    expect(outcome(decision({})).label).toBe("No state");
  });

  it("names audits and agreements", () => {
    expect(outcome(holderRecords(auditIssue, null)[0])).toEqual({ label: "Nothing flagged", status: "ok" });
    const flagged = holderRecords(issue({ id: "a", kvLabels: { "arbitration.kind": "audit", "arbitration.state": "ruled", "arbitration.flagged": "2" } }), null)[0];
    expect(outcome(flagged)).toEqual({ label: "Flagged 2", status: "warning" });
    const rows = holderRecords(agreementIssue, agreementComments);
    expect(outcome(rows[0]).label).toBe("Agreed with the reviewer (finding)");
    expect(outcome(rows[1]).label).toBe("Agreed with another agent");
  });
});

describe("stepLabel", () => {
  it("labels each labelled step and leaves others unlabelled", () => {
    const entries = exchangeEntries(decisionIssue, decisionComments, new Map(), null);
    expect(entries.map(stepLabel)).toEqual(["Proposal 1", "Verdict: rejected", "Proposal 2", "Verdict: Option A"]);
    const agreement = exchangeEntries(agreementIssue, agreementComments, new Map(), null);
    expect(agreement.map(stepLabel)).toEqual([null, null, "Agreement with the reviewer (finding)", null]);
  });
});
