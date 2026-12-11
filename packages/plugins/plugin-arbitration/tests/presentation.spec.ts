import { describe, expect, it } from "vitest";
import {
  agreementOutcome,
  analysisFailureText,
  detailPath,
  exchangeNewestFirst,
  failureText,
  issueStatusBadge,
  listPath,
  originLabel,
  outcome,
  pageCount,
  pageRange,
  pollWhileRunning,
  readRoute,
  reviewBadge,
  snapshotLabel,
  stepLabel,
  streamEventConcernsRecord,
} from "../src/ui/presentation.js";
import { ABOUTS, PARTIES, type About, type Party } from "../src/contract.js";
import { exchangeEntries, holderRecords, type RecordRow } from "../src/records.js";
import { agreementComments, agreementIssue, auditIssue, comment, decisionComments, decisionIssue, issue } from "./fixtures.js";

function decision(labels: Record<string, string>): RecordRow {
  return holderRecords(issue({ id: "d", kvLabels: { "arbitration.kind": "decision", ...labels } }), null)[0];
}

describe("readRoute, listPath and detailPath", () => {
  it("reads the list and its filters", () => {
    expect(readRoute("/HLA/arbitration", "?project=none&kind=audit&review=approved")).toEqual({ issueId: null, comment: null, project: "none", kind: "audit", review: "approved", page: 1 });
    expect(readRoute("/HLA/arbitration", "?kind=bogus&review=bogus")).toMatchObject({ project: "all", kind: "all", review: "pending" });
  });

  it("opens the list on the records still to review, and keeps All reviews in the address", () => {
    expect(readRoute("/HLA/arbitration", "")).toMatchObject({ project: "all", kind: "all", review: "pending" });
    expect(listPath({ project: "all", kind: "all", review: "pending" })).toBe("/arbitration");
    expect(listPath({ project: "all", kind: "all", review: "all" })).toBe("/arbitration?review=all");
    expect(readRoute("/HLA/arbitration", "?review=all")).toMatchObject({ review: "all" });
  });

  it("reads the list's page, and leaves page 1 out of the address", () => {
    expect(readRoute("/HLA/arbitration", "?page=3")).toMatchObject({ page: 3 });
    for (const bad of ["0", "-1", "2.5", "x", ""]) expect(readRoute("/HLA/arbitration", `?page=${bad}`)).toMatchObject({ page: 1 });
    expect(listPath({ project: "all", kind: "all", review: "pending", page: 1 })).toBe("/arbitration");
    expect(listPath({ project: "p", kind: "all", review: "pending", page: 3 })).toBe("/arbitration?project=p&page=3");
    const route = readRoute("/HLA/arbitration", "?kind=decision&page=2");
    expect(detailPath(holderRecords(decisionIssue, null)[0], route)).toBe("/arbitration/d1?kind=decision&page=2");
    expect(listPath({ ...route, kind: "audit", page: 1 })).toBe("/arbitration?kind=audit");
  });

  it("reads a record and an agreement's comment", () => {
    expect(readRoute("/HLA/arbitration/d1", "")).toMatchObject({ issueId: "d1", comment: null });
    expect(readRoute("/HLA/arbitration/i1/aaaaaaaa", "?project=p")).toMatchObject({ issueId: "i1", comment: "aaaaaaaa", project: "p" });
  });

  it("keeps the filters between the list and a record", () => {
    const route = readRoute("/HLA/arbitration", "?project=p&kind=agreement&review=flagged");
    expect(listPath(route)).toBe("/arbitration?project=p&kind=agreement&review=flagged");
    expect(listPath({ project: "all", kind: "all", review: "pending" })).toBe("/arbitration");
    const [row] = holderRecords(agreementIssue, agreementComments);
    expect(detailPath(row, route)).toBe("/arbitration/i1/aaaaaaaa?project=p&kind=agreement&review=flagged");
    expect(detailPath(holderRecords(decisionIssue, null)[0], readRoute("/HLA/arbitration", ""))).toBe("/arbitration/d1");
  });
});

describe("pageRange and pageCount", () => {
  const view = (page: number, shown: number, matches: number) => ({ page, pageSize: 50, matches, rows: Array.from({ length: shown }) as never[] });

  it("names the rows a page shows out of the matching records", () => {
    expect(pageRange(view(1, 50, 120))).toBe("1–50 of 120");
    expect(pageRange(view(2, 50, 120))).toBe("51–100 of 120");
    expect(pageRange(view(3, 20, 120))).toBe("101–120 of 120");
    expect(pageRange(view(1, 0, 0))).toBe("None shown");
  });

  it("counts at least one page", () => {
    expect([0, 1, 50, 51, 120].map((matches) => pageCount({ pageSize: 50, matches }))).toEqual([1, 1, 1, 2, 3]);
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
    expect(outcome(rows[0])).toEqual({ label: "Reviewer's finding", status: "info" });
    expect(outcome(rows[1])).toEqual({ label: "Not labelled", status: "info" });
  });

  it("names an agreement by who raised the point and what it was, without repeating the kind", () => {
    const cases: Array<[Party | null, About | null, string]> = [
      ["reviewer", "finding", "Reviewer's finding"],
      ["reviewer", "question", "Reviewer's question"],
      ["reviewer", "escalation", "Reviewer's escalation"],
      ["builder", "finding", "Builder's finding"],
      ["builder", "question", "Builder's question"],
      ["builder", "escalation", "Builder's escalation"],
      ["reviewer", null, "Reviewer"],
      ["builder", null, "Builder"],
      [null, "finding", "Finding"],
      [null, "question", "Question"],
      [null, "escalation", "Escalation"],
      [null, null, "Not labelled"],
    ];
    expect(cases.map(([party, about]) => agreementOutcome(party, about))).toEqual(cases.map(([, , label]) => label));
    expect(cases.length).toBe((PARTIES.length + 1) * (ABOUTS.length + 1));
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

describe("exchangeNewestFirst", () => {
  const analysisComments = [
    comment({ id: "c-analysis-old", issueId: "d1", body: "Earlier analysis", createdAt: new Date("2026-12-08T21:15:00Z") }),
    comment({ id: "c-analysis-new", issueId: "d1", body: "Latest analysis", createdAt: new Date("2026-12-08T21:40:00Z") }),
  ];
  const ids = (entries: { id: string }[]) => entries.map((entry) => entry.id);

  it("lists the exchange newest first and ends with the issue description", () => {
    const entries = exchangeEntries(decisionIssue, decisionComments, new Map(), null);
    expect(ids(exchangeNewestFirst(entries, null))).toEqual(["c-verdict-2", "c-proposal-2", "c-verdict-1", "d1:description"]);
    const agreement = exchangeNewestFirst(exchangeEntries(agreementIssue, agreementComments, new Map(), null), null);
    expect(agreement.at(-1)?.source).toBe("description");
    expect(ids(entries)).toEqual(["d1:description", "c-verdict-1", "c-proposal-2", "c-verdict-2"]);
  });

  it("leaves out the comment the Analysis panel shows, so the verdict comes first, and keeps superseded analyses at their own time", () => {
    const entries = exchangeEntries(decisionIssue, [...decisionComments, ...analysisComments], new Map(), null);
    expect(ids(exchangeNewestFirst(entries, "c-analysis-new"))).toEqual(["c-verdict-2", "c-analysis-old", "c-proposal-2", "c-verdict-1", "d1:description"]);
  });

  it("keeps the Analysis panel's comment when the page is focused on it", () => {
    const entries = exchangeEntries(decisionIssue, [...decisionComments, ...analysisComments], new Map(), "c-analysis-n");
    const listed = exchangeNewestFirst(entries, "c-analysis-new");
    expect(ids(listed)).toEqual(["c-analysis-new", "c-verdict-2", "c-analysis-old", "c-proposal-2", "c-verdict-1", "d1:description"]);
    expect(listed[0].focus).toBe(true);
  });

  it("lists entries with the same time in exactly the reverse of the worker's order", () => {
    const sameTime = ["c-b", "c-c", "c-a"].map((id) => comment({ id, issueId: "d1" }));
    const entries = exchangeEntries(decisionIssue, sameTime, new Map(), null);
    expect(ids(entries)).toEqual(["d1:description", "c-a", "c-b", "c-c"]);
    expect(exchangeNewestFirst(entries, null)).toEqual([...entries].reverse());
    expect(ids(entries)).toEqual(["d1:description", "c-a", "c-b", "c-c"]);
  });
});

describe("review presentation", () => {
  it("names each review state and the state a review saw", () => {
    expect(reviewBadge({ state: "unreviewed", latest: null })).toEqual({ label: "Not reviewed", status: "pending" });
    expect(reviewBadge({ state: "changed", latest: null })).toEqual({ label: "Changed since review", status: "warning" });
    expect(reviewBadge({ state: "flagged", latest: null }).status).toBe("error");
    expect(snapshotLabel({ recordState: "decided", recordOption: "A", recordProposal: 2 } as never)).toBe("decided, Option A, proposal 2");
    expect(snapshotLabel({ recordState: null, recordOption: null, recordProposal: null } as never)).toBe("no state");
  });
});

describe("issue status tag", () => {
  it("names each issue status in sentence case, coloured as the host colours it where the badge has that colour", () => {
    expect(issueStatusBadge("backlog")).toEqual({ label: "Backlog", status: "pending" });
    expect(issueStatusBadge("todo")).toEqual({ label: "Todo", status: "warning" });
    expect(issueStatusBadge("in_progress")).toEqual({ label: "In progress", status: "info" });
    expect(issueStatusBadge("in_review")).toEqual({ label: "In review", status: "info" });
    expect(issueStatusBadge("done")).toEqual({ label: "Done", status: "ok" });
    expect(issueStatusBadge("blocked")).toEqual({ label: "Blocked", status: "error" });
    expect(issueStatusBadge("cancelled")).toEqual({ label: "Cancelled", status: "pending" });
  });

  it("shows a status it doesn't know as a muted tag with its own name", () => {
    expect(issueStatusBadge("some_new_status")).toEqual({ label: "Some new status", status: "pending" });
  });
});

describe("action failures", () => {
  it("shows the message of the bridge's plain error object, an Error or a string", () => {
    expect(failureText({ code: "WORKER_ERROR", message: "Arbitration Analyst is paused." })).toBe("Arbitration Analyst is paused.");
    expect(failureText(new Error("Only a board user can analyze a decision"))).toBe("Only a board user can analyze a decision");
    expect(failureText("timed out")).toBe("timed out");
    expect(failureText({ code: "WORKER_ERROR" })).toBe("The action failed without a message");
    expect(failureText(undefined)).toBe("The action failed without a message");
  });
});

describe("live updates of the record page", () => {
  it("reloads on its own timer only while an analysis runs and the worker's stream isn't connected", () => {
    expect(pollWhileRunning(true, false)).toBe(true);
    expect(pollWhileRunning(true, true)).toBe(false);
    expect(pollWhileRunning(false, false)).toBe(false);
  });

  it("reloads for a stream event about the record it shows, and no other", () => {
    const event = { issueId: "d", analysisId: "an-1", status: "done" as const, origin: "click" as const };
    expect(streamEventConcernsRecord(event, "d")).toBe(true);
    expect(streamEventConcernsRecord(event, "other")).toBe(false);
    expect(streamEventConcernsRecord(null, "d")).toBe(false);
    expect(streamEventConcernsRecord(event, null)).toBe(false);
  });
});

describe("which analyses were automatic", () => {
  it("labels an analysis by who started it, and says so when an automatic one fails", () => {
    expect(originLabel("automatic")).toBe("Automatic");
    expect(originLabel("click")).toBe("Requested by a board user");
    expect(analysisFailureText({ status: "failed", error: "refused", origin: "automatic" })).toBe("The last automatic analysis failed: refused");
    expect(analysisFailureText({ status: "interrupted", error: null, origin: "click" })).toBe("The last analysis was interrupted: no reason recorded");
  });
});
