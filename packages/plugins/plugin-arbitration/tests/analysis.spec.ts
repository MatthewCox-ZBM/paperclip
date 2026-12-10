import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { extractAgentMentionIds } from "@paperclipai/shared";
import {
  ANALYSIS_MESSAGE_MAX_CHARS,
  AUTOMATIC_ANALYSIS_STATES,
  ANALYSIS_STALE_AFTER_MS,
  INTERRUPTED_BY_TIMEOUT,
  analysisBadges,
  analysisCommentBody,
  analysisView,
  analystInSetup,
  analystLaneRefusal,
  automaticAnalysisCheck,
  buildAnalysisMessage,
  checkReply,
  exchangeIndex,
  historySize,
  confirmationQuestion,
  confirmationRefusal,
  needsConfirmation,
  nextThreadReader,
  postedAnalysisComment,
  sqlAnalysisStore,
  supersededConversations,
  stripAgentMentions,
  waitForAnalystSetup,
  withScopeRetry,
  type DecisionAnalysis,
} from "../src/analysis.js";
import { DECISION_STATES, type DecisionState } from "../src/contract.js";
import { agentSummaries, exchangeEntries, holderRecords } from "../src/records.js";
import { memoryDb } from "./memory-db.js";
import {
  ARBITER,
  COORDINATOR,
  THREE_PROPOSAL_ID,
  agent,
  comment,
  threeProposalComments,
  threeProposalIssue,
} from "./fixtures.js";

const agents = agentSummaries([agent(ARBITER, "HL7 Arbiter"), agent(COORDINATOR, "HL7 Coordinator")]);
const [record] = holderRecords(threeProposalIssue, threeProposalComments);
const entries = exchangeEntries(threeProposalIssue, threeProposalComments, agents, null);

const SYNOPSIS = [
  "## 1. Problem encountered",
  "Which release note covers the synthetic case.",
  "",
  "## 2. Rejected proposals",
  "### Proposal 1, rejected",
  "- Recommended: Option B.",
  "- Why it was rejected: it contradicts the ticket.",
  "",
  "## 3. Approved proposal: proposal 3, Option A",
  "- Approach: keep the note.",
].join("\n");

function analysis(overrides: Partial<DecisionAnalysis>): DecisionAnalysis {
  return {
    id: "an-1",
    companyId: "company-1",
    issueId: THREE_PROPOSAL_ID,
    recordState: "decided",
    recordProposal: 3,
    recordOption: "A",
    status: "done",
    agentId: "agent-analyst",
    sessionId: "session-1",
    runId: "run-1",
    commentId: "comment-1",
    error: null,
    origin: "click",
    requestedByUserId: "local-board",
    createdAt: "2026-12-09T06:00:00.000Z",
    finishedAt: "2026-12-09T06:10:00.000Z",
    conversationClosedAt: null,
    adapterSessionId: null,
    workspaceCwd: null,
    ...overrides,
  };
}

describe("buildAnalysisMessage", () => {
  it("names the decision and indexes a three-proposal exchange by comment id, oldest first, under the host's limit", () => {
    const message = buildAnalysisMessage(record, entries, new Set());
    expect(message.length).toBeLessThan(ANALYSIS_MESSAGE_MAX_CHARS);
    expect(message).toContain(`- Issue: HLA-9001 (id ${THREE_PROPOSAL_ID})`);
    expect(message).toContain("- State: decided");
    expect(message).toContain("- Latest proposal: 3");
    expect(message).toContain("- Chosen option: A");
    expect(message).toContain(`GET /api/issues/${THREE_PROPOSAL_ID}/comments?order=asc`);
    expect(exchangeIndex(entries, new Set())).toEqual([
      "- description: Proposal 1 (the issue's description) (2026-12-09 04:14 UTC, HL7 Coordinator)",
      "- 33333333-0000-4000-8000-0000000000a1: Verdict on proposal 1: rejected (2026-12-09 05:00 UTC, HL7 Arbiter)",
      "- 33333333-0000-4000-8000-0000000000a2: Proposal 2 (2026-12-09 05:10 UTC, HL7 Coordinator)",
      "- 33333333-0000-4000-8000-0000000000a3: Verdict on proposal 2: rejected (2026-12-09 05:20 UTC, HL7 Arbiter)",
      "- 33333333-0000-4000-8000-0000000000a4: Proposal 3 (2026-12-09 05:30 UTC, HL7 Coordinator)",
      "- 33333333-0000-4000-8000-0000000000a5: Verdict on proposal 3: decided, Option A (2026-12-09 05:40 UTC, HL7 Arbiter)",
    ]);
    expect(message).not.toContain("Body of");
  });

  it("marks earlier analyses for the analyst to leave out, and leaves deleted comments out of the index", () => {
    const earlier = comment({ id: "44444444-0000-4000-8000-000000000001", issueId: THREE_PROPOSAL_ID, authorAgentId: "agent-analyst", createdAt: new Date("2026-12-09T06:00:00Z") });
    const deleted = comment({ id: "44444444-0000-4000-8000-000000000002", issueId: THREE_PROPOSAL_ID, deletedAt: new Date("2026-12-09T06:05:00Z"), createdAt: new Date("2026-12-09T06:01:00Z") });
    const withEarlier = exchangeEntries(threeProposalIssue, [...threeProposalComments, earlier, deleted], agents, null);
    const index = exchangeIndex(withEarlier, new Set([earlier.id]));
    expect(index.at(-1)).toBe("- 44444444-0000-4000-8000-000000000001: Earlier analysis (leave it out) (2026-12-09 06:00 UTC, agent agent-an)");
    expect(index.some((line) => line.includes(deleted.id))).toBe(false);
  });

  it("refuses a decision whose index would pass the 12,000 characters Paperclip shows the agent", () => {
    const many = Array.from({ length: 200 }, (_, n) =>
      comment({ id: `55555555-0000-4000-8000-${String(n).padStart(12, "0")}`, issueId: THREE_PROPOSAL_ID, kvLabels: { "arbitration.step": "progress", "arbitration.proposal": "3" } }));
    const large = exchangeEntries(threeProposalIssue, many, agents, null);
    expect(() => buildAnalysisMessage(record, large, new Set())).toThrow("over the 12000 Paperclip passes to an agent");
  });

  it("measures the history from the description and comments that aren't deleted", () => {
    expect(historySize(entries)).toBe(threeProposalIssue.description!.length + threeProposalComments.reduce((total, entry) => total + entry.body.length, 0));
  });
});

describe("needsConfirmation", () => {
  it.each([
    ["proposed", true],
    ["decided", false],
    ["rejected", true],
    ["reserved", true],
    ["exhausted", true],
    ["developer", true],
    ["answered", false],
    ["overruled", false],
  ] as const)("on a decision %s asks: %s", (state, asks) => {
    expect(needsConfirmation(state)).toBe(asks);
  });

  it("covers every decision state, and asks nothing with no state or an unknown one", () => {
    expect(DECISION_STATES.filter((state) => needsConfirmation(state))).toEqual(["proposed", "rejected", "reserved", "exhausted", "developer"]);
    expect(needsConfirmation(null)).toBe(false);
    expect(needsConfirmation("pending")).toBe(false);
    expect(needsConfirmation("toString")).toBe(false);
  });
});

describe("the next reader of an open decision's thread", () => {
  it.each([
    ["proposed", "Arbiter", "reviews the proposal"],
    ["rejected", "coordinator", "revises the rejected proposal"],
    ["reserved", "coordinator", "writes the developer's card"],
    ["exhausted", "coordinator", "writes the developer's card"],
    ["developer", "coordinator", "records the developer's answer"],
  ] as const)("on %s names the %s, which %s, in the dialog and the refusal", (state, reader, step) => {
    expect(nextThreadReader(state)).toEqual({ reader, step });
    expect(confirmationQuestion(state)).toBe(
      `This decision is still open. The ${reader}'s next run on this issue, which ${step}, will read the analysis in its thread. Analyze anyway?`,
    );
    expect(confirmationRefusal(state)).toBe(`This decision is still open: confirm that the ${reader}'s next run on this issue, which ${step}, may read the analysis`);
  });

  it.each(["decided", "answered", "overruled", null] as const)("on %s names no reader and asks nothing", (state) => {
    expect(nextThreadReader(state)).toBeNull();
    expect(confirmationQuestion(state)).toBeNull();
    expect(confirmationRefusal(state)).toBeNull();
  });

  it("names the Arbiter only on proposed", () => {
    const arbiter = DECISION_STATES.filter((state) => nextThreadReader(state)?.reader === "Arbiter");
    expect(arbiter).toEqual(["proposed"]);
  });
});

describe("checkReply", () => {
  it("accepts the three headings in order and drops any text before the first", () => {
    expect(checkReply(SYNOPSIS)).toEqual({ ok: true, synopsis: SYNOPSIS });
    expect(checkReply(`Here it is.\n\n${SYNOPSIS}\n`)).toEqual({ ok: true, synopsis: SYNOPSIS });
  });

  it("refuses an empty reply and one missing a heading or with headings out of order", () => {
    expect(checkReply(null)).toMatchObject({ ok: false, reason: expect.stringContaining("without a reply") });
    expect(checkReply("   ")).toMatchObject({ ok: false });
    expect(checkReply(SYNOPSIS.replace("## 2. Rejected proposals", "## 2. Others"))).toMatchObject({ ok: false, reason: expect.stringContaining('"## 2. Rejected proposals"') });
    const swapped = "## 1. Problem encountered\nx\n## 3. Approved proposal\ny\n## 2. Rejected proposals\nz";
    expect(checkReply(swapped)).toMatchObject({ ok: false, reason: expect.stringContaining('"## 3. Approved proposal"') });
  });
});

/**
 * The team's tooling (paperclip-teams hl7/tools/handoff.py, DECISION_RE and
 * PROGRESS_RE at lines 3504 and 3518) counts a comment as a decision step only
 * when its body carries one of these markers.
 */
const TEAM_STEP_MARKERS = [/<!-- hl7-decision (proposal|verdict|developer|answered|overruled)/, /<!-- hl7-decision-progress (\d+) (\d+) -->/];

describe("analysisCommentBody and stripAgentMentions", () => {
  it.each([
    ["click", "requested by a board user"],
    ["automatic", "started automatically when the decision reached this state"],
  ] as const)("opens a %s analysis with the plugin's own line, never a marker the team's tools read as a step", (origin, who) => {
    const body = analysisCommentBody({ snapshot: analysis({}), origin, agentName: "Arbitration Analyst", runId: "1a2b3c4d-0000-4000-8000-000000000000", synopsis: SYNOPSIS });
    const firstLine = body.split("\n")[0];
    expect(firstLine).toBe(`**Decision analysis** of proposal 3 of 3 (decided, Option A), ${who}. Arbitration Analyst, run 1a2b3c4d.`);
    expect(body.startsWith("<!--")).toBe(false);
    for (const marker of TEAM_STEP_MARKERS) expect(marker.test(firstLine)).toBe(false);
    expect(body).toContain(SYNOPSIS);
  });

  it("removes every agent mention Paperclip would read from the text", () => {
    const text = "Ask [@HL7 Arbiter](agent://11111111-1111-4111-8111-111111111111) or agent://22222222-2222-4222-8222-222222222222 again; [docs](https://example.com) stay.";
    expect(extractAgentMentionIds(text)).toHaveLength(1);
    const stripped = stripAgentMentions(text);
    expect(extractAgentMentionIds(stripped)).toEqual([]);
    expect(stripped).not.toContain("agent://");
    expect(stripped).toContain("Ask HL7 Arbiter or");
    expect(stripped).toContain("[docs](https://example.com)");
  });

  it("describes an overruled and a stateless record without an option it doesn't have", () => {
    const overruled = analysisCommentBody({ snapshot: { recordState: "overruled", recordProposal: 2, recordOption: "B" }, origin: "click", agentName: "A", runId: "r", synopsis: SYNOPSIS });
    expect(overruled.split("\n")[0]).toContain("of proposal 2 of 2 (overruled, was Option B)");
    const bare = analysisCommentBody({ snapshot: { recordState: null, recordProposal: null, recordOption: null }, origin: "click", agentName: "A", runId: "r", synopsis: SYNOPSIS });
    expect(bare.split("\n")[0]).toContain("of the decision (no state)");
  });
});

describe("analysisBadges and analysisView", () => {
  const now = new Date("2026-12-09T07:00:00.000Z");

  it("badges the newest finished analysis and marks every earlier one superseded", () => {
    const newer = analysis({ id: "an-2", commentId: "comment-2", createdAt: "2026-12-09T06:30:00.000Z" });
    const older = analysis({ id: "an-1", commentId: "comment-1" });
    const failed = analysis({ id: "an-3", status: "failed", commentId: null, createdAt: "2026-12-09T06:50:00.000Z" });
    expect(analysisBadges([failed, newer, older])).toEqual({ "comment-2": "current", "comment-1": "superseded" });
    const view = analysisView(record, [failed, newer, older], null, null, now);
    expect(view.latest?.id).toBe("an-2");
    expect(view.lastFailure?.id).toBe("an-3");
    expect(view.outOfDate).toBe(false);
    expect(view.availability).toEqual({ allowed: true, reason: null, confirmation: null });
  });

  it("calls an analysis out of date once the record moves on", () => {
    const view = analysisView({ state: "overruled", proposal: 3, option: "A" }, [analysis({})], null, null, now);
    expect(view.outOfDate).toBe(true);
  });

  it("refuses a second click while one runs, and treats a run past the listening window as interrupted", () => {
    const running = analysis({ id: "an-r", status: "running", commentId: null, createdAt: "2026-12-09T06:50:00.000Z" });
    const busy = analysisView(record, [running], null, null, now);
    expect(busy.running?.id).toBe("an-r");
    expect(busy.availability).toMatchObject({ allowed: false, reason: "An analysis of this decision is running." });
    const old = new Date(Date.parse(running.createdAt!) + ANALYSIS_STALE_AFTER_MS + 1000);
    const stale = analysisView(record, [running], null, null, old);
    expect(stale.running).toBeNull();
    expect(stale.lastFailure).toMatchObject({ id: "an-r", status: "interrupted", error: INTERRUPTED_BY_TIMEOUT });
    expect(stale.availability.allowed).toBe(true);
  });

  it("passes on a refusal from the settings or the analyst, and asks to confirm on an open decision", () => {
    const view = analysisView({ state: "rejected", proposal: 1, option: null }, [], { id: "a", name: "Arbitration Analyst", status: "paused" }, "Arbitration Analyst is paused.", now);
    expect(view.availability).toEqual({ allowed: false, reason: "Arbitration Analyst is paused.", confirmation: confirmationQuestion("rejected") });
    expect(view.availability.confirmation).toContain("The coordinator's next run");
    expect(view.analyst?.status).toBe("paused");
  });
});

describe("withScopeRetry", () => {
  const noWait = async () => {};

  it("retries a call the host refused for its invocation scope, then returns its result", async () => {
    let calls = 0;
    const result = await withScopeRetry(async () => {
      calls += 1;
      if (calls < 3) throw new Error("Missing or unknown invocation scope");
      return "posted";
    }, [0, 0, 0], noWait);
    expect(result).toBe("posted");
    expect(calls).toBe(3);
  });

  it("never retries another error, and gives up after its last delay", async () => {
    let calls = 0;
    await expect(withScopeRetry(async () => {
      calls += 1;
      throw new Error("Issue not found");
    }, [0, 0], noWait)).rejects.toThrow("Issue not found");
    expect(calls).toBe(1);
    calls = 0;
    await expect(withScopeRetry(async () => {
      calls += 1;
      throw new Error("Missing or unknown invocation scope");
    }, [0, 0], noWait)).rejects.toThrow("invocation scope");
    expect(calls).toBe(3);
  });
});

describe("waitForAnalystSetup", () => {
  const noWait = async () => {};

  it("knows the lifecycle states Paperclip creates an agent in", () => {
    expect(analystInSetup({ lifecycleState: "preparing" })).toBe(true);
    expect(analystInSetup({ lifecycleState: "verifying" })).toBe(true);
    expect(analystInSetup({ lifecycleState: "ready" })).toBe(false);
    expect(analystInSetup({ lifecycleState: "paused" })).toBe(false);
    expect(analystInSetup({})).toBe(false);
  });

  it("returns a ready analyst without reading it again", async () => {
    let reads = 0;
    const ready = { id: "a", lifecycleState: "ready" };
    expect(await waitForAnalystSetup(ready, async () => { reads += 1; return ready; }, [0, 0], noWait)).toBe(ready);
    expect(reads).toBe(0);
  });

  it("reads the analyst after each delay until Paperclip has set it up", async () => {
    const readings = [{ id: "a", lifecycleState: "verifying" }, { id: "a", lifecycleState: "ready" }];
    const slept: number[] = [];
    const result = await waitForAnalystSetup({ id: "a", lifecycleState: "preparing" }, async () => readings.shift()!, [10, 20, 30], async (ms) => { slept.push(ms); });
    expect(result).toEqual({ id: "a", lifecycleState: "ready" });
    expect(slept).toEqual([10, 20]);
  });

  it("gives up after its last delay with the last reading, or null when the analyst is gone", async () => {
    let reads = 0;
    const preparing = { id: "a", lifecycleState: "preparing" };
    expect(await waitForAnalystSetup(preparing, async () => { reads += 1; return preparing; }, [0, 0], noWait)).toBe(preparing);
    expect(reads).toBe(2);
    expect(await waitForAnalystSetup(preparing, async () => null, [0, 0], noWait)).toBeNull();
  });
});

describe("sqlAnalysisStore", () => {
  it("starts one running analysis per issue, attaches its run, finishes it once, and interrupts the rest", async () => {
    const db = memoryDb("plugin_arbitration_test");
    const store = sqlAnalysisStore(db);
    const first = analysis({ id: "an-1", status: "running", sessionId: null, runId: null, commentId: null, finishedAt: null });
    expect(await store.startRunning(first)).toBe(true);
    expect(await store.startRunning({ ...first, id: "an-2" })).toBe(false);
    await store.attachRun("an-1", "session-1", "run-1");
    expect(await store.finish("an-1", { status: "done", runId: "run-1", commentId: "comment-1", finishedAt: "2026-12-09T06:10:00.000Z" })).toBe(true);
    expect(await store.finish("an-1", { status: "failed", error: "late", finishedAt: "2026-12-09T06:11:00.000Z" })).toBe(false);
    expect(await store.listForIssue("company-1", THREE_PROPOSAL_ID)).toEqual([analysis({ id: "an-1" })]);
    expect(await store.startRunning({ ...first, id: "an-3", createdAt: "2026-12-09T06:20:00.000Z" })).toBe(true);
    expect(await store.interruptRunning({ error: "restart", finishedAt: "2026-12-09T06:30:00.000Z", companyId: "company-2", startedBefore: null })).toBe(0);
    expect(await store.interruptRunning({ error: "restart", finishedAt: "2026-12-09T06:30:00.000Z", companyId: null, startedBefore: null })).toBe(1);
    expect((await store.listForIssue("company-1", THREE_PROPOSAL_ID))[0]).toMatchObject({ id: "an-3", status: "interrupted", error: "restart" });
    expect(db.statements.every((statement) => statement.includes("plugin_arbitration_test.decision_analyses"))).toBe(true);
  });
});

describe("analystLaneRefusal", () => {
  const base = { id: "91b19657-0000-4000-8000-000000000000", name: "Arbitration Analyst" };

  it("refuses the Paperclip Runner, whatever its provider, with both board commands carrying the analyst's id", () => {
    const refusal = analystLaneRefusal({ ...base, adapterType: "paperclip_runner", adapterConfig: { provider: "claude" } });
    expect(refusal).toContain("runs on the Paperclip Runner, which refuses a run with no issue");
    expect(refusal).toContain(`paperclipai agent update ${base.id} --payload-json '{"runner":"legacy"}'`);
    expect(refusal).toContain(`paperclipai agent update ${base.id} --payload-json '{"adapterConfig":{"engine":"cli"}}'`);
    expect(analystLaneRefusal({ ...base, adapterType: "paperclip_runner", adapterConfig: { provider: "codex" } })).toContain("Paperclip Runner");
  });

  it.each([{}, { engine: "acp" }, { engine: "" }, { engine: 1 }])("refuses claude_local on the ACP engine (adapter config %j) with the engine command", (adapterConfig) => {
    const refusal = analystLaneRefusal({ ...base, adapterType: "claude_local", adapterConfig });
    expect(refusal).toContain("Claude Code's ACP engine");
    expect(refusal).toContain(`paperclipai agent update ${base.id} --payload-json '{"adapterConfig":{"engine":"cli"}}'`);
    expect(refusal).not.toContain('"runner"');
  });

  it("allows claude_local on the CLI engine with or without a command, and a harness it doesn't guard", () => {
    expect(analystLaneRefusal({ ...base, adapterType: "claude_local", adapterConfig: { engine: "cli" } })).toBeNull();
    expect(analystLaneRefusal({ ...base, adapterType: "claude_local", adapterConfig: { engine: " CLI ", command: "/opt/claude/bin/claude" } })).toBeNull();
    expect(analystLaneRefusal({ ...base, adapterType: "codex_local", adapterConfig: {} })).toBeNull();
  });
});

describe("automaticAnalysisCheck", () => {
  const at = (state: DecisionState, proposal = 3, option: string | null = state === "decided" ? "A" : null) => ({ state, proposal, option });

  it("starts on exactly the six listed states", () => {
    expect([...AUTOMATIC_ANALYSIS_STATES].sort()).toEqual(["answered", "decided", "developer", "exhausted", "overruled", "reserved"]);
    for (const state of DECISION_STATES) {
      expect(automaticAnalysisCheck(at(state), [])).toBe((AUTOMATIC_ANALYSIS_STATES as readonly string[]).includes(state) ? "due" : "not-a-listed-state");
    }
    expect(automaticAnalysisCheck({ state: null, proposal: null, option: null }, [])).toBe("not-a-listed-state");
  });

  it("waits while any analysis of the decision runs", () => {
    expect(automaticAnalysisCheck(at("answered"), [analysis({ status: "running", recordState: "developer" })])).toBe("running");
  });

  it("starts nothing when the newest analysis, of any origin or outcome, was of the same state, proposal and option", () => {
    for (const newest of [analysis({}), analysis({ origin: "automatic", requestedByUserId: null }), analysis({ status: "failed" }), analysis({ status: "interrupted" })]) {
      expect(automaticAnalysisCheck(at("decided"), [newest])).toBe("already-analyzed");
    }
  });

  it("starts again once the decision reaches a listed state the newest analysis wasn't of", () => {
    expect(automaticAnalysisCheck(at("overruled", 3, "A"), [analysis({})])).toBe("due");
    expect(automaticAnalysisCheck(at("decided", 4, "A"), [analysis({})])).toBe("due");
    expect(automaticAnalysisCheck(at("decided"), [analysis({ recordState: "developer", recordOption: null }), analysis({})])).toBe("due");
  });
});

describe("the origin of a stored analysis", () => {
  it("stores and reads back a click's user and an automatic analysis with none", async () => {
    const store = sqlAnalysisStore(memoryDb("plugin_arbitration_test"));
    const automatic = analysis({ id: "an-auto", status: "running", origin: "automatic", requestedByUserId: null, sessionId: null, runId: null, commentId: null, finishedAt: null });
    expect(await store.startRunning(automatic)).toBe(true);
    expect(await store.listForIssue("company-1", THREE_PROPOSAL_ID)).toEqual([automatic]);
  });

  it("adds the column with every earlier analysis counted as a click, and lets an automatic one have no user", () => {
    const migration = readFileSync(new URL("../migrations/003_analysis_origin.sql", import.meta.url), "utf8");
    expect(migration).toContain("ADD COLUMN origin text NOT NULL DEFAULT 'click' CHECK (origin IN ('click', 'automatic'))");
    expect(migration).toContain("ALTER COLUMN requested_by_user_id DROP NOT NULL");
  });
});

describe("conversations and posted analyses in the store", () => {
  it("records a posted analysis once, keeps the Claude session and folder, and closes every analysis on a session", async () => {
    const db = memoryDb("plugin_arbitration_test");
    const store = sqlAnalysisStore(db);
    const running = analysis({ id: "an-1", status: "running", commentId: null, finishedAt: null });
    expect(await store.startRunning(running)).toBe(true);
    await store.attachRun("an-1", "session-1", "run-1");
    await store.interruptRunning({ error: "restart", finishedAt: "2026-12-09T06:30:00.000Z", companyId: null, startedBefore: null });
    expect(await store.markPosted("an-1", "comment-1", "2026-12-09T06:12:00.000Z")).toBe(true);
    expect(await store.markPosted("an-1", "comment-2", "2026-12-09T06:13:00.000Z")).toBe(false);
    await store.updateConversation("an-1", "claude-session-1", "/srv/workspaces/analyst");
    await store.updateConversation("an-1", null, null);
    expect((await store.listForIssue("company-1", THREE_PROPOSAL_ID))[0]).toMatchObject({
      status: "done", commentId: "comment-1", error: null, finishedAt: "2026-12-09T06:12:00.000Z",
      adapterSessionId: "claude-session-1", workspaceCwd: "/srv/workspaces/analyst", conversationClosedAt: null,
    });
    expect(await store.closeConversation("company-2", "session-1", "2026-12-09T07:00:00.000Z")).toBe(0);
    expect(await store.closeConversation("company-1", "session-1", "2026-12-09T07:00:00.000Z")).toBe(1);
    expect(await store.closeConversation("company-1", "session-1", "2026-12-09T07:05:00.000Z")).toBe(0);
    expect((await store.listForIssue("company-1", THREE_PROPOSAL_ID))[0].conversationClosedAt).toBe("2026-12-09T07:00:00.000Z");
  });

  it("stores the session id and folder a done analysis's run left", async () => {
    const store = sqlAnalysisStore(memoryDb("plugin_arbitration_test"));
    await store.startRunning(analysis({ id: "an-1", status: "running", commentId: null, finishedAt: null }));
    await store.finish("an-1", { status: "done", runId: "run-1", commentId: "comment-1", finishedAt: "2026-12-09T06:10:00.000Z", adapterSessionId: "claude-1", workspaceCwd: "/srv/w" });
    expect((await store.listForIssue("company-1", THREE_PROPOSAL_ID))[0]).toMatchObject({ adapterSessionId: "claude-1", workspaceCwd: "/srv/w" });
  });
});

describe("postedAnalysisComment", () => {
  const header = (runId: string) => `**Decision analysis** of proposal 3 of 3 (decided, Option A), requested by a board user. Arbitration Analyst, run ${runId.slice(0, 8)}.`;
  const posted = (id: string, runId: string, overrides: Record<string, unknown> = {}) =>
    comment({ id, issueId: THREE_PROPOSAL_ID, authorAgentId: "agent-analyst", body: `${header(runId)}\n\n## 1. Problem encountered`, ...overrides });
  const unsaved = analysis({ status: "interrupted", runId: "aaaaaaaa-1111-4111-8111-111111111111", commentId: null });

  it("finds the comment the analyst's run posted, by its author and the run named in its first line", () => {
    const match = posted("c-1", "aaaaaaaa-1111-4111-8111-111111111111");
    expect(postedAnalysisComment(unsaved, [posted("c-0", "bbbbbbbb-2222-4222-8222-222222222222"), match], new Set())).toBe(match);
    expect(postedAnalysisComment({ ...unsaved, status: "running" }, [match], new Set())).toBe(match);
    expect(postedAnalysisComment({ ...unsaved, status: "failed" }, [match], new Set())).toBe(match);
  });

  it("leaves alone a done analysis, one with no run, another author's comment, a deleted or claimed comment, and the run named elsewhere", () => {
    const match = posted("c-1", "aaaaaaaa-1111-4111-8111-111111111111");
    expect(postedAnalysisComment({ ...unsaved, status: "done" }, [match], new Set())).toBeNull();
    expect(postedAnalysisComment({ ...unsaved, runId: null }, [match], new Set())).toBeNull();
    expect(postedAnalysisComment(unsaved, [posted("c-2", "aaaaaaaa-1111-4111-8111-111111111111", { authorAgentId: ARBITER })], new Set())).toBeNull();
    expect(postedAnalysisComment(unsaved, [posted("c-3", "aaaaaaaa-1111-4111-8111-111111111111", { deletedAt: new Date() })], new Set())).toBeNull();
    expect(postedAnalysisComment(unsaved, [match], new Set(["c-1"]))).toBeNull();
    const quoted = comment({ id: "c-4", issueId: THREE_PROPOSAL_ID, authorAgentId: "agent-analyst", body: `See\n${header("aaaaaaaa-1111-4111-8111-111111111111")}` });
    expect(postedAnalysisComment(unsaved, [quoted], new Set())).toBeNull();
  });
});

describe("supersededConversations", () => {
  it("names every open done conversation but the newest done analysis's, unless it shares that analysis's session", () => {
    const newest = analysis({ id: "an-3", sessionId: "s-3", createdAt: "2026-12-09T08:00:00.000Z" });
    const shared = analysis({ id: "an-2b", sessionId: "s-3", createdAt: "2026-12-09T07:30:00.000Z" });
    const older = analysis({ id: "an-2", sessionId: "s-2", createdAt: "2026-12-09T07:00:00.000Z" });
    const closed = analysis({ id: "an-1", sessionId: "s-1", conversationClosedAt: "2026-12-09T06:30:00.000Z" });
    const failed = analysis({ id: "an-f", status: "failed", sessionId: "s-f", createdAt: "2026-12-09T09:00:00.000Z" });
    expect(supersededConversations([failed, newest, shared, older, closed]).map((entry) => entry.id)).toEqual(["an-2"]);
    expect(supersededConversations([failed])).toEqual([]);
  });
});
