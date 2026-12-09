import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentSessionEvent } from "@paperclipai/plugin-sdk";
import { createTestHarness, type TestHarness } from "@paperclipai/plugin-sdk/testing";
import { ACTION_KEYS, ANALYST_AGENT_KEY, DATA_KEYS, analysisStreamChannel } from "../src/constants.js";
import manifest from "../src/manifest.js";
import plugin, { ISSUE_PAGE_SIZE, analysisEnabled, analysisTaskKey, automaticAnalysisEnabled, parseProjectFilter } from "../src/worker.js";
import { ANALYSIS_ACTIVITY_ACTION, INTERRUPTED_BY_RESTART, confirmationQuestion, confirmationRefusal } from "../src/analysis.js";
import { REVIEW_ACTIVITY_ACTION } from "../src/reviews.js";
import type { AnalyzeResult, ExchangeView, RecordsView, ReviewResult } from "../src/views.js";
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
  db = memoryDb(harness.ctx.db.namespace);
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

  it("pages through more issues than one list call returns", async () => {
    const filler = Array.from({ length: ISSUE_PAGE_SIZE }, (_, index) => issue({ id: `f${index}` }));
    harness.seed({ issues: filler });
    const view = await harness.getData<RecordsView>(DATA_KEYS.records, { companyId: COMPANY });
    expect(view.total).toBe(6);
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

  function finish(event: Omit<AgentSessionEvent, "sessionId" | "seq" | "stream" | "payload">) {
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

  it("creates the analyst, sends it an index of the decision, and posts its reply as the analyst without waking anyone", async () => {
    const send = vi.spyOn(harness.ctx.agents.sessions, "sendMessage");
    const create = vi.spyOn(harness.ctx.agents.sessions, "create");
    const post = vi.spyOn(harness.ctx.issues, "createComment");
    const close = vi.spyOn(harness.ctx.agents.sessions, "close");
    const result = await analyze();
    const agent = await analyst();
    expect(agent).toMatchObject({ name: "Arbitration Analyst", adapterType: "claude_local", status: "idle" });
    expect(create).toHaveBeenCalledWith(agent.id, COMPANY, { taskKey: analysisTaskKey(result.analysisId), reason: "Arbitration decision analysis" });
    const prompt = send.mock.calls[0][2].prompt;
    expect(prompt).toContain(`GET /api/issues/${decisionId}/comments?order=asc`);
    expect(prompt).toContain("Verdict on proposal 3: decided, Option A");
    expect(db.analyses).toEqual([expect.objectContaining({ id: result.analysisId, status: "running", run_id: result.runId, agent_id: agent.id, record_state: "decided", record_proposal: 3, record_option: "A", origin: "click", requested_by_user_id: "local-board" })]);

    finish({ runId: result.runId, eventType: "done", message: `Here it is.\n${SYNOPSIS}` });
    await settledAs(result.analysisId, "done");

    expect(post).toHaveBeenCalledTimes(1);
    const [issueId, body, companyId, options] = post.mock.calls[0];
    expect([issueId, companyId, options]).toEqual([decisionId, COMPANY, { authorAgentId: agent.id }]);
    expect(options).not.toHaveProperty("actorUserId");
    expect(body.split("\n")[0]).toBe(`**Decision analysis** of proposal 3 of 3 (decided, Option A), requested by a board user. Arbitration Analyst, run ${result.runId.slice(0, 8)}.`);
    expect(body).not.toContain("agent://");
    expect(body).not.toContain("Here it is.");
    const commentId = (await post.mock.results[0].value).id;
    expect(db.analyses[0]).toMatchObject({ comment_id: commentId, error: null });
    await vi.waitFor(() => expect(close).toHaveBeenCalledWith(db.analyses[0].session_id, COMPANY));
    expect(harness.activity).toEqual([
      expect.objectContaining({ message: ANALYSIS_ACTIVITY_ACTION, entityType: "issue", entityId: decisionId, metadata: expect.objectContaining({ analysisId: result.analysisId, commentId, analystAgentId: agent.id }) }),
    ]);

    const view = await harness.getData<ExchangeView>(DATA_KEYS.exchange, { companyId: COMPANY, issueId: decisionId });
    expect(view.entries.at(-1)).toMatchObject({ id: commentId, authorAgentId: agent.id, authorAgentName: "Arbitration Analyst" });
    expect(view.analysis).toMatchObject({ latest: { id: result.analysisId }, outOfDate: false, badges: { [commentId]: "current" } });
  });

  it("marks an earlier analysis in the next one's index and badges it superseded", async () => {
    const send = vi.spyOn(harness.ctx.agents.sessions, "sendMessage");
    const first = await analyze();
    finish({ runId: first.runId, eventType: "done", message: SYNOPSIS });
    await settledAs(first.analysisId, "done");
    const firstComment = String(db.analyses[0].comment_id);
    const second = await analyze();
    expect(send.mock.calls[1][2].prompt).toContain(`- ${firstComment}: Earlier analysis (leave it out)`);
    finish({ runId: second.runId, eventType: "done", message: SYNOPSIS });
    await settledAs(second.analysisId, "done");
    const view = await harness.getData<ExchangeView>(DATA_KEYS.exchange, { companyId: COMPANY, issueId: decisionId });
    expect(view.analysis?.badges).toEqual({ [String(db.analyses[1].comment_id)]: "current", [firstComment]: "superseded" });
    expect(view.analysis?.latest?.id).toBe(second.analysisId);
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
