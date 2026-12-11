import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PLUGIN_SESSION_MESSAGE_MAX_CHARS, type AgentSessionEvent } from "@paperclipai/plugin-sdk";
import { createTestHarness, type TestHarness } from "@paperclipai/plugin-sdk/testing";
import { ACTION_KEYS, ANALYST_AGENT_KEY, DATA_KEYS, analysisStreamChannel } from "../src/constants.js";
import manifest from "../src/manifest.js";
import plugin, { ISSUE_PAGE_SIZE, analysisEnabled, analysisTaskKey, automaticAnalysisEnabled, parseProjectFilter } from "../src/worker.js";
import { ANALYSIS_ACTIVITY_ACTION, CONVERSATION_ENDED, INTERRUPTED_BY_RESTART, confirmationQuestion, confirmationRefusal } from "../src/analysis.js";
import { SHIPPED_ANALYST_INSTRUCTIONS } from "../src/instructions.js";
import {
  CONVERSATION_ENDED_ACTIVITY_ACTION,
  NOT_NEWEST_ANALYSIS,
  QUESTION_ACTIVITY_ACTION,
  QUESTION_INTERRUPTED_BY_RESTART,
  QUESTION_RUNNING,
} from "../src/questions.js";
import { REVIEW_ACTIVITY_ACTION } from "../src/reviews.js";
import { AGREEMENT_COMMENTS_SQL } from "../src/agreement-comments.js";
import { RECORD_ISSUE_FILTER, RECORDS_PAGE_SIZE } from "../src/records.js";
import type { AnalyzeResult, AskResult, EndConversationResult, ExchangeView, InstructionsView, LatestView, RecordsView, ReviewResult } from "../src/views.js";
import { memoryDb, type MemoryDb } from "./memory-db.js";
import {
  ARBITER,
  COMPANY,
  COORDINATOR,
  OTHER_PROJECT,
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
  project,
  threeProposalComments,
  threeProposalIssue,
} from "./fixtures.js";

let harness: TestHarness;
let db: MemoryDb;

const asUser = { actor: { type: "user" as const, userId: "local-board" }, companyId: COMPANY };

beforeEach(async () => {
  harness = createTestHarness({ manifest });
  // The fake database reads the harness's comments through the list as it was before a test spies on it.
  const listComments = harness.ctx.issues.listComments.bind(harness.ctx.issues);
  db = memoryDb(harness.ctx.db.namespace, listComments);
  harness.ctx.db.query = db.query;
  harness.ctx.db.execute = db.execute;
  harness.seed({
    issues: [decisionIssue, auditIssue, agreementIssue, plainIssue, threeProposalIssue],
    issueComments: [...decisionComments, ...agreementComments, ...threeProposalComments],
    projects: [project(PROJECT, "HL7 v2 auto-enrollment"), project(OTHER_PROJECT, "Shoulder registry")],
    agents: [agent(ARBITER, "Arbiter"), agent(COORDINATOR, "Coordinator")],
  });
  await plugin.definition.setup(harness.ctx);
});

describe("records", () => {
  it("lists every labelled record with project counts", async () => {
    const view = await harness.getData<RecordsView>(DATA_KEYS.records, { companyId: COMPANY });
    expect(view.total).toBe(6);
    expect(view.rows.map((row) => row.id)).toEqual([threeProposalIssue.id, "d1", "a1", "i1:bbbbbbbb", "i1:aaaaaaaa", "i1:cccccccc"]);
    expect(view.noProjectCount).toBe(1);
    expect(view.projects).toEqual([
      { id: PROJECT, name: "HL7 v2 auto-enrollment", count: 2 },
      { id: OTHER_PROJECT, name: "Shoulder registry", count: 3 },
    ]);
    expect(view.agents.map((entry) => entry.name).sort()).toEqual(["Arbiter", "Coordinator"]);
  });

  it("filters by the project label, and by no project", async () => {
    const one = await harness.getData<RecordsView>(DATA_KEYS.records, { companyId: COMPANY, project: PROJECT });
    expect(one.rows.map((row) => row.id)).toEqual([threeProposalIssue.id, "d1"]);
    const none = await harness.getData<RecordsView>(DATA_KEYS.records, { companyId: COMPANY, project: "none" });
    expect(none.rows.map((row) => row.id)).toEqual(["a1"]);
    expect(none.total).toBe(6);
  });

  it("pages through more record issues than one list call returns", async () => {
    const filler = Array.from({ length: ISSUE_PAGE_SIZE }, (_, index) => issue({ id: `f${index}`, kvLabels: { "arbitration.kind": "decision" } }));
    harness.seed({ issues: filler });
    const list = vi.spyOn(harness.ctx.issues, "list");
    const view = await harness.getData<RecordsView>(DATA_KEYS.records, { companyId: COMPANY });
    expect(view.total).toBe(ISSUE_PAGE_SIZE + 6);
    expect(list.mock.calls.map(([input]) => input.offset)).toEqual([0, ISSUE_PAGE_SIZE]);
  });

  it("lists only the record issues, and reads the agreement comments in one query instead of a list per issue", async () => {
    const list = vi.spyOn(harness.ctx.issues, "list");
    const listComments = vi.spyOn(harness.ctx.issues, "listComments");
    const view = await harness.getData<RecordsView>(DATA_KEYS.records, { companyId: COMPANY });
    expect(list.mock.calls.map(([input]) => input.kvLabel)).toEqual([[RECORD_ISSUE_FILTER]]);
    expect(listComments).not.toHaveBeenCalled();
    expect(db.statements.filter((sql) => sql === AGREEMENT_COMMENTS_SQL)).toHaveLength(1);
    expect(view.rows.find((row) => row.id === "i1:aaaaaaaa")).toMatchObject({
      commentId: "aaaaaaaa-0000-4000-8000-000000000001", party: "reviewer", about: "finding", at: "2026-12-07T09:00:00.000Z",
    });
  });

  it("still lists only records on a server that ignores the label filter", async () => {
    const list = harness.ctx.issues.list.bind(harness.ctx.issues);
    vi.spyOn(harness.ctx.issues, "list").mockImplementation((input) => list({ ...input, kvLabel: undefined }));
    const view = await harness.getData<RecordsView>(DATA_KEYS.records, { companyId: COMPANY });
    expect(view.total).toBe(6);
    expect(view.rows.map((row) => row.issueId)).not.toContain(plainIssue.id);
  });

  it("returns one page of the records that match the kind and review filters", async () => {
    const extra = Array.from({ length: RECORDS_PAGE_SIZE + 10 }, (_, index) =>
      issue({ id: `x${index}`, kvLabels: { "arbitration.kind": "decision", "arbitration.state": "decided" }, updatedAt: new Date(Date.UTC(2026, 10, 1, 0, index)) }));
    harness.seed({ issues: extra });
    const first = await harness.getData<RecordsView>(DATA_KEYS.records, { companyId: COMPANY });
    expect(first).toMatchObject({ total: 66, matches: 66, page: 1, pageSize: RECORDS_PAGE_SIZE });
    expect(first.rows).toHaveLength(RECORDS_PAGE_SIZE);
    const second = await harness.getData<RecordsView>(DATA_KEYS.records, { companyId: COMPANY, page: 2 });
    expect(second).toMatchObject({ matches: 66, page: 2 });
    expect([...first.rows, ...second.rows].map((row) => row.id)).toEqual(
      [threeProposalIssue.id, "d1", "a1", "i1:bbbbbbbb", "i1:aaaaaaaa", ...extra.map((row) => row.id).reverse(), "i1:cccccccc"],
    );
    const past = await harness.getData<RecordsView>(DATA_KEYS.records, { companyId: COMPANY, page: 9 });
    expect(past.page).toBe(2);
    expect(past.rows.map((row) => row.id)).toEqual(second.rows.map((row) => row.id));

    const audits = await harness.getData<RecordsView>(DATA_KEYS.records, { companyId: COMPANY, kind: "audit" });
    expect(audits).toMatchObject({ total: 66, matches: 1, page: 1 });
    expect(audits.rows.map((row) => row.id)).toEqual(["a1"]);

    await harness.performAction(ACTION_KEYS.review, { issueId: "a1", verdict: "approved" }, asUser);
    const approved = await harness.getData<RecordsView>(DATA_KEYS.records, { companyId: COMPANY, review: "approved" });
    expect(approved.rows.map((row) => row.id)).toEqual(["a1"]);
    const pending = await harness.getData<RecordsView>(DATA_KEYS.records, { companyId: COMPANY, review: "pending" });
    expect(pending.matches).toBe(65);
    const none = await harness.getData<RecordsView>(DATA_KEYS.records, { companyId: COMPANY, kind: "audit", review: "flagged" });
    expect(none).toMatchObject({ rows: [], matches: 0, page: 1, total: 66 });
  });

  it("refuses a page that isn't a whole number from 1, and a filter value it doesn't know", async () => {
    for (const page of [0, -1, 1.5, "2"]) {
      await expect(harness.getData(DATA_KEYS.records, { companyId: COMPANY, page })).rejects.toThrow("page must be a whole number from 1");
    }
    await expect(harness.getData(DATA_KEYS.records, { companyId: COMPANY, kind: "bogus" })).rejects.toThrow("kind must be one of");
    await expect(harness.getData(DATA_KEYS.records, { companyId: COMPANY, review: "bogus" })).rejects.toThrow("review must be one of");
  });

  it("names a project the company no longer lists", async () => {
    harness.seed({ issues: [issue({ id: "d9", kvLabels: { "arbitration.kind": "decision", "arbitration.project": "33333333-3333-4333-8333-333333333333" } })] });
    const view = await harness.getData<RecordsView>(DATA_KEYS.records, { companyId: COMPANY });
    expect(view.projects.at(-1)).toEqual({ id: "33333333-3333-4333-8333-333333333333", name: "Unknown project 33333333", count: 1 });
  });

  it("requires a company", async () => {
    await expect(harness.getData(DATA_KEYS.records, {})).rejects.toThrow("companyId is required");
  });
});

describe("exchange", () => {
  it("returns a decision's record, project name and exchange", async () => {
    const view = await harness.getData<ExchangeView>(DATA_KEYS.exchange, { companyId: COMPANY, issueId: "d1" });
    expect(view.record).toMatchObject({ id: "d1", state: "decided", option: "A" });
    expect(view.projectName).toBe("HL7 v2 auto-enrollment");
    expect(view.entries.map((entry) => entry.id)).toEqual(["d1:description", "c-verdict-1", "c-proposal-2", "c-verdict-2"]);
  });

  it("returns one agreement of an item issue, focused", async () => {
    const view = await harness.getData<ExchangeView>(DATA_KEYS.exchange, { companyId: COMPANY, issueId: "i1", comment: "aaaaaaaa" });
    expect(view.record).toMatchObject({ id: "i1:aaaaaaaa", party: "reviewer" });
    expect(view.projectName).toBe("Shoulder registry");
    expect(view.entries.filter((entry) => entry.focus)).toHaveLength(1);
  });

  it("refuses an issue with no record, an agreement without its comment, and a malformed comment id", async () => {
    await expect(harness.getData(DATA_KEYS.exchange, { companyId: COMPANY, issueId: "p1" })).rejects.toThrow("No Arbitration record");
    await expect(harness.getData(DATA_KEYS.exchange, { companyId: COMPANY, issueId: "i1" })).rejects.toThrow("name its comment");
    await expect(harness.getData(DATA_KEYS.exchange, { companyId: COMPANY, issueId: "i1", comment: "abc" })).rejects.toThrow("first 8 characters");
    await expect(harness.getData(DATA_KEYS.exchange, { companyId: COMPANY, issueId: "i1", comment: "eeeeeeee" })).rejects.toThrow("No agreement eeeeeeee");
  });

  it("refuses another company's issue", async () => {
    await expect(harness.getData(DATA_KEYS.exchange, { companyId: "company-2", issueId: "d1" })).rejects.toThrow("No Arbitration record");
  });
});

describe("parseProjectFilter", () => {
  it("reads all, none and a project id", () => {
    expect(parseProjectFilter(null)).toEqual({ kind: "all" });
    expect(parseProjectFilter("all")).toEqual({ kind: "all" });
    expect(parseProjectFilter("none")).toEqual({ kind: "none" });
    expect(parseProjectFilter(PROJECT)).toEqual({ kind: "project", projectId: PROJECT });
  });
});

describe("reviews", () => {
  it("lists every record as not reviewed before any review", async () => {
    const view = await harness.getData<RecordsView>(DATA_KEYS.records, { companyId: COMPANY });
    expect(view.rows.every((row) => row.review.state === "unreviewed")).toBe(true);
  });

  it("records a board user's review with the record as it stood, logs it, and shows it in both views", async () => {
    const result = await harness.performAction<ReviewResult>(ACTION_KEYS.review, { issueId: "d1", verdict: "approved", note: "Matches the ticket" }, asUser);
    expect(result.status.state).toBe("approved");
    expect(result.review).toMatchObject({
      issueId: "d1", commentPrefix: null, recordKind: "decision", recordState: "decided", recordProposal: 2, recordOption: "A",
      verdict: "approved", note: "Matches the ticket", reviewerUserId: "local-board",
    });
    expect(harness.activity).toEqual([
      expect.objectContaining({ message: REVIEW_ACTIVITY_ACTION, entityType: "issue", entityId: "d1", metadata: expect.objectContaining({ verdict: "approved", reviewId: result.review.id }) }),
    ]);
    const records = await harness.getData<RecordsView>(DATA_KEYS.records, { companyId: COMPANY });
    expect(records.rows.find((row) => row.id === "d1")?.review.state).toBe("approved");
    expect(records.rows.filter((row) => row.review.state === "unreviewed")).toHaveLength(5);
    const exchange = await harness.getData<ExchangeView>(DATA_KEYS.exchange, { companyId: COMPANY, issueId: "d1" });
    expect(exchange.record.review.state).toBe("approved");
    expect(exchange.reviews.map((entry) => entry.note)).toEqual(["Matches the ticket"]);
  });

  it("reviews one agreement of an item issue by its comment", async () => {
    await harness.performAction(ACTION_KEYS.review, { issueId: "i1", comment: "aaaaaaaa", verdict: "flagged" }, asUser);
    const records = await harness.getData<RecordsView>(DATA_KEYS.records, { companyId: COMPANY });
    expect(records.rows.filter((row) => row.issueId === "i1").map((row) => [row.commentPrefix, row.review.state])).toEqual([
      ["bbbbbbbb", "unreviewed"],
      ["aaaaaaaa", "flagged"],
      ["cccccccc", "unreviewed"],
    ]);
  });

  it("shows a review as changed once the record moves on", async () => {
    await harness.performAction(ACTION_KEYS.review, { issueId: "d1", verdict: "approved" }, asUser);
    harness.seed({ issues: [{ ...decisionIssue, kvLabels: { ...decisionIssue.kvLabels, "arbitration.state": "overruled" } }] });
    const exchange = await harness.getData<ExchangeView>(DATA_KEYS.exchange, { companyId: COMPANY, issueId: "d1" });
    expect(exchange.record.review.state).toBe("changed");
    expect(exchange.reviews).toHaveLength(1);
  });

  it("refuses an agent or the system, an unknown verdict and an issue with no record, writing nothing", async () => {
    await expect(harness.performAction(ACTION_KEYS.review, { issueId: "d1", verdict: "approved" }, { actor: { type: "agent", agentId: ARBITER }, companyId: COMPANY })).rejects.toThrow("Only a board user");
    await expect(harness.performAction(ACTION_KEYS.review, { issueId: "d1", verdict: "approved" }, { companyId: COMPANY })).rejects.toThrow("Only a board user");
    await expect(harness.performAction(ACTION_KEYS.review, { issueId: "d1", verdict: "maybe" }, asUser)).rejects.toThrow("verdict must be one of");
    await expect(harness.performAction(ACTION_KEYS.review, { issueId: "p1", verdict: "approved" }, asUser)).rejects.toThrow("No Arbitration record");
    expect(db.reviews).toHaveLength(0);
    expect(harness.activity).toHaveLength(0);
  });
});

describe("analysis", () => {
  const SYNOPSIS = [
    "## 1. Problem encountered",
    "Which release note covers the synthetic case; ask [@Arbiter](agent://agent-arbiter) if unsure.",
    "## 2. Rejected proposals",
    "### Proposal 1, rejected",
    "## 3. Approved proposal: proposal 3, Option A",
  ].join("\n");
  const decisionId = threeProposalIssue.id;

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-09T06:00:00.000Z") });
    await plugin.definition.onConfigChanged?.({ analysisEnabled: true }, { companyId: COMPANY });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  async function analyze(params: Record<string, unknown> = { issueId: decisionId }) {
    vi.setSystemTime(Date.now() + 60_000);
    return harness.performAction<AnalyzeResult>(ACTION_KEYS.analyze, params, asUser);
  }

  async function analyst() {
    return (await harness.ctx.agents.managed.get(ANALYST_AGENT_KEY, COMPANY)).agent!;
  }

  function finish(event: Omit<AgentSessionEvent, "sessionId" | "companyId" | "seq" | "stream" | "payload">) {
    const row = db.analyses.find((candidate) => candidate.run_id === event.runId)!;
    harness.simulateSessionEvent(String(row.session_id), { seq: 0, stream: "system", payload: null, ...event });
  }

  async function settledAs(analysisId: string, status: string) {
    await vi.waitFor(() => expect(db.analyses.find((row) => row.id === analysisId)?.status).toBe(status));
  }

  it("reads the settings switch, defaulting to on", () => {
    expect(analysisEnabled({})).toBe(true);
    expect(analysisEnabled({ analysisEnabled: false })).toBe(false);
  });

  it("offers Analyze on a decision only, with what the page needs to show it", async () => {
    const decision = await harness.getData<ExchangeView>(DATA_KEYS.exchange, { companyId: COMPANY, issueId: decisionId });
    expect(decision.analysis).toMatchObject({ latest: null, running: null, analyst: null, availability: { allowed: true, reason: null, confirmation: null } });
    const agreement = await harness.getData<ExchangeView>(DATA_KEYS.exchange, { companyId: COMPANY, issueId: "i1", comment: "aaaaaaaa" });
    expect(agreement.analysis).toBeNull();
    await expect(analyze({ issueId: "a1" })).rejects.toThrow("Only a decision can be analyzed");
  });

  it("creates the analyst, sends it the decision's exchange whole, and posts its reply as the analyst without waking anyone", async () => {
    const send = vi.spyOn(harness.ctx.agents.sessions, "sendMessage");
    const create = vi.spyOn(harness.ctx.agents.sessions, "create");
    const post = vi.spyOn(harness.ctx.issues, "createComment");
    const close = vi.spyOn(harness.ctx.agents.sessions, "close");
    const result = await analyze();
    const agent = await analyst();
    expect(agent).toMatchObject({ name: "Arbitration Analyst", adapterType: "claude_local", status: "idle" });
    expect(create).toHaveBeenCalledWith(agent.id, COMPANY, { taskKey: analysisTaskKey(result.analysisId), reason: "Arbitration decision analysis" });
    const prompt = send.mock.calls[0][2].prompt;
    expect(prompt).not.toContain("/comments?order=asc");
    expect(prompt).toContain(`<entry id="description" label="Proposal 1 (the issue's description)"`);
    expect(prompt).toContain('label="Verdict on proposal 3: decided, Option A"');
    const order = [threeProposalIssue.description!, ...threeProposalComments.map((entry) => entry.body)].map((body) => prompt.indexOf(body));
    expect(order.every((at) => at > 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(db.analyses).toEqual([expect.objectContaining({ id: result.analysisId, status: "running", run_id: result.runId, agent_id: agent.id, record_state: "decided", record_proposal: 3, record_option: "A", origin: "click", requested_by_user_id: "local-board" })]);

    finish({ runId: result.runId, eventType: "done", message: `Here it is.\n${SYNOPSIS}`, adapterSessionId: "claude-session-1", workspaceCwd: "/srv/workspaces/analyst" });
    await settledAs(result.analysisId, "done");

    expect(post).toHaveBeenCalledTimes(1);
    const [issueId, body, companyId, options] = post.mock.calls[0];
    expect([issueId, companyId, options]).toEqual([decisionId, COMPANY, { authorAgentId: agent.id }]);
    expect(options).not.toHaveProperty("actorUserId");
    expect(body.split("\n")[0]).toBe(`**Decision analysis** of proposal 3 of 3 (decided, Option A), requested by a board user. Arbitration Analyst, run ${result.runId.slice(0, 8)}.`);
    expect(body).not.toContain("agent://");
    expect(body).not.toContain("Here it is.");
    const commentId = (await post.mock.results[0].value).id;
    expect(db.analyses[0]).toMatchObject({ comment_id: commentId, error: null, conversation_closed_at: null, adapter_session_id: "claude-session-1", workspace_cwd: "/srv/workspaces/analyst" });
    expect(close).not.toHaveBeenCalled();
    expect(harness.activity).toEqual([
      expect.objectContaining({ message: ANALYSIS_ACTIVITY_ACTION, entityType: "issue", entityId: decisionId, metadata: expect.objectContaining({ analysisId: result.analysisId, commentId, analystAgentId: agent.id }) }),
    ]);

    const view = await harness.getData<ExchangeView>(DATA_KEYS.exchange, { companyId: COMPANY, issueId: decisionId });
    expect(view.entries.at(-1)).toMatchObject({ id: commentId, authorAgentId: agent.id, authorAgentName: "Arbitration Analyst" });
    expect(view.analysis).toMatchObject({ latest: { id: result.analysisId }, outOfDate: false, badges: { [commentId]: "current" } });
  });

  it("leaves an earlier analysis out of the next one's message and badges it superseded", async () => {
    const send = vi.spyOn(harness.ctx.agents.sessions, "sendMessage");
    const first = await analyze();
    finish({ runId: first.runId, eventType: "done", message: SYNOPSIS });
    await settledAs(first.analysisId, "done");
    const firstComment = String(db.analyses[0].comment_id);
    const second = await analyze();
    const prompt = send.mock.calls[1][2].prompt;
    expect(prompt).not.toContain(firstComment);
    expect(prompt).not.toContain("**Decision analysis**");
    expect(prompt).toContain("Its 1 earlier analysis is left out.");
    finish({ runId: second.runId, eventType: "done", message: SYNOPSIS });
    await settledAs(second.analysisId, "done");
    const view = await harness.getData<ExchangeView>(DATA_KEYS.exchange, { companyId: COMPANY, issueId: decisionId });
    expect(view.analysis?.badges).toEqual({ [String(db.analyses[1].comment_id)]: "current", [firstComment]: "superseded" });
    expect(view.analysis?.latest?.id).toBe(second.analysisId);
  });

  it("leaves out an analysis the plugin didn't record because the analyst wrote it", async () => {
    const agent = (await harness.ctx.agents.managed.reconcile(ANALYST_AGENT_KEY, COMPANY)).agent!;
    const unrecorded = comment({ id: "74d6fcf9-0000-4000-8000-000000000001", issueId: decisionId, authorAgentId: agent.id, body: "**Decision analysis** from an interrupted run", createdAt: new Date("2026-12-09T05:50:00Z") });
    const note = comment({ id: "74d6fcf9-0000-4000-8000-000000000002", issueId: decisionId, authorAgentId: COORDINATOR, body: "A coordinator note after the verdict", createdAt: new Date("2026-12-09T05:55:00Z") });
    harness.seed({ issueComments: [unrecorded, note] });
    const send = vi.spyOn(harness.ctx.agents.sessions, "sendMessage");
    await analyze();
    const prompt = send.mock.calls[0][2].prompt;
    expect(prompt).not.toContain(unrecorded.id);
    expect(prompt).not.toContain("interrupted run");
    expect(prompt).toContain("Its 1 earlier analysis is left out.");
    expect(prompt).toContain(`<entry id="${note.id}" label="Comment (no step label)" author="Coordinator" at="2026-12-09 05:55 UTC">\nA coordinator note after the verdict\n</entry>`);
  });

  it("refuses a click whose message is over the host's limit, with its size, before creating the analyst or starting a run", async () => {
    harness.seed({ issues: [{ ...threeProposalIssue, description: "x".repeat(PLUGIN_SESSION_MESSAGE_MAX_CHARS) }] });
    const create = vi.spyOn(harness.ctx.agents.sessions, "create");
    const send = vi.spyOn(harness.ctx.agents.sessions, "sendMessage");
    await expect(analyze()).rejects.toThrow(/^This decision's analysis message is \d+ characters, over the 100000 Paperclip passes to an agent$/);
    expect(create).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
    expect(db.analyses).toHaveLength(0);
    expect((await harness.ctx.agents.managed.get(ANALYST_AGENT_KEY, COMPANY)).agent).toBeNull();
  });

  it("posts nothing when the run ends with no reply text, or without the three headings", async () => {
    const post = vi.spyOn(harness.ctx.issues, "createComment");
    const empty = await analyze();
    finish({ runId: empty.runId, eventType: "done", message: null });
    await settledAs(empty.analysisId, "failed");
    const partial = await analyze();
    finish({ runId: partial.runId, eventType: "done", message: "## 1. Problem encountered\nOnly this." });
    await settledAs(partial.analysisId, "failed");
    expect(post).not.toHaveBeenCalled();
    expect(db.analyses.map((row) => row.error)).toEqual([
      expect.stringContaining("without a reply"),
      expect.stringContaining('"## 2. Rejected proposals"'),
    ]);
    const view = await harness.getData<ExchangeView>(DATA_KEYS.exchange, { companyId: COMPANY, issueId: decisionId });
    expect(view.analysis?.lastFailure?.id).toBe(partial.analysisId);
  });

  it("marks a failed run failed, keeps its session, and sends Analyze again to that session", async () => {
    const post = vi.spyOn(harness.ctx.issues, "createComment");
    const create = vi.spyOn(harness.ctx.agents.sessions, "create");
    const close = vi.spyOn(harness.ctx.agents.sessions, "close");
    const failed = await analyze();
    finish({ runId: failed.runId, eventType: "error", message: "Run timed_out" });
    await settledAs(failed.analysisId, "failed");
    expect(db.analyses[0].error).toBe("The analyst's run ended without a reply: Run timed_out.");
    expect(post).not.toHaveBeenCalled();
    expect(close).not.toHaveBeenCalled();
    const again = await analyze();
    expect(create).toHaveBeenCalledTimes(1);
    expect(db.analyses.find((row) => row.id === again.analysisId)?.session_id).toBe(db.analyses[0].session_id);
    finish({ runId: again.runId, eventType: "done", message: SYNOPSIS });
    await settledAs(again.analysisId, "done");
  });

  it("refuses a second analysis while one runs", async () => {
    await analyze();
    await expect(analyze()).rejects.toThrow("already running");
    expect(db.analyses).toHaveLength(1);
    const view = await harness.getData<ExchangeView>(DATA_KEYS.exchange, { companyId: COMPANY, issueId: decisionId });
    expect(view.analysis?.availability).toMatchObject({ allowed: false, reason: "An analysis of this decision is running." });
  });

  it.each([
    ["proposed", "Arbiter"],
    ["rejected", "coordinator"],
    ["reserved", "coordinator"],
    ["exhausted", "coordinator"],
    ["developer", "coordinator"],
  ] as const)("asks to confirm on a decision still %s, names the %s as its next reader, and sends nothing until confirmed", async (state, reader) => {
    const send = vi.spyOn(harness.ctx.agents.sessions, "sendMessage");
    harness.seed({ issues: [{ ...threeProposalIssue, kvLabels: { ...threeProposalIssue.kvLabels, "arbitration.state": state } }] });
    const view = await harness.getData<ExchangeView>(DATA_KEYS.exchange, { companyId: COMPANY, issueId: decisionId });
    expect(view.analysis?.availability.confirmation).toBe(confirmationQuestion(state));
    expect(view.analysis?.availability.confirmation).toContain(`The ${reader}'s next run on this issue`);
    await expect(analyze()).rejects.toThrow(confirmationRefusal(state)!);
    await expect(analyze()).rejects.toThrow(`confirm that the ${reader}'s next run on this issue`);
    expect(send).not.toHaveBeenCalled();
    expect(db.analyses).toHaveLength(0);
    const result = await analyze({ issueId: decisionId, confirmOpen: true });
    expect(db.analyses[0]).toMatchObject({ id: result.analysisId, record_state: state });
  });

  it.each(["answered", "overruled"] as const)("starts at once on a finished decision %s, with no confirmation", async (state) => {
    harness.seed({ issues: [{ ...threeProposalIssue, kvLabels: { ...threeProposalIssue.kvLabels, "arbitration.state": state } }] });
    const view = await harness.getData<ExchangeView>(DATA_KEYS.exchange, { companyId: COMPANY, issueId: decisionId });
    expect(view.analysis?.availability.confirmation).toBeNull();
    const result = await analyze();
    expect(db.analyses[0]).toMatchObject({ id: result.analysisId, record_state: state });
  });

  it("refuses an agent or the system, a company without saved settings, and one that switched analysis off", async () => {
    const options = (actor: Record<string, unknown> | undefined, companyId = COMPANY) => ({ actor, companyId });
    await expect(harness.performAction(ACTION_KEYS.analyze, { issueId: decisionId }, options({ type: "agent", agentId: ARBITER }))).rejects.toThrow("Only a board user");
    await expect(harness.performAction(ACTION_KEYS.analyze, { issueId: decisionId }, options(undefined))).rejects.toThrow("Only a board user");
    await expect(harness.performAction(ACTION_KEYS.analyze, { issueId: decisionId }, options(asUser.actor, "company-unsaved"))).rejects.toThrow("Save the Arbitration plugin's settings");
    await plugin.definition.onConfigChanged?.({ analysisEnabled: false }, { companyId: "company-off" });
    await expect(harness.performAction(ACTION_KEYS.analyze, { issueId: decisionId }, options(asUser.actor, "company-off"))).rejects.toThrow("switched off");
    expect(db.analyses).toHaveLength(0);
    expect(await harness.ctx.agents.managed.get(ANALYST_AGENT_KEY, COMPANY)).toMatchObject({ agent: null });
  });

  it("refuses while the analyst is paused, and says why on the page", async () => {
    const agent = (await harness.ctx.agents.managed.reconcile(ANALYST_AGENT_KEY, COMPANY)).agent!;
    harness.seed({ agents: [{ ...agent, status: "paused", pauseReason: "manual" }] });
    await expect(analyze()).rejects.toThrow("Arbitration Analyst is paused (manual).");
    const view = await harness.getData<ExchangeView>(DATA_KEYS.exchange, { companyId: COMPANY, issueId: decisionId });
    expect(view.analysis).toMatchObject({ analyst: { status: "paused" }, availability: { allowed: false, reason: "Arbitration Analyst is paused (manual)." } });
    expect(db.analyses).toHaveLength(0);
  });

  it("waits while Paperclip sets up a new analyst, then starts the analysis", async () => {
    const resolution = await harness.ctx.agents.managed.reconcile(ANALYST_AGENT_KEY, COMPANY);
    const preparing = { ...resolution.agent!, status: "paused" as const, pauseReason: null, lifecycleState: "preparing" as const };
    vi.spyOn(harness.ctx.agents.managed, "reconcile").mockResolvedValueOnce({ ...resolution, agent: preparing });
    const result = await analyze();
    expect(db.analyses).toEqual([expect.objectContaining({ id: result.analysisId, status: "running", agent_id: preparing.id })]);
  });

  it("says on the page when Paperclip is still setting up the analyst", async () => {
    const agent = (await harness.ctx.agents.managed.reconcile(ANALYST_AGENT_KEY, COMPANY)).agent!;
    harness.seed({ agents: [{ ...agent, status: "paused", pauseReason: null, lifecycleState: "verifying" }] });
    const view = await harness.getData<ExchangeView>(DATA_KEYS.exchange, { companyId: COMPANY, issueId: decisionId });
    expect(view.analysis?.availability).toMatchObject({ allowed: false, reason: "Paperclip is still setting up Arbitration Analyst. Try again in a minute." });
  });

  it("marks a running analysis failed when Paperclip refuses the wake", async () => {
    vi.spyOn(harness.ctx.agents.sessions, "sendMessage").mockRejectedValueOnce(new Error("Agent wakeup was skipped by heartbeat policy"));
    await expect(analyze()).rejects.toThrow("skipped by heartbeat policy");
    expect(db.analyses[0]).toMatchObject({ status: "failed", error: "Paperclip didn't start the analyst's run: Agent wakeup was skipped by heartbeat policy" });
  });

  async function moveAnalyst(fields: Record<string, unknown>) {
    const agent = (await harness.ctx.agents.managed.reconcile(ANALYST_AGENT_KEY, COMPANY)).agent!;
    harness.seed({ agents: [{ ...agent, ...fields }] });
    return agent;
  }

  it("refuses a click while the analyst is on the Paperclip Runner, before any run, and gives both board commands with its id", async () => {
    const create = vi.spyOn(harness.ctx.agents.sessions, "create");
    const send = vi.spyOn(harness.ctx.agents.sessions, "sendMessage");
    const agent = await moveAnalyst({ adapterType: "paperclip_runner", adapterConfig: { provider: "claude" } });
    const runner = `paperclipai agent update ${agent.id} --payload-json '{"runner":"legacy"}'`;
    const engine = `paperclipai agent update ${agent.id} --payload-json '{"adapterConfig":{"engine":"cli"}}'`;
    await expect(analyze()).rejects.toThrow(runner);
    expect(create).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
    expect(db.analyses).toHaveLength(0);
    const view = await harness.getData<ExchangeView>(DATA_KEYS.exchange, { companyId: COMPANY, issueId: decisionId });
    expect(view.analysis?.availability.allowed).toBe(false);
    expect(view.analysis?.availability.reason).toContain(runner);
    expect(view.analysis?.availability.reason).toContain(engine);
  });

  it("refuses a click while a claude_local analyst would run on the ACP engine, naming the engine command", async () => {
    const send = vi.spyOn(harness.ctx.agents.sessions, "sendMessage");
    const agent = await moveAnalyst({ adapterType: "claude_local", adapterConfig: { model: "claude-opus-5-5" } });
    await expect(analyze()).rejects.toThrow(`paperclipai agent update ${agent.id} --payload-json '{"adapterConfig":{"engine":"cli"}}'`);
    expect(send).not.toHaveBeenCalled();
    expect(db.analyses).toHaveLength(0);
  });

  it("starts a click's analysis on the CLI engine with the command a board user set", async () => {
    await moveAnalyst({ adapterType: "claude_local", adapterConfig: { engine: "cli", command: "/opt/claude/bin/claude", model: "claude-opus-5-5" } });
    const result = await analyze();
    expect(db.analyses).toEqual([expect.objectContaining({ id: result.analysisId, status: "running" })]);
  });

  it("streams each analysis's start and end to its company's channel", async () => {
    const open = vi.spyOn(harness.ctx.streams, "open");
    const emit = vi.spyOn(harness.ctx.streams, "emit");
    const channel = analysisStreamChannel(COMPANY);
    const done = await analyze();
    expect(open).toHaveBeenLastCalledWith(channel, COMPANY);
    expect(emit).toHaveBeenLastCalledWith(channel, { issueId: decisionId, analysisId: done.analysisId, status: "running", origin: "click" });
    finish({ runId: done.runId, eventType: "done", message: SYNOPSIS });
    await settledAs(done.analysisId, "done");
    await vi.waitFor(() => expect(emit).toHaveBeenLastCalledWith(channel, { issueId: decisionId, analysisId: done.analysisId, status: "done", origin: "click" }));
    const failed = await analyze();
    finish({ runId: failed.runId, eventType: "error", message: "Run failed" });
    await settledAs(failed.analysisId, "failed");
    await vi.waitFor(() => expect(emit).toHaveBeenLastCalledWith(channel, { issueId: decisionId, analysisId: failed.analysisId, status: "failed", origin: "click" }));
  });

  it("marks every running analysis interrupted when the worker starts again", async () => {
    const result = await analyze();
    await plugin.definition.setup(harness.ctx);
    expect(db.analyses[0]).toMatchObject({ id: result.analysisId, status: "interrupted", error: INTERRUPTED_BY_RESTART });
    const view = await harness.getData<ExchangeView>(DATA_KEYS.exchange, { companyId: COMPANY, issueId: decisionId });
    expect(view.analysis).toMatchObject({ running: null, lastFailure: { id: result.analysisId }, availability: { allowed: true } });
  });
});

describe("automatic analysis", () => {
  const SYNOPSIS = ["## 1. Problem encountered", "x", "## 2. Rejected proposals", "y", "## 3. Approved proposal: proposal 3, Option A", "z"].join("\n");
  const decisionId = threeProposalIssue.id;
  const DECIDED = threeProposalIssue.kvLabels;

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-09T08:00:00.000Z") });
    await plugin.definition.onConfigChanged?.({ analysisEnabled: true, automaticAnalysis: true }, { companyId: COMPANY });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  function labelled(labels: Record<string, string | null>) {
    const kvLabels = { ...DECIDED };
    for (const [key, value] of Object.entries(labels)) {
      if (value === null) delete kvLabels[key];
      else kvLabels[key] = value;
    }
    harness.seed({ issues: [{ ...threeProposalIssue, kvLabels }] });
  }

  async function updated(issueId = decisionId, companyId = COMPANY, eventId?: string) {
    vi.setSystemTime(Date.now() + 60_000);
    await harness.emit("issue.updated", { changes: { kvLabels: {} } }, { companyId, entityId: issueId, entityType: "issue", ...(eventId ? { eventId } : {}) });
  }

  function finish(runId: unknown, event: Partial<AgentSessionEvent> = {}) {
    const row = db.analyses.find((candidate) => candidate.run_id === runId)!;
    harness.simulateSessionEvent(String(row.session_id), { seq: 0, stream: "system", payload: null, runId: String(runId), eventType: "done", message: SYNOPSIS, ...event });
  }

  async function settled(index: number, status: string) {
    await vi.waitFor(() => expect(db.analyses[index]?.status).toBe(status));
  }

  it("is off unless the company's saved settings switch it on, and Analysis must be on too", async () => {
    expect(automaticAnalysisEnabled({})).toBe(false);
    expect(automaticAnalysisEnabled({ automaticAnalysis: true })).toBe(true);
    const send = vi.spyOn(harness.ctx.agents.sessions, "sendMessage");
    for (const config of [{ analysisEnabled: true }, { analysisEnabled: true, automaticAnalysis: false }, { analysisEnabled: false, automaticAnalysis: true }]) {
      await plugin.definition.onConfigChanged?.(config, { companyId: COMPANY });
      await updated();
    }
    await updated(decisionId, "company-unsaved");
    expect(send).not.toHaveBeenCalled();
    expect(db.analyses).toHaveLength(0);
    expect(await harness.ctx.agents.managed.get(ANALYST_AGENT_KEY, COMPANY)).toMatchObject({ agent: null });
  });

  it.each([
    ["decided", { "arbitration.state": "decided" }],
    ["answered", { "arbitration.state": "answered", "arbitration.option": null }],
    ["overruled", { "arbitration.state": "overruled" }],
    ["developer", { "arbitration.state": "developer", "arbitration.option": null }],
    ["reserved", { "arbitration.state": "reserved", "arbitration.option": null, "arbitration.category": "scope" }],
    ["exhausted", { "arbitration.state": "exhausted", "arbitration.option": null }],
  ] as const)("analyses a decision that reaches %s once, with no click or confirmation, and marks it automatic", async (state, labels) => {
    const send = vi.spyOn(harness.ctx.agents.sessions, "sendMessage");
    const post = vi.spyOn(harness.ctx.issues, "createComment");
    labelled(labels);
    await updated();
    expect(send).toHaveBeenCalledTimes(1);
    expect(db.analyses).toEqual([expect.objectContaining({ status: "running", origin: "automatic", requested_by_user_id: null, record_state: state })]);
    finish(db.analyses[0].run_id);
    await settled(0, "done");
    expect(post).toHaveBeenCalledTimes(1);
    const firstLine = post.mock.calls[0][1].split("\n")[0];
    expect(firstLine).toContain("started automatically when the decision reached this state");
    expect(firstLine.startsWith("<!--")).toBe(false);
    expect(post.mock.calls[0][3]).toEqual({ authorAgentId: db.analyses[0].agent_id });
    expect(harness.activity.at(-1)).toMatchObject({ metadata: expect.objectContaining({ origin: "automatic", requestedByUserId: null }) });
    const view = await harness.getData<ExchangeView>(DATA_KEYS.exchange, { companyId: COMPANY, issueId: decisionId });
    expect(view.analysis?.latest).toMatchObject({ origin: "automatic", requestedByUserId: null });
  });

  it("starts nothing for a state it doesn't list, an issue that isn't a decision, or one that is gone", async () => {
    const send = vi.spyOn(harness.ctx.agents.sessions, "sendMessage");
    for (const state of ["proposed", "rejected"]) {
      labelled({ "arbitration.state": state, "arbitration.option": null });
      await updated();
    }
    await updated(plainIssue.id);
    await updated(auditIssue.id);
    await updated("00000000-0000-4000-8000-000000000000");
    expect(send).not.toHaveBeenCalled();
    expect(db.analyses).toHaveLength(0);
  });

  it("analyses each state once: the same state again, a repeated event or the analysis's own comment starts nothing", async () => {
    const send = vi.spyOn(harness.ctx.agents.sessions, "sendMessage");
    await updated(decisionId, COMPANY, "event-1");
    await updated(decisionId, COMPANY, "event-1");
    await updated();
    expect(send).toHaveBeenCalledTimes(1);
    finish(db.analyses[0].run_id);
    await settled(0, "done");
    await harness.emit("issue.comment.created", { commentId: db.analyses[0].comment_id }, { companyId: COMPANY, entityId: decisionId, entityType: "issue" });
    await updated();
    expect(send).toHaveBeenCalledTimes(1);
    expect(db.analyses).toHaveLength(1);
  });

  it("counts a click's analysis of the same state as analysed", async () => {
    await plugin.definition.onConfigChanged?.({ analysisEnabled: true }, { companyId: COMPANY });
    const clicked = await harness.performAction<AnalyzeResult>(ACTION_KEYS.analyze, { issueId: decisionId }, asUser);
    finish(clicked.runId);
    await settled(0, "done");
    await plugin.definition.onConfigChanged?.({ analysisEnabled: true, automaticAnalysis: true }, { companyId: COMPANY });
    await updated();
    expect(db.analyses).toHaveLength(1);
  });

  it("waits for a running analysis, then analyses the state the decision moved to, and the earlier one shows superseded", async () => {
    await updated();
    expect(db.analyses).toHaveLength(1);
    labelled({ "arbitration.state": "overruled" });
    await updated();
    expect(db.analyses).toHaveLength(1);
    finish(db.analyses[0].run_id);
    await settled(0, "done");
    await vi.waitFor(() => expect(db.analyses).toHaveLength(2));
    expect(db.analyses[1]).toMatchObject({ status: "running", origin: "automatic", record_state: "overruled" });
    finish(db.analyses[1].run_id);
    await settled(1, "done");
    const view = await harness.getData<ExchangeView>(DATA_KEYS.exchange, { companyId: COMPANY, issueId: decisionId });
    expect(view.analysis?.badges).toEqual({ [String(db.analyses[1].comment_id)]: "current", [String(db.analyses[0].comment_id)]: "superseded" });
  });

  it("starts nothing more when the decision is still in the analysed state as its analysis ends, or the analysis fails", async () => {
    await updated();
    finish(db.analyses[0].run_id, { eventType: "error", message: "Run failed" });
    await settled(0, "failed");
    await updated();
    expect(db.analyses).toHaveLength(1);
  });

  it("records an automatic analysis whose message is over the host's limit as failed, with its size, and starts no run", async () => {
    harness.seed({ issues: [{ ...threeProposalIssue, description: "x".repeat(PLUGIN_SESSION_MESSAGE_MAX_CHARS) }] });
    const create = vi.spyOn(harness.ctx.agents.sessions, "create");
    const send = vi.spyOn(harness.ctx.agents.sessions, "sendMessage");
    await updated();
    expect(create).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
    expect(db.analyses).toEqual([expect.objectContaining({ status: "failed", origin: "automatic", error: expect.stringMatching(/^This decision's analysis message is \d+ characters, over the 100000 Paperclip passes to an agent$/) })]);
  });

  it("records an automatic analysis the lane guard refuses as failed, with the board command, and starts no run", async () => {
    const create = vi.spyOn(harness.ctx.agents.sessions, "create");
    const send = vi.spyOn(harness.ctx.agents.sessions, "sendMessage");
    const agent = (await harness.ctx.agents.managed.reconcile(ANALYST_AGENT_KEY, COMPANY)).agent!;
    harness.seed({ agents: [{ ...agent, adapterType: "paperclip_runner", adapterConfig: { provider: "claude" } }] });
    await updated();
    expect(create).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
    expect(db.analyses).toEqual([expect.objectContaining({ status: "failed", origin: "automatic", agent_id: agent.id, error: expect.stringContaining(`paperclipai agent update ${agent.id} --payload-json '{"runner":"legacy"}'`) })]);
    const view = await harness.getData<ExchangeView>(DATA_KEYS.exchange, { companyId: COMPANY, issueId: decisionId });
    expect(view.analysis?.lastFailure).toMatchObject({ origin: "automatic", status: "failed" });
    await updated();
    expect(db.analyses).toHaveLength(1);
  });
});

describe("the analyst's instructions from the settings", () => {
  const decisionId = threeProposalIssue.id;
  const VARIANT = "# Arbitration Analyst, variant D\n\nRead the message's exchange.\n";

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-09T12:00:00.000Z") });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  async function analyst() {
    return (await harness.ctx.agents.managed.get(ANALYST_AGENT_KEY, COMPANY)).agent;
  }

  async function analyze() {
    vi.setSystemTime(Date.now() + 60_000);
    return harness.performAction<AnalyzeResult>(ACTION_KEYS.analyze, { issueId: decisionId }, asUser);
  }

  it("fills the settings box with the shipped instructions, which the manifest also gives the analyst", () => {
    const schema = manifest.instanceConfigSchema as { properties: Record<string, Record<string, unknown>> };
    expect(schema.properties.analystInstructions.default).toBe(SHIPPED_ANALYST_INSTRUCTIONS);
    expect(manifest.agents![0].instructions?.content).toBe(SHIPPED_ANALYST_INSTRUCTIONS);
  });

  it("writes the saved instructions to the analyst when the settings are saved, and the shipped ones when the box is empty or not saved", async () => {
    const agent = (await harness.ctx.agents.managed.reconcile(ANALYST_AGENT_KEY, COMPANY)).agent!;
    expect(harness.getManagedAgentInstructions(agent.id)).toBe(SHIPPED_ANALYST_INSTRUCTIONS);
    await plugin.definition.onConfigChanged?.({ analysisEnabled: true, analystInstructions: VARIANT }, { companyId: COMPANY });
    expect(harness.getManagedAgentInstructions(agent.id)).toBe(VARIANT);
    await plugin.definition.onConfigChanged?.({ analysisEnabled: true, analystInstructions: "  \n" }, { companyId: COMPANY });
    expect(harness.getManagedAgentInstructions(agent.id)).toBe(SHIPPED_ANALYST_INSTRUCTIONS);
    await plugin.definition.onConfigChanged?.({ analysisEnabled: true, analystInstructions: VARIANT }, { companyId: COMPANY });
    await plugin.definition.onConfigChanged?.({ analysisEnabled: true }, { companyId: COMPANY });
    expect(harness.getManagedAgentInstructions(agent.id)).toBe(SHIPPED_ANALYST_INSTRUCTIONS);
  });

  it("creates no analyst when the settings are saved, and writes the saved instructions before the first analysis", async () => {
    await plugin.definition.onConfigChanged?.({ analysisEnabled: true, analystInstructions: VARIANT }, { companyId: COMPANY });
    expect(await analyst()).toBeNull();
    await analyze();
    expect(harness.getManagedAgentInstructions((await analyst())!.id)).toBe(VARIANT);
  });

  it("writes the saved instructions again before an analysis or a question, replacing an edit made on the analyst's page", async () => {
    await plugin.definition.onConfigChanged?.({ analysisEnabled: true, analystInstructions: VARIANT }, { companyId: COMPANY });
    const first = await analyze();
    const agent = (await analyst())!;
    const row = db.analyses.find((candidate) => candidate.id === first.analysisId)!;
    harness.simulateSessionEvent(String(row.session_id), { seq: 0, stream: "system", payload: null, runId: first.runId, eventType: "done",
      message: ["## 1. Problem encountered", "x", "## 2. Rejected proposals", "y", "## 3. Approved proposal: proposal 3, Option A", "z"].join("\n") });
    await vi.waitFor(() => expect(row.status).toBe("done"));

    await harness.ctx.agents.managed.setInstructions(ANALYST_AGENT_KEY, COMPANY, "# Edited on the agent page\n");
    vi.setSystemTime(Date.now() + 60_000);
    await harness.performAction<AskResult>(ACTION_KEYS.ask, { issueId: decisionId, analysisId: first.analysisId, question: "Why?" }, asUser);
    expect(harness.getManagedAgentInstructions(agent.id)).toBe(VARIANT);
  });

  it("reports the shipped instructions and no analyst while the settings hold no text and no analysis has created the analyst", async () => {
    await plugin.definition.onConfigChanged?.({ analysisEnabled: true }, { companyId: COMPANY });
    const view = await harness.getData<InstructionsView>(DATA_KEYS.instructions, { companyId: COMPANY });
    expect(view).toEqual({ source: "shipped", instructions: SHIPPED_ANALYST_INSTRUCTIONS, entryFile: "AGENTS.md", maxChars: 100_000, analyst: null });
    expect(await analyst()).toBeNull();
  });

  it("reports the saved instructions and the analyst they are written to, and the shipped ones again once the box is emptied", async () => {
    const agent = (await harness.ctx.agents.managed.reconcile(ANALYST_AGENT_KEY, COMPANY)).agent!;
    await plugin.definition.onConfigChanged?.({ analysisEnabled: true, analystInstructions: VARIANT }, { companyId: COMPANY });
    const saved = await harness.getData<InstructionsView>(DATA_KEYS.instructions, { companyId: COMPANY });
    expect(saved).toEqual({ source: "saved", instructions: VARIANT, entryFile: "AGENTS.md", maxChars: 100_000, analyst: { id: agent.id, name: agent.name, status: agent.status } });
    expect(harness.getManagedAgentInstructions(agent.id)).toBe(saved.instructions);

    await plugin.definition.onConfigChanged?.({ analysisEnabled: true, analystInstructions: "" }, { companyId: COMPANY });
    const emptied = await harness.getData<InstructionsView>(DATA_KEYS.instructions, { companyId: COMPANY });
    expect(emptied).toMatchObject({ source: "shipped", instructions: SHIPPED_ANALYST_INSTRUCTIONS });
    expect(harness.getManagedAgentInstructions(agent.id)).toBe(SHIPPED_ANALYST_INSTRUCTIONS);
  });

  it("refuses a click when Paperclip doesn't save the instructions, and only logs a failed write after a settings save", async () => {
    await plugin.definition.onConfigChanged?.({ analysisEnabled: true, analystInstructions: VARIANT }, { companyId: COMPANY });
    await harness.ctx.agents.managed.reconcile(ANALYST_AGENT_KEY, COMPANY);
    const write = vi.spyOn(harness.ctx.agents.managed, "setInstructions").mockRejectedValue(new Error("Instructions changed since the base revision"));
    const send = vi.spyOn(harness.ctx.agents.sessions, "sendMessage");
    await expect(analyze()).rejects.toThrow("Paperclip didn't save the analyst's instructions from the plugin's settings: Instructions changed since the base revision");
    expect(send).not.toHaveBeenCalled();
    await expect(plugin.definition.onConfigChanged?.({ analysisEnabled: true }, { companyId: COMPANY })).resolves.toBeUndefined();
    expect(harness.logs.at(-1)).toMatchObject({ level: "warn", message: "arbitration couldn't write the analyst's instructions after a settings change" });
    write.mockRestore();
  });
});

describe("questions about an analysis", () => {
  const SYNOPSIS = ["## 1. Problem encountered", "x", "## 2. Rejected proposals", "y", "## 3. Approved proposal: proposal 3, Option A", "z"].join("\n");
  const decisionId = threeProposalIssue.id;

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-09T10:00:00.000Z") });
    await plugin.definition.onConfigChanged?.({ analysisEnabled: true }, { companyId: COMPANY });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  function endRun(sessionId: unknown, event: Partial<AgentSessionEvent>) {
    harness.simulateSessionEvent(String(sessionId), { seq: 0, stream: "system", payload: null, runId: "run-x", eventType: "done", message: SYNOPSIS, ...event });
  }

  async function analyzed(session = "claude-a1"): Promise<{ analysisId: string; sessionId: string }> {
    vi.setSystemTime(Date.now() + 60_000);
    const result = await harness.performAction<AnalyzeResult>(ACTION_KEYS.analyze, { issueId: decisionId }, asUser);
    const row = db.analyses.find((candidate) => candidate.id === result.analysisId)!;
    endRun(row.session_id, { runId: result.runId, adapterSessionId: session, workspaceCwd: "/srv/workspaces/analyst" });
    await vi.waitFor(() => expect(row.status).toBe("done"));
    return { analysisId: result.analysisId, sessionId: String(row.session_id) };
  }

  async function ask(analysisId: string, question = "Why not Option B?") {
    vi.setSystemTime(Date.now() + 60_000);
    return harness.performAction<AskResult>(ACTION_KEYS.ask, { issueId: decisionId, analysisId, question }, asUser);
  }

  async function exchange() {
    return harness.getData<ExchangeView>(DATA_KEYS.exchange, { companyId: COMPANY, issueId: decisionId });
  }

  it("keeps a done analysis's conversation open, and a newer done analysis closes it unless it continued that conversation", async () => {
    const close = vi.spyOn(harness.ctx.agents.sessions, "close");
    const first = await analyzed();
    expect(close).not.toHaveBeenCalled();
    const failed = await harness.performAction<AnalyzeResult>(ACTION_KEYS.analyze, { issueId: decisionId }, asUser);
    const failedRow = db.analyses.find((row) => row.id === failed.analysisId)!;
    endRun(failedRow.session_id, { runId: failed.runId, eventType: "error", message: "Run failed" });
    await vi.waitFor(() => expect(failedRow.status).toBe("failed"));
    const retry = await harness.performAction<AnalyzeResult>(ACTION_KEYS.analyze, { issueId: decisionId }, asUser);
    const retryRow = db.analyses.find((row) => row.id === retry.analysisId)!;
    expect(retryRow.session_id).toBe(failedRow.session_id);
    endRun(retryRow.session_id, { runId: retry.runId, adapterSessionId: "claude-a3" });
    await vi.waitFor(() => expect(retryRow.status).toBe("done"));
    await vi.waitFor(() => expect(close).toHaveBeenCalledWith(first.sessionId, COMPANY));
    expect(close).toHaveBeenCalledTimes(1);
    expect(db.analyses.find((row) => row.id === first.analysisId)?.conversation_closed_at).not.toBeNull();
    expect(retryRow.conversation_closed_at).toBeNull();
    expect(failedRow.conversation_closed_at).toBeNull();
    const view = await exchange();
    expect(view.conversation).toMatchObject({ analysisId: retry.analysisId, open: true, ask: { allowed: true } });
  });

  it("continues the analysis's own conversation, saves the answer with the question, posts nothing, logs it and streams it", async () => {
    const { analysisId, sessionId } = await analyzed();
    const create = vi.spyOn(harness.ctx.agents.sessions, "create");
    const send = vi.spyOn(harness.ctx.agents.sessions, "sendMessage");
    const post = vi.spyOn(harness.ctx.issues, "createComment");
    const emit = vi.spyOn(harness.ctx.streams, "emit");
    const result = await ask(analysisId);
    expect(create).not.toHaveBeenCalled();
    expect(send).toHaveBeenCalledWith(sessionId, COMPANY, expect.objectContaining({ reason: "Arbitration decision question" }));
    const prompt = send.mock.calls[0][2].prompt;
    expect(prompt).toContain("A board user asks about this Arbitration decision and your analysis of it.");
    expect(prompt.endsWith("## Question\nWhy not Option B?")).toBe(true);
    expect(db.questions).toEqual([expect.objectContaining({ id: result.questionId, analysis_id: analysisId, status: "running", run_id: result.runId, asked_by_user_id: "local-board" })]);
    expect(emit).toHaveBeenLastCalledWith(analysisStreamChannel(COMPANY), expect.objectContaining({ analysisId, questionId: result.questionId, status: "running" }));
    const running = await exchange();
    expect(running.conversation).toMatchObject({ running: { id: result.questionId }, ask: { allowed: false, reason: QUESTION_RUNNING } });
    expect(running.analysis?.availability).toMatchObject({ allowed: false, reason: QUESTION_RUNNING });

    endRun(sessionId, { runId: result.runId, message: "Because [@Arbiter](agent://agent-arbiter) rejected it.", adapterSessionId: "claude-a1-later", workspaceCwd: "/srv/workspaces/analyst" });
    await vi.waitFor(() => expect(db.questions[0].status).toBe("done"));
    expect(db.questions[0]).toMatchObject({ answer: "Because Arbiter rejected it.", error: null });
    expect(post).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(db.analyses.find((row) => row.id === analysisId)).toMatchObject({ adapter_session_id: "claude-a1-later", conversation_closed_at: null }));
    await vi.waitFor(() => expect(emit).toHaveBeenLastCalledWith(analysisStreamChannel(COMPANY), expect.objectContaining({ questionId: result.questionId, status: "done" })));
    expect(harness.activity.at(-1)).toMatchObject({
      message: QUESTION_ACTIVITY_ACTION, entityType: "issue", entityId: decisionId,
      metadata: { questionId: result.questionId, analysisId, runId: result.runId, askedByUserId: "local-board" },
    });
    expect(JSON.stringify(harness.activity.at(-1))).not.toContain("Why not Option B?");
    const view = await exchange();
    expect(view.conversation?.threads[analysisId]).toEqual([expect.objectContaining({ question: "Why not Option B?", answer: "Because Arbiter rejected it.", status: "done" })]);
    expect(view.conversation?.terminalCommands[analysisId]).toBe("cd /srv/workspaces/analyst && claude --resume claude-a1-later --fork-session");
  });

  it("puts the comments added since the analysis into the question whole, leaving out analyses the plugin didn't record", async () => {
    const { analysisId } = await analyzed();
    const agent = (await harness.ctx.agents.managed.get(ANALYST_AGENT_KEY, COMPANY)).agent!;
    harness.seed({ issueComments: [
      comment({ id: "c-added-note", issueId: decisionId, authorAgentId: COORDINATOR, body: "The developer asked for Option B after all", createdAt: new Date("2026-12-09T11:00:00Z") }),
      comment({ id: "c-unrecorded-analysis", issueId: decisionId, authorAgentId: agent.id, body: "**Decision analysis** nobody recorded", createdAt: new Date("2026-12-09T11:05:00Z") }),
    ] });
    const send = vi.spyOn(harness.ctx.agents.sessions, "sendMessage");
    await ask(analysisId);
    const prompt = send.mock.calls[0][2].prompt;
    expect(prompt).toContain('- 1 comment was added since, under "Comments added since your analysis": read it first.');
    expect(prompt).toContain('## Comments added since your analysis\n<entry id="c-added-note" label="Comment (no step label)" author="Coordinator" at="2026-12-09 11:00 UTC">\nThe developer asked for Option B after all\n</entry>');
    expect(prompt).not.toContain("c-unrecorded-analysis");
    expect(prompt).not.toContain("nobody recorded");
    expect(prompt).not.toContain("/comments?order=asc");
  });

  it("records an empty reply or a failed run as a failed question", async () => {
    const { analysisId, sessionId } = await analyzed();
    const empty = await ask(analysisId);
    endRun(sessionId, { runId: empty.runId, message: null });
    await vi.waitFor(() => expect(db.questions[0].status).toBe("failed"));
    expect(db.questions[0].error).toContain("without a reply");
    const failed = await ask(analysisId);
    endRun(sessionId, { runId: failed.runId, eventType: "error", message: "Run timed_out" });
    await vi.waitFor(() => expect(db.questions.find((row) => row.id === failed.questionId)?.status).toBe("failed"));
    expect(db.questions.find((row) => row.id === failed.questionId)?.error).toBe("The analyst's run ended without an answer: Run timed_out.");
    expect(harness.activity.filter((entry) => entry.message === QUESTION_ACTIVITY_ACTION)).toHaveLength(0);
  });

  it("refuses an agent, an empty or long question, an earlier analysis, a running question or analysis, analysis off and a paused analyst", async () => {
    const send = vi.spyOn(harness.ctx.agents.sessions, "sendMessage");
    const first = await analyzed();
    const second = await analyzed("claude-a2");
    send.mockClear();
    const params = { issueId: decisionId, analysisId: second.analysisId, question: "Why?" };
    await expect(harness.performAction(ACTION_KEYS.ask, params, { actor: { type: "agent", agentId: ARBITER }, companyId: COMPANY })).rejects.toThrow("Only a board user");
    await expect(harness.performAction(ACTION_KEYS.ask, { ...params, question: " " }, asUser)).rejects.toThrow("Write a question first.");
    await expect(harness.performAction(ACTION_KEYS.ask, { ...params, question: "x".repeat(4001) }, asUser)).rejects.toThrow("at most 4000 characters");
    await expect(ask(first.analysisId)).rejects.toThrow(NOT_NEWEST_ANALYSIS);
    const running = await ask(second.analysisId);
    await expect(ask(second.analysisId)).rejects.toThrow(QUESTION_RUNNING);
    await expect(harness.performAction(ACTION_KEYS.analyze, { issueId: decisionId }, asUser)).rejects.toThrow(QUESTION_RUNNING);
    endRun(second.sessionId, { runId: running.runId, message: "Answer." });
    await vi.waitFor(() => expect(db.questions[0].status).toBe("done"));
    const analysing = await harness.performAction<AnalyzeResult>(ACTION_KEYS.analyze, { issueId: decisionId }, asUser);
    await expect(ask(second.analysisId)).rejects.toThrow("An analysis of this decision is running.");
    const row = db.analyses.find((candidate) => candidate.id === analysing.analysisId)!;
    endRun(row.session_id, { runId: analysing.runId, eventType: "error", message: "Run failed" });
    await vi.waitFor(() => expect(row.status).toBe("failed"));
    await plugin.definition.onConfigChanged?.({ analysisEnabled: false }, { companyId: COMPANY });
    await expect(ask(second.analysisId)).rejects.toThrow("switched off");
    await plugin.definition.onConfigChanged?.({ analysisEnabled: true }, { companyId: COMPANY });
    const agent = (await harness.ctx.agents.managed.get(ANALYST_AGENT_KEY, COMPANY)).agent!;
    harness.seed({ agents: [{ ...agent, status: "paused", pauseReason: "manual" }] });
    await expect(ask(second.analysisId)).rejects.toThrow("Arbitration Analyst is paused (manual).");
    expect(send).toHaveBeenCalledTimes(2);
    expect(db.questions).toHaveLength(1);
  });

  it("ends the conversation on request: closes the session, logs it, keeps the thread read only and refuses another question", async () => {
    const { analysisId, sessionId } = await analyzed();
    const asked = await ask(analysisId);
    await expect(harness.performAction(ACTION_KEYS.endConversation, { issueId: decisionId, analysisId }, asUser)).rejects.toThrow(QUESTION_RUNNING);
    endRun(sessionId, { runId: asked.runId, message: "Answer." });
    await vi.waitFor(() => expect(db.questions[0].status).toBe("done"));
    const close = vi.spyOn(harness.ctx.agents.sessions, "close");
    await expect(harness.performAction(ACTION_KEYS.endConversation, { issueId: decisionId, analysisId }, { actor: { type: "agent", agentId: ARBITER }, companyId: COMPANY })).rejects.toThrow("Only a board user");
    const ended = await harness.performAction<EndConversationResult>(ACTION_KEYS.endConversation, { issueId: decisionId, analysisId }, asUser);
    expect(close).toHaveBeenCalledWith(sessionId, COMPANY);
    expect(ended).toEqual({ analysisId, conversationClosedAt: expect.any(String) });
    expect(harness.activity.at(-1)).toMatchObject({ message: CONVERSATION_ENDED_ACTIVITY_ACTION, entityId: decisionId, metadata: { analysisId, endedByUserId: "local-board" } });
    const view = await exchange();
    expect(view.conversation).toMatchObject({ open: false, ask: { allowed: false, reason: CONVERSATION_ENDED }, end: { allowed: false } });
    expect(view.conversation?.threads[analysisId]).toHaveLength(1);
    expect(view.conversation?.terminalCommands[analysisId]).toBe("cd /srv/workspaces/analyst && claude --resume claude-a1 --fork-session");
    await expect(ask(analysisId)).rejects.toThrow(CONVERSATION_ENDED);
  });

  it("marks the conversation ended when Paperclip no longer has the session", async () => {
    const { analysisId, sessionId } = await analyzed();
    await harness.ctx.agents.sessions.close(sessionId, COMPANY);
    await expect(ask(analysisId)).rejects.toThrow(CONVERSATION_ENDED);
    expect(db.questions[0]).toMatchObject({ status: "failed", error: CONVERSATION_ENDED });
    expect(db.analyses.find((row) => row.id === analysisId)?.conversation_closed_at).not.toBeNull();
  });

  it("makes Automatic Analysis wait for a running question, then checks the decision again", async () => {
    const { analysisId, sessionId } = await analyzed();
    await plugin.definition.onConfigChanged?.({ analysisEnabled: true, automaticAnalysis: true }, { companyId: COMPANY });
    const asked = await ask(analysisId);
    harness.seed({ issues: [{ ...threeProposalIssue, kvLabels: { ...threeProposalIssue.kvLabels, "arbitration.state": "overruled" } }] });
    await harness.emit("issue.updated", { changes: {} }, { companyId: COMPANY, entityId: decisionId, entityType: "issue" });
    expect(db.analyses).toHaveLength(1);
    endRun(sessionId, { runId: asked.runId, message: "Answer." });
    await vi.waitFor(() => expect(db.analyses).toHaveLength(2));
    expect(db.analyses[1]).toMatchObject({ status: "running", origin: "automatic", record_state: "overruled" });
  });

  it("marks every running question interrupted when the worker starts again", async () => {
    const { analysisId } = await analyzed();
    await ask(analysisId);
    await plugin.definition.setup(harness.ctx);
    expect(db.questions[0]).toMatchObject({ status: "interrupted", error: QUESTION_INTERRUPTED_BY_RESTART });
  });
});

describe("analyses whose result wasn't saved", () => {
  const SYNOPSIS = ["## 1. Problem encountered", "x", "## 2. Rejected proposals", "y", "## 3. Approved proposal: proposal 3, Option A", "z"].join("\n");
  const decisionId = threeProposalIssue.id;

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-09T12:00:00.000Z") });
    await plugin.definition.onConfigChanged?.({ analysisEnabled: true }, { companyId: COMPANY });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("records a posted analysis when its save failed, the first time the record page loads it, and leaves the others alone", async () => {
    const result = await harness.performAction<AnalyzeResult>(ACTION_KEYS.analyze, { issueId: decisionId }, asUser);
    const row = db.analyses[0];
    db.failNext("SET status = $2", 1);
    harness.simulateSessionEvent(String(row.session_id), { seq: 0, stream: "system", payload: null, runId: result.runId, eventType: "done", message: SYNOPSIS });
    await vi.waitFor(() => expect(harness.logs.some((entry) => entry.message === "arbitration kept a result it couldn't save")).toBe(true));
    await plugin.definition.setup(harness.ctx);
    expect(row.status).toBe("interrupted");
    const other = { ...row, id: "99999999-0000-4000-8000-000000000009", run_id: "99999999-0000-4000-8000-00000000run9", status: "failed", created_at: "2026-12-09T12:30:00.000Z" };
    db.analyses.push(other);
    const comments = await harness.ctx.issues.listComments(decisionId, COMPANY);
    const posted = comments.find((comment) => comment.body.startsWith("**Decision analysis**"))!;
    expect(posted.body.split("\n")[0].endsWith(`run ${result.runId.slice(0, 8)}.`)).toBe(true);

    const view = await harness.getData<ExchangeView>(DATA_KEYS.exchange, { companyId: COMPANY, issueId: decisionId });
    expect(row).toMatchObject({ status: "done", comment_id: posted.id, error: null });
    expect(other.status).toBe("failed");
    expect(view.analysis).toMatchObject({ latest: { id: result.analysisId, commentId: posted.id }, lastFailure: { id: other.id } });
    expect(harness.activity.filter((entry) => entry.message === ANALYSIS_ACTIVITY_ACTION)).toEqual([
      expect.objectContaining({ metadata: expect.objectContaining({ analysisId: result.analysisId, commentId: posted.id, recordedFromPostedComment: true }) }),
    ]);
    await harness.getData<ExchangeView>(DATA_KEYS.exchange, { companyId: COMPANY, issueId: decisionId });
    expect(harness.activity.filter((entry) => entry.message === ANALYSIS_ACTIVITY_ACTION)).toHaveLength(1);
  });

  it("keeps an answer whose save failed and saves it at the company's next page load", async () => {
    const analysis = await harness.performAction<AnalyzeResult>(ACTION_KEYS.analyze, { issueId: decisionId }, asUser);
    const row = db.analyses[0];
    harness.simulateSessionEvent(String(row.session_id), { seq: 0, stream: "system", payload: null, runId: analysis.runId, eventType: "done", message: SYNOPSIS });
    await vi.waitFor(() => expect(row.status).toBe("done"));
    vi.setSystemTime(Date.now() + 60_000);
    const asked = await harness.performAction<AskResult>(ACTION_KEYS.ask, { issueId: decisionId, analysisId: analysis.analysisId, question: "Why?" }, asUser);
    db.failNext("analysis_questions SET status = $2", 1);
    harness.simulateSessionEvent(String(row.session_id), { seq: 0, stream: "system", payload: null, runId: asked.runId, eventType: "done", message: "Because." });
    await vi.waitFor(() => expect(harness.logs.some((entry) => entry.message === "arbitration kept a result it couldn't save")).toBe(true));
    expect(db.questions[0].status).toBe("running");
    await harness.getData<RecordsView>(DATA_KEYS.records, { companyId: "company-other" });
    expect(db.questions[0].status).toBe("running");
    const view = await harness.getData<ExchangeView>(DATA_KEYS.exchange, { companyId: COMPANY, issueId: decisionId });
    expect(db.questions[0]).toMatchObject({ status: "done", answer: "Because." });
    expect(view.conversation?.threads[analysis.analysisId]).toEqual([expect.objectContaining({ status: "done", answer: "Because." })]);
    expect(harness.activity.at(-1)).toMatchObject({ message: QUESTION_ACTIVITY_ACTION });
  });
});

describe("latest", () => {
  async function latest(params: Record<string, unknown> = {}) {
    return harness.getData<LatestView>(DATA_KEYS.latest, { companyId: COMPANY, ...params });
  }

  it("returns the newest record of any kind with its page's view and the number of matches", async () => {
    const view = await latest();
    expect(view).toMatchObject({ matches: 6, record: { id: threeProposalIssue.id, kind: "decision", review: { state: "unreviewed" } } });
    expect(view.exchange?.record.id).toBe(threeProposalIssue.id);
    expect(view.exchange?.entries.length).toBeGreaterThan(1);
    expect(view.exchange).toHaveProperty("analysis");
    expect(view.exchange).toHaveProperty("conversation");
  });

  it("applies the state, kind, review and project filters alone and combined", async () => {
    expect((await latest({ state: "ruled" })).record?.id).toBe("a1");
    expect((await latest({ state: "decided" })).matches).toBe(2);
    expect((await latest({ kind: "agreement" })).record?.id).toBe("i1:bbbbbbbb");
    expect((await latest({ project: "none" })).record?.id).toBe("a1");
    expect((await latest({ project: PROJECT })).record?.id).toBe(threeProposalIssue.id);
    await harness.performAction(ACTION_KEYS.review, { issueId: threeProposalIssue.id, verdict: "approved" }, asUser);
    expect((await latest({ review: "approved" })).record?.id).toBe(threeProposalIssue.id);
    expect((await latest({ state: "decided", review: "pending" })).record?.id).toBe("d1");
    expect((await latest({ kind: "decision", project: OTHER_PROJECT }))).toEqual({ matches: 0, record: null, exchange: null });
  });

  it("refuses an unknown value with the accepted ones", async () => {
    await expect(latest({ state: "maybe" })).rejects.toThrow("state must be one of: proposed, decided, rejected, reserved, exhausted, developer, answered, overruled, pending, ruled");
    await expect(latest({ kind: "ticket" })).rejects.toThrow("kind must be one of: all, decision, audit, agreement");
    await expect(latest({ review: "maybe" })).rejects.toThrow("review must be one of: all, pending, approved, flagged");
  });
});
