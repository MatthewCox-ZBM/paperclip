import { randomUUID } from "node:crypto";
import {
  definePlugin,
  runWorker,
  type Agent,
  type AgentSessionEvent,
  type Issue,
  type IssueComment,
  type PluginContext,
  type PluginEvent,
  type PluginPerformActionContext,
} from "@paperclipai/plugin-sdk";
import {
  ANALYSIS_ACTIVITY_ACTION,
  ANALYSIS_HISTORY_MAX_CHARS,
  INTERRUPTED_BY_RESTART,
  INTERRUPTED_BY_TIMEOUT,
  analysisCommentBody,
  analystInSetup,
  analystLaneRefusal,
  analysisView,
  automaticAnalysisCheck,
  buildAnalysisMessage,
  checkReply,
  effectiveAnalysis,
  historySize,
  needsConfirmation,
  sqlAnalysisStore,
  staleCutoff,
  waitForAnalystSetup,
  withScopeRetry,
  type AnalysisOrigin,
  type AnalysisStatus,
  type AnalysisStore,
  type AnalysisView,
  type DecisionAnalysis,
} from "./analysis.js";
import { ACTION_KEYS, ANALYST_AGENT_KEY, CONFIG_KEYS, DATA_KEYS, PLUGIN_ID, analysisStreamChannel } from "./constants.js";
import { AGREEMENT_ID_LENGTH } from "./contract.js";
import {
  agentSummaries,
  exchangeEntries,
  holderRecords,
  matchesProject,
  recordKind,
  recordSnapshot,
  sortRows,
  type ProjectFilter,
  type RecordRow,
} from "./records.js";
import {
  REVIEW_ACTIVITY_ACTION,
  groupReviews,
  parseReviewInput,
  recordKey,
  reviewStatus,
  sqlReviewStore,
  type DecisionReview,
  type ReviewStore,
} from "./reviews.js";
import type {
  AnalysisStreamEvent,
  AnalyzeResult,
  ExchangeView,
  ProjectOption,
  RecordsView,
  ReviewResult,
  ReviewedRecord,
} from "./views.js";

export const ISSUE_PAGE_SIZE = 500;

interface CompanySettings {
  analysis: boolean;
  automatic: boolean;
}

const companySettings = new Map<string, CompanySettings>();
const automaticQueues = new Map<string, Promise<void>>();
const UNAVAILABLE_ANALYST_STATUSES: ReadonlySet<string> = new Set(["paused", "terminated", "pending_approval"]);

interface Stores {
  reviews: ReviewStore;
  analyses: AnalysisStore;
}

interface AnalysisJob {
  analysis: DecisionAnalysis;
  agentName: string;
  sessionId: string;
}

function requiredString(params: Record<string, unknown>, key: string): string {
  const value = params[key];
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error(`${key} is required`);
  }
  return value.trim();
}

function optionalString(params: Record<string, unknown>, key: string): string | null {
  const value = params[key];
  if (value === undefined || value === null || value === "") return null;
  if (typeof value !== "string") throw new Error(`${key} must be a string`);
  return value.trim();
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function parseProjectFilter(value: string | null): ProjectFilter {
  if (value === null || value === "all") return { kind: "all" };
  if (value === "none") return { kind: "none" };
  return { kind: "project", projectId: value };
}

export function analysisEnabled(config: Record<string, unknown>): boolean {
  return config[CONFIG_KEYS.analysisEnabled] !== false;
}

/** Automatic Analysis is off unless the company's saved settings switch it on. */
export function automaticAnalysisEnabled(config: Record<string, unknown>): boolean {
  return config[CONFIG_KEYS.automaticAnalysis] === true;
}

function automaticAnalysisOn(companyId: string): boolean {
  const settings = companySettings.get(companyId);
  return settings !== undefined && settings.analysis && settings.automatic;
}

export function analysisTaskKey(analysisId: string): string {
  return `plugin:${PLUGIN_ID}:session:analysis:${analysisId}`;
}

function settingsRefusal(companyId: string): string | null {
  const enabled = companySettings.get(companyId)?.analysis;
  if (enabled === undefined) {
    return "Save the Arbitration plugin's settings for this company first (Plugins, then Arbitration, then Settings): the plugin posts the analysis after the click, and Paperclip allows that only for a company with saved settings.";
  }
  return enabled ? null : "Analysis is switched off in the Arbitration plugin's settings.";
}

function analystStatusRefusal(agent: Agent): string | null {
  if (analystInSetup(agent)) return `Paperclip is still setting up ${agent.name}. Try again in a minute.`;
  if (!UNAVAILABLE_ANALYST_STATUSES.has(agent.status)) return null;
  if (agent.status === "pending_approval") return `${agent.name} is waiting for a board user's approval.`;
  if (agent.status === "terminated") return `${agent.name} is terminated.`;
  return `${agent.name} is paused${agent.pauseReason ? ` (${agent.pauseReason})` : ""}.`;
}

function analystRefusal(agent: Agent | null): string | null {
  if (!agent) return null;
  return analystStatusRefusal(agent) ?? analystLaneRefusal(agent);
}

function publishAnalysis(ctx: PluginContext, analysis: DecisionAnalysis, status: AnalysisStatus): void {
  const channel = analysisStreamChannel(analysis.companyId);
  const event: AnalysisStreamEvent = { issueId: analysis.issueId, analysisId: analysis.id, status, origin: analysis.origin };
  try {
    ctx.streams.open(channel, analysis.companyId);
    ctx.streams.emit(channel, event);
  } catch (error) {
    ctx.logger.warn("arbitration analysis status was not streamed", { analysisId: analysis.id, error: errorText(error) });
  }
}

async function listAllIssues(ctx: PluginContext, companyId: string): Promise<Issue[]> {
  const all: Issue[] = [];
  for (let offset = 0; ; offset += ISSUE_PAGE_SIZE) {
    const page = await ctx.issues.list({ companyId, limit: ISSUE_PAGE_SIZE, offset });
    all.push(...page);
    if (page.length < ISSUE_PAGE_SIZE) return all;
  }
}

async function companyRecords(ctx: PluginContext, companyId: string): Promise<RecordRow[]> {
  const holders = (await listAllIssues(ctx, companyId)).filter((issue) => recordKind(issue) !== null);
  const rows: RecordRow[] = [];
  for (const issue of holders) {
    const comments = recordKind(issue) === "agreement" ? await ctx.issues.listComments(issue.id, companyId) : null;
    rows.push(...holderRecords(issue, comments));
  }
  return sortRows(rows);
}

function withReview(row: RecordRow, reviews: readonly DecisionReview[]): ReviewedRecord {
  return { ...row, review: reviewStatus(row, reviews) };
}

async function loadRecords(ctx: PluginContext, stores: Stores, params: Record<string, unknown>): Promise<RecordsView> {
  const companyId = requiredString(params, "companyId");
  const filter = parseProjectFilter(optionalString(params, "project"));
  const [rows, projects, agents, reviews] = await Promise.all([
    companyRecords(ctx, companyId),
    ctx.projects.list({ companyId }),
    ctx.agents.list({ companyId }),
    stores.reviews.listForCompany(companyId),
  ]);
  const counts = new Map<string, number>();
  for (const row of rows) {
    if (row.projectId) counts.set(row.projectId, (counts.get(row.projectId) ?? 0) + 1);
  }
  const options: ProjectOption[] = projects
    .map((project) => ({ id: project.id, name: project.name, count: counts.get(project.id) ?? 0 }))
    .sort((a, b) => a.name.localeCompare(b.name));
  for (const [id, count] of counts) {
    if (!options.some((option) => option.id === id)) options.push({ id, name: `Unknown project ${id.slice(0, 8)}`, count });
  }
  const byRecord = groupReviews(reviews);
  return {
    rows: rows
      .filter((row) => matchesProject(row, filter))
      .map((row) => withReview(row, byRecord.get(recordKey(row.issueId, row.commentPrefix)) ?? [])),
    projects: options,
    noProjectCount: rows.filter((row) => row.projectId === null).length,
    total: rows.length,
    agents: [...agentSummaries(agents).values()],
  };
}

async function findRecord(ctx: PluginContext, companyId: string, issueId: string, prefix: string | null) {
  if (prefix !== null && prefix.length !== AGREEMENT_ID_LENGTH) {
    throw new Error(`comment must be the first ${AGREEMENT_ID_LENGTH} characters of a comment id`);
  }
  const issue = await ctx.issues.get(issueId, companyId);
  if (!issue || recordKind(issue) === null) throw new Error("No Arbitration record on this issue");
  const comments = await ctx.issues.listComments(issue.id, companyId);
  const record = holderRecords(issue, comments).find((row) => row.commentPrefix === prefix);
  if (!record) throw new Error(prefix ? `No agreement ${prefix} on this issue` : "This issue's record is an agreement: name its comment");
  return { issue, comments, record };
}

async function decisionAnalysisView(
  ctx: PluginContext,
  companyId: string,
  record: RecordRow,
  analyses: DecisionAnalysis[],
): Promise<AnalysisView> {
  let agent: Agent | null = null;
  let lookupRefusal: string | null = null;
  try {
    agent = (await ctx.agents.managed.get(ANALYST_AGENT_KEY, companyId)).agent;
  } catch (error) {
    lookupRefusal = `Paperclip couldn't read the Arbitration Analyst: ${errorText(error)}`;
  }
  const analyst = agent ? { id: agent.id, name: agent.name, status: agent.status } : null;
  const refusal = settingsRefusal(companyId) ?? lookupRefusal ?? analystRefusal(agent);
  return analysisView(record, analyses, analyst, refusal, new Date());
}

async function loadExchange(ctx: PluginContext, stores: Stores, params: Record<string, unknown>): Promise<ExchangeView> {
  const companyId = requiredString(params, "companyId");
  const prefix = optionalString(params, "comment");
  const { issue, comments, record } = await findRecord(ctx, companyId, requiredString(params, "issueId"), prefix);
  const isDecision = record.kind === "decision";
  const [agents, reviews, analyses] = await Promise.all([
    ctx.agents.list({ companyId }),
    stores.reviews.listForRecord(companyId, record.issueId, record.commentPrefix),
    isDecision ? stores.analyses.listForIssue(companyId, record.issueId) : Promise.resolve([]),
  ]);
  const summaries = agentSummaries(agents);
  const project = record.projectId ? await ctx.projects.get(record.projectId, companyId) : null;
  return {
    record: withReview(record, reviews),
    projectName: project?.name ?? null,
    entries: exchangeEntries(issue, comments, summaries, prefix),
    agents: [...summaries.values()],
    reviews,
    analysis: isDecision ? await decisionAnalysisView(ctx, companyId, record, analyses) : null,
  };
}

async function recordReview(
  ctx: PluginContext,
  stores: Stores,
  params: Record<string, unknown>,
  context: PluginPerformActionContext,
): Promise<ReviewResult> {
  if (context.actor.type !== "user" || !context.actor.userId) {
    throw new Error("Only a board user can review a decision");
  }
  const companyId = context.companyId ?? requiredString(params, "companyId");
  const input = parseReviewInput(params);
  const { record } = await findRecord(ctx, companyId, input.issueId, input.commentPrefix);
  const review: DecisionReview = {
    id: randomUUID(),
    companyId,
    issueId: record.issueId,
    commentPrefix: record.commentPrefix,
    recordKind: record.kind,
    ...recordSnapshot(record),
    verdict: input.verdict,
    note: input.note,
    reviewerUserId: context.actor.userId,
    createdAt: new Date().toISOString(),
  };
  await stores.reviews.add(review);
  await ctx.activity.log({
    companyId,
    message: REVIEW_ACTIVITY_ACTION,
    entityType: "issue",
    entityId: record.issueId,
    metadata: {
      reviewId: review.id,
      verdict: review.verdict,
      recordKind: review.recordKind,
      commentPrefix: review.commentPrefix,
      recordState: review.recordState,
      recordProposal: review.recordProposal,
      recordOption: review.recordOption,
      reviewerUserId: review.reviewerUserId,
      hasNote: review.note !== null,
    },
  });
  return { review, status: reviewStatus(record, [review]) };
}

async function failAnalysis(
  ctx: PluginContext,
  store: AnalysisStore,
  analysis: DecisionAnalysis,
  error: string,
  runId: string | null,
): Promise<void> {
  await withScopeRetry(() => store.finish(analysis.id, { status: "failed", runId, error, finishedAt: new Date().toISOString() }));
  ctx.logger.warn("arbitration analysis failed", { analysisId: analysis.id, issueId: analysis.issueId, origin: analysis.origin, runId, error });
  publishAnalysis(ctx, analysis, "failed");
}

async function settleAnalysis(ctx: PluginContext, stores: Stores, job: AnalysisJob, event: AgentSessionEvent): Promise<void> {
  await postAnalysis(ctx, stores.analyses, job, event);
  await queueAutomaticAnalysis(ctx, stores, job.analysis.companyId, job.analysis.issueId);
}

async function postAnalysis(ctx: PluginContext, store: AnalysisStore, job: AnalysisJob, event: AgentSessionEvent): Promise<void> {
  const { analysis } = job;
  if (event.eventType === "error") {
    await failAnalysis(ctx, store, analysis, `The analyst's run ended without a reply: ${event.message ?? "no reason given"}.`, event.runId);
    return;
  }
  const reply = checkReply(event.message);
  if (!reply.ok) {
    await failAnalysis(ctx, store, analysis, reply.reason, event.runId);
    return;
  }
  const body = analysisCommentBody({
    snapshot: analysis,
    origin: analysis.origin,
    agentName: job.agentName,
    runId: event.runId,
    synopsis: reply.synopsis,
  });
  let commentId: string;
  try {
    const comment = await withScopeRetry(() =>
      ctx.issues.createComment(analysis.issueId, body, analysis.companyId, { authorAgentId: analysis.agentId }),
    );
    commentId = comment.id;
  } catch (error) {
    await failAnalysis(ctx, store, analysis, `Paperclip refused the analysis comment: ${errorText(error)}`, event.runId);
    return;
  }
  await withScopeRetry(() =>
    store.finish(analysis.id, { status: "done", runId: event.runId, commentId, finishedAt: new Date().toISOString() }),
  );
  publishAnalysis(ctx, analysis, "done");
  await withScopeRetry(() =>
    ctx.activity.log({
      companyId: analysis.companyId,
      message: ANALYSIS_ACTIVITY_ACTION,
      entityType: "issue",
      entityId: analysis.issueId,
      metadata: {
        analysisId: analysis.id,
        commentId,
        runId: event.runId,
        analystAgentId: analysis.agentId,
        recordState: analysis.recordState,
        recordProposal: analysis.recordProposal,
        recordOption: analysis.recordOption,
        origin: analysis.origin,
        requestedByUserId: analysis.requestedByUserId,
      },
    }),
  );
  await ctx.agents.sessions.close(job.sessionId, analysis.companyId).catch((error) => {
    ctx.logger.warn("arbitration analysis session did not close", { analysisId: analysis.id, error: errorText(error) });
  });
}

function analysisEventHandler(ctx: PluginContext, stores: Stores, job: AnalysisJob) {
  let settled = false;
  return (event: AgentSessionEvent): Promise<void> | void => {
    if (settled || (event.eventType !== "done" && event.eventType !== "error")) return;
    settled = true;
    return settleAnalysis(ctx, stores, job, event).catch((error) => {
      ctx.logger.error("arbitration analysis could not be settled", { analysisId: job.analysis.id, error: errorText(error) });
    });
  };
}

function reusableSession(previous: DecisionAnalysis | undefined, agentId: string): string | null {
  if (!previous || previous.agentId !== agentId || !previous.sessionId) return null;
  return previous.status === "failed" || previous.status === "interrupted" ? previous.sessionId : null;
}

async function sendToAnalyst(
  ctx: PluginContext,
  stores: Stores,
  analysis: DecisionAnalysis,
  agentName: string,
  prompt: string,
  previousSessionId: string | null,
): Promise<{ sessionId: string; runId: string }> {
  const send = (sessionId: string) =>
    ctx.agents.sessions.sendMessage(sessionId, analysis.companyId, {
      prompt,
      reason: "Arbitration decision analysis",
      onEvent: analysisEventHandler(ctx, stores, { analysis, agentName, sessionId }),
    });
  if (previousSessionId) {
    try {
      const { runId } = await send(previousSessionId);
      return { sessionId: previousSessionId, runId };
    } catch (error) {
      if (!/session not found/i.test(errorText(error))) throw error;
    }
  }
  const session = await ctx.agents.sessions.create(analysis.agentId, analysis.companyId, {
    taskKey: analysisTaskKey(analysis.id),
    reason: "Arbitration decision analysis",
  });
  const { runId } = await send(session.sessionId);
  return { sessionId: session.sessionId, runId };
}

interface AnalysisRequest {
  companyId: string;
  issue: Issue;
  comments: IssueComment[];
  record: RecordRow;
  origin: AnalysisOrigin;
  requestedByUserId: string | null;
}

async function readyAnalyst(ctx: PluginContext, companyId: string): Promise<Agent> {
  const reconciled = (await ctx.agents.managed.reconcile(ANALYST_AGENT_KEY, companyId)).agent;
  if (!reconciled) throw new Error("Paperclip didn't create the Arbitration Analyst for this company");
  const agent = await waitForAnalystSetup(reconciled, async () => (await ctx.agents.managed.get(ANALYST_AGENT_KEY, companyId)).agent);
  if (!agent) throw new Error("The Arbitration Analyst was removed while Paperclip set it up");
  return agent;
}

function promptFor(
  record: RecordRow,
  entries: ReturnType<typeof exchangeEntries>,
  previous: readonly DecisionAnalysis[],
): { prompt: string; refusal: null } | { prompt: null; refusal: string } {
  const size = historySize(entries);
  if (size > ANALYSIS_HISTORY_MAX_CHARS) {
    return { prompt: null, refusal: `This decision's description and comments are ${size} characters, over the ${ANALYSIS_HISTORY_MAX_CHARS} one analysis may read` };
  }
  const analysisCommentIds = new Set(previous.flatMap((analysis) => (analysis.commentId ? [analysis.commentId] : [])));
  try {
    return { prompt: buildAnalysisMessage(record, entries, analysisCommentIds), refusal: null };
  } catch (error) {
    return { prompt: null, refusal: errorText(error) };
  }
}

/**
 * Starts one analysis of a decision. A click's refusal is thrown so the page
 * shows it; an automatic analysis's refusal is recorded as a failed analysis
 * once the analyst is known, so the record page shows it the same way, and the
 * call returns null.
 */
async function beginAnalysis(ctx: PluginContext, stores: Stores, request: AnalysisRequest): Promise<AnalyzeResult | null> {
  const { companyId, issue, comments, record, origin } = request;
  const now = new Date();
  await stores.analyses.interruptRunning({
    error: INTERRUPTED_BY_TIMEOUT,
    finishedAt: now.toISOString(),
    companyId,
    startedBefore: staleCutoff(now),
  });
  const [agents, previous] = await Promise.all([
    ctx.agents.list({ companyId }),
    stores.analyses.listForIssue(companyId, record.issueId),
  ]);
  const built = promptFor(record, exchangeEntries(issue, comments, agentSummaries(agents), null), previous);
  if (built.refusal !== null && origin === "click") throw new Error(built.refusal);
  const agent = await readyAnalyst(ctx, companyId);
  const refusal = built.refusal ?? analystRefusal(agent);
  if (refusal !== null && origin === "click") throw new Error(refusal);
  const analysis: DecisionAnalysis = {
    id: randomUUID(),
    companyId,
    issueId: record.issueId,
    ...recordSnapshot(record),
    status: "running",
    agentId: agent.id,
    sessionId: null,
    runId: null,
    commentId: null,
    error: null,
    origin,
    requestedByUserId: request.requestedByUserId,
    createdAt: now.toISOString(),
    finishedAt: null,
  };
  if (!(await stores.analyses.startRunning(analysis))) {
    if (origin === "click") throw new Error("An analysis of this decision is already running");
    return null;
  }
  if (refusal !== null || built.prompt === null) {
    await failAnalysis(ctx, stores.analyses, analysis, refusal ?? "The analysis message could not be built", null);
    return null;
  }
  try {
    const { sessionId, runId } = await sendToAnalyst(ctx, stores, analysis, agent.name, built.prompt, reusableSession(previous[0], agent.id));
    await stores.analyses.attachRun(analysis.id, sessionId, runId);
    publishAnalysis(ctx, analysis, "running");
    return { analysisId: analysis.id, runId };
  } catch (error) {
    await failAnalysis(ctx, stores.analyses, analysis, `Paperclip didn't start the analyst's run: ${errorText(error)}`, null);
    if (origin === "click") throw error;
    return null;
  }
}

async function startAnalysis(
  ctx: PluginContext,
  stores: Stores,
  params: Record<string, unknown>,
  context: PluginPerformActionContext,
): Promise<AnalyzeResult> {
  if (context.actor.type !== "user" || !context.actor.userId) {
    throw new Error("Only a board user can analyze a decision");
  }
  const companyId = context.companyId ?? requiredString(params, "companyId");
  const settings = settingsRefusal(companyId);
  if (settings) throw new Error(settings);
  const { issue, comments, record } = await findRecord(ctx, companyId, requiredString(params, "issueId"), null);
  if (record.kind !== "decision") throw new Error("Only a decision can be analyzed");
  if (needsConfirmation(record.state) && params.confirmOpen !== true) {
    throw new Error("This decision is still open: confirm that the Arbiter's next run on this issue may read the analysis");
  }
  const result = await beginAnalysis(ctx, stores, { companyId, issue, comments, record, origin: "click", requestedByUserId: context.actor.userId });
  if (!result) throw new Error("The analysis didn't start");
  return result;
}

/**
 * Starts an automatic analysis when the decision's current state calls for
 * one (`automaticAnalysisCheck`). It reads the issue's current labels, never
 * the event that prompted the check.
 */
async function considerAutomaticAnalysis(ctx: PluginContext, stores: Stores, companyId: string, issueId: string): Promise<void> {
  if (!automaticAnalysisOn(companyId)) return;
  const issue = await ctx.issues.get(issueId, companyId);
  if (!issue || recordKind(issue) !== "decision") return;
  const record = holderRecords(issue, null)[0];
  if (!record) return;
  const now = new Date();
  const analyses = (await stores.analyses.listForIssue(companyId, issueId)).map((analysis) => effectiveAnalysis(analysis, now));
  if (automaticAnalysisCheck(record, analyses) !== "due") return;
  const comments = await ctx.issues.listComments(issueId, companyId);
  const started = await beginAnalysis(ctx, stores, { companyId, issue, comments, record, origin: "automatic", requestedByUserId: null });
  ctx.logger.info("arbitration automatic analysis", {
    issueId,
    state: record.state,
    proposal: record.proposal,
    started: started !== null,
    runId: started?.runId ?? null,
  });
}

/** Runs the automatic check for one decision after any check of it still in progress, so two never overlap. */
function queueAutomaticAnalysis(ctx: PluginContext, stores: Stores, companyId: string, issueId: string): Promise<void> {
  if (!automaticAnalysisOn(companyId)) return Promise.resolve();
  const key = `${companyId}:${issueId}`;
  const next = (automaticQueues.get(key) ?? Promise.resolve())
    .then(() => considerAutomaticAnalysis(ctx, stores, companyId, issueId))
    .catch((error) => {
      ctx.logger.warn("arbitration automatic analysis didn't start", { issueId, error: errorText(error) });
    });
  automaticQueues.set(key, next);
  void next.then(() => {
    if (automaticQueues.get(key) === next) automaticQueues.delete(key);
  });
  return next;
}

async function onIssueUpdated(ctx: PluginContext, stores: Stores, event: PluginEvent): Promise<void> {
  if (event.entityType !== "issue" || !event.entityId) return;
  await queueAutomaticAnalysis(ctx, stores, event.companyId, event.entityId);
}

const plugin = definePlugin({
  multiCompanyConfig: true,

  async setup(ctx) {
    const stores: Stores = { reviews: sqlReviewStore(ctx.db), analyses: sqlAnalysisStore(ctx.db) };
    ctx.data.register(DATA_KEYS.records, (params) => loadRecords(ctx, stores, params));
    ctx.data.register(DATA_KEYS.exchange, (params) => loadExchange(ctx, stores, params));
    ctx.actions.register(ACTION_KEYS.review, (params, context) => recordReview(ctx, stores, params, context));
    ctx.actions.register(ACTION_KEYS.analyze, (params, context) => startAnalysis(ctx, stores, params, context));
    ctx.events.on("issue.updated", (event) => onIssueUpdated(ctx, stores, event));
    try {
      const interrupted = await stores.analyses.interruptRunning({
        error: INTERRUPTED_BY_RESTART,
        finishedAt: new Date().toISOString(),
        companyId: null,
        startedBefore: null,
      });
      if (interrupted > 0) ctx.logger.info("arbitration marked analyses interrupted by the restart", { interrupted });
    } catch (error) {
      ctx.logger.error("arbitration couldn't mark running analyses interrupted", { error: errorText(error) });
    }
    ctx.logger.info("arbitration ready");
  },

  async onConfigChanged(config, context) {
    if (context?.companyId) {
      companySettings.set(context.companyId, { analysis: analysisEnabled(config), automatic: automaticAnalysisEnabled(config) });
    }
  },

  async onHealth() {
    return { status: "ok", message: "Arbitration ready" };
  },
});

export default plugin;
runWorker(plugin, import.meta.url);
