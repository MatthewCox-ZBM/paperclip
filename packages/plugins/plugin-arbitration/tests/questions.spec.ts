import { describe, expect, it } from "vitest";
import { ANALYSIS_MESSAGE_MAX_CHARS, CONVERSATION_ENDED, type DecisionAnalysis } from "../src/analysis.js";
import {
  ANSWERING_RULES,
  NOT_NEWEST_ANALYSIS,
  QUESTION_INTERRUPTED_BY_TIMEOUT,
  QUESTION_MAX_LENGTH,
  QUESTION_RUNNING,
  buildQuestionMessage,
  checkAnswer,
  commentsSince,
  conversationView,
  effectiveQuestion,
  parseQuestion,
  sqlQuestionStore,
  terminalCommand,
  type AnalysisQuestion,
} from "../src/questions.js";
import { holderRecords } from "../src/records.js";
import { memoryDb } from "./memory-db.js";
import { comment, threeProposalIssue } from "./fixtures.js";

const record = holderRecords(threeProposalIssue, null)[0];
const claude = { adapterType: "claude_local", adapterConfig: { engine: "cli" } };

function analysis(overrides: Partial<DecisionAnalysis> = {}): DecisionAnalysis {
  return {
    id: "an-1",
    companyId: "company-1",
    issueId: threeProposalIssue.id,
    recordState: "decided",
    recordProposal: 3,
    recordOption: "A",
    status: "done",
    agentId: "agent-analyst",
    sessionId: "session-1",
    runId: "run-1",
    commentId: "comment-analysis",
    error: null,
    origin: "click",
    requestedByUserId: "local-board",
    createdAt: "2026-12-09T06:00:00.000Z",
    finishedAt: "2026-12-09T06:10:00.000Z",
    conversationClosedAt: null,
    adapterSessionId: "c2eb38a8-0b23-4bd3-a3b1-c7166ccef93a",
    workspaceCwd: "/srv/paperclip/workspaces/91b19657",
    ...overrides,
  };
}

function question(overrides: Partial<AnalysisQuestion> = {}): AnalysisQuestion {
  return {
    id: "q-1",
    companyId: "company-1",
    issueId: threeProposalIssue.id,
    analysisId: "an-1",
    question: "Why not Option B?",
    askedByUserId: "local-board",
    status: "done",
    answer: "Because proposal 2 was rejected.",
    runId: "run-q1",
    error: null,
    createdAt: "2026-12-09T06:20:00.000Z",
    finishedAt: "2026-12-09T06:21:00.000Z",
    ...overrides,
  };
}

describe("the question message", () => {
  it("names the decision now, the analysis, the comments added since, the answering rules and the question", () => {
    const message = buildQuestionMessage({ record, analysis: analysis(), addedCommentIds: ["c-late-1", "c-late-2"], question: "Why not Option B?" });
    expect(message.split("\n")[0]).toBe("A board user asks about this Arbitration decision and your analysis of it. Answer under the rules below.");
    expect(message).toContain(`- State: ${record.state}`);
    expect(message).toContain("- Your analysis: comment comment-analysis, of decided, Option A, posted 2026-12-09 06:10 UTC");
    expect(message).toContain("read them first");
    expect(message).toContain("c-late-1, c-late-2");
    for (const rule of ANSWERING_RULES) expect(message).toContain(`- ${rule}`);
    expect(message.endsWith("## Question\nWhy not Option B?")).toBe(true);
  });

  it("says when nothing changed, and when only the labels changed", () => {
    expect(buildQuestionMessage({ record, analysis: analysis(), addedCommentIds: [], question: "Q" })).toContain("Nothing changed");
    expect(buildQuestionMessage({ record, analysis: analysis({ recordState: "developer" }), addedCommentIds: [], question: "Q" })).toContain("No comment was added, but the decision's state");
  });

  it("refuses a message over the limit Paperclip passes to an agent", () => {
    const many = Array.from({ length: 400 }, (_, index) => `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`);
    expect(() => buildQuestionMessage({ record, analysis: analysis(), addedCommentIds: many, question: "Q" })).toThrow(`over the ${ANALYSIS_MESSAGE_MAX_CHARS}`);
  });
});

describe("parseQuestion and checkAnswer", () => {
  it("refuses an empty question and one over 4,000 characters", () => {
    expect(() => parseQuestion("  ")).toThrow("Write a question first.");
    expect(() => parseQuestion(7)).toThrow("Write a question first.");
    expect(() => parseQuestion("x".repeat(QUESTION_MAX_LENGTH + 1))).toThrow(`at most ${QUESTION_MAX_LENGTH} characters`);
    expect(parseQuestion("  Why?  ")).toBe("Why?");
  });

  it("records an empty reply as a failure and turns agent links into plain names", () => {
    expect(checkAnswer(null)).toMatchObject({ ok: false, reason: expect.stringContaining("without a reply") });
    expect(checkAnswer("   ")).toMatchObject({ ok: false });
    expect(checkAnswer("Ask [@Arbiter](agent://agent-arbiter) about it.")).toEqual({ ok: true, answer: "Ask Arbiter about it." });
  });
});

describe("commentsSince", () => {
  it("lists the comments after the analysis's own, oldest first, leaving out deleted and analysis comments", () => {
    const own = comment({ id: "comment-analysis", issueId: record.issueId, createdAt: new Date("2026-12-09T06:10:00Z") });
    const before = comment({ id: "c-before", issueId: record.issueId, createdAt: new Date("2026-12-09T06:00:00Z") });
    const later = comment({ id: "c-later", issueId: record.issueId, createdAt: new Date("2026-12-09T07:00:00Z") });
    const first = comment({ id: "c-first", issueId: record.issueId, createdAt: new Date("2026-12-09T06:30:00Z") });
    const deleted = comment({ id: "c-deleted", issueId: record.issueId, createdAt: new Date("2026-12-09T06:40:00Z"), deletedAt: new Date() });
    const otherAnalysis = comment({ id: "c-other-analysis", issueId: record.issueId, createdAt: new Date("2026-12-09T06:50:00Z") });
    expect(commentsSince(analysis(), [later, own, before, first, deleted, otherAnalysis], new Set(["comment-analysis", "c-other-analysis"]))).toEqual(["c-first", "c-later"]);
  });
});

describe("terminalCommand", () => {
  it("builds the resume command only when both values are known and the analyst runs Claude in Paperclip's folder", () => {
    expect(terminalCommand(analysis(), claude)).toBe(
      "cd /srv/paperclip/workspaces/91b19657 && claude --resume c2eb38a8-0b23-4bd3-a3b1-c7166ccef93a --fork-session",
    );
    expect(terminalCommand(analysis({ workspaceCwd: "/srv/my work/it's" }), claude)).toBe(
      "cd '/srv/my work/it'\\''s' && claude --resume c2eb38a8-0b23-4bd3-a3b1-c7166ccef93a --fork-session",
    );
    expect(terminalCommand(analysis({ adapterSessionId: null }), claude)).toBeNull();
    expect(terminalCommand(analysis({ workspaceCwd: null }), claude)).toBeNull();
    expect(terminalCommand(analysis(), { adapterType: "codex_local", adapterConfig: {} })).toBeNull();
    expect(terminalCommand(analysis(), { adapterType: "claude_local", adapterConfig: { cwd: "/elsewhere" } })).toBeNull();
    expect(terminalCommand(analysis(), null)).toBeNull();
  });
});

describe("conversationView", () => {
  const now = new Date("2026-12-09T07:00:00.000Z");

  it("offers Ask and End on the newest done analysis's open conversation, with its thread oldest first", () => {
    const view = conversationView({
      analyses: [analysis({ id: "an-f", status: "failed", commentId: null }), analysis(), analysis({ id: "an-0", commentId: "c-0", adapterSessionId: null })],
      questions: [question({ id: "q-2", createdAt: "2026-12-09T06:40:00.000Z" }), question(), question({ id: "q-0", analysisId: "an-0" })],
      analyst: claude,
      refusal: null,
      now,
    });
    expect(view).toMatchObject({ analysisId: "an-1", open: true, running: null, ask: { allowed: true, reason: null }, end: { allowed: true, reason: null } });
    expect(view!.threads["an-1"].map((entry) => entry.id)).toEqual(["q-1", "q-2"]);
    expect(view!.threads["an-0"].map((entry) => entry.id)).toEqual(["q-0"]);
    expect(Object.keys(view!.terminalCommands)).toEqual(["an-f", "an-1"]);
  });

  it("has no conversation before a done analysis", () => {
    expect(conversationView({ analyses: [analysis({ status: "running" })], questions: [], analyst: claude, refusal: null, now })).toBeNull();
  });

  it("turns Ask and End off, with the reason, for an ended conversation, a running question or analysis, and a refusal", () => {
    const view = (input: { analyses?: DecisionAnalysis[]; questions?: AnalysisQuestion[]; refusal?: string | null }) =>
      conversationView({ analyses: input.analyses ?? [analysis()], questions: input.questions ?? [], analyst: claude, refusal: input.refusal ?? null, now })!;
    expect(view({ analyses: [analysis({ conversationClosedAt: "2026-12-09T06:30:00.000Z" })] })).toMatchObject({ open: false, ask: { allowed: false, reason: CONVERSATION_ENDED }, end: { allowed: false } });
    expect(view({ analyses: [analysis({ sessionId: null })] }).ask.reason).toBe(CONVERSATION_ENDED);
    expect(view({ questions: [question({ status: "running", createdAt: "2026-12-09T06:50:00.000Z" })] })).toMatchObject({ ask: { reason: QUESTION_RUNNING }, end: { reason: QUESTION_RUNNING }, running: { id: "q-1" } });
    expect(view({ analyses: [analysis({ id: "an-2", status: "running" }), analysis()] }).ask.reason).toBe("An analysis of this decision is running.");
    expect(view({ refusal: "Analysis is switched off in the Arbitration plugin's settings." })).toMatchObject({ ask: { allowed: false }, end: { allowed: true } });
  });

  it("shows a question still running after 32 minutes as interrupted", () => {
    const stale = question({ status: "running", createdAt: "2026-12-09T06:00:00.000Z" });
    expect(effectiveQuestion(stale, now)).toMatchObject({ status: "interrupted", error: QUESTION_INTERRUPTED_BY_TIMEOUT });
    expect(conversationView({ analyses: [analysis()], questions: [stale], analyst: claude, refusal: null, now })).toMatchObject({ running: null, ask: { allowed: true } });
  });

  it("names the newest analysis in its refusal text", () => {
    expect(NOT_NEWEST_ANALYSIS).toContain("newest analysis");
  });
});

describe("sqlQuestionStore", () => {
  it("starts one running question per issue, attaches its run, finishes it once, and interrupts the rest", async () => {
    const db = memoryDb("plugin_arbitration_test");
    const store = sqlQuestionStore(db);
    const first = question({ status: "running", answer: null, runId: null, finishedAt: null });
    expect(await store.startRunning(first)).toBe(true);
    expect(await store.startRunning({ ...first, id: "q-2" })).toBe(false);
    await store.attachRun("q-1", "run-q1");
    expect(await store.finish("q-1", { status: "done", runId: "run-q1", answer: "Because.", finishedAt: "2026-12-09T06:21:00.000Z" })).toBe(true);
    expect(await store.finish("q-1", { status: "failed", error: "late", finishedAt: "2026-12-09T06:22:00.000Z" })).toBe(false);
    expect(await store.listForIssue("company-1", threeProposalIssue.id)).toEqual([question({ answer: "Because." })]);
    expect(await store.startRunning({ ...first, id: "q-3", createdAt: "2026-12-09T06:30:00.000Z" })).toBe(true);
    expect(await store.interruptRunning({ error: "restart", finishedAt: "2026-12-09T06:40:00.000Z", companyId: null, startedBefore: null })).toBe(1);
    expect((await store.listForIssue("company-1", threeProposalIssue.id))[0]).toMatchObject({ id: "q-3", status: "interrupted", error: "restart" });
    expect(db.statements.every((statement) => statement.includes("plugin_arbitration_test.analysis_questions"))).toBe(true);
  });
});
