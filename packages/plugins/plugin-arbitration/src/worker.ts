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
  CONVERSATION_ENDED,
  INTERRUPTED_BY_RESTART,
  INTERRUPTED_BY_TIMEOUT,
  analysisCommentBody,
  analystInSetup,
  analystLaneRefusal,
  analysisView,
  automaticAnalysisCheck,
  checkReply,
  confirmationRefusal,
  effectiveAnalysis,
  postedAnalysisComment,
  sqlAnalysisStore,
  staleCutoff,
  supersededConversations,
  waitForAnalystSetup,
  withScopeRetry,
  type AnalysisOrigin,
  type AnalysisStatus,
  type AnalysisStore,
  type AnalysisView,
  type DecisionAnalysis,
} from "./analysis.js";
import {
  ACTION_KEYS,
  ANALYST_AGENT_KEY,
  ANALYST_INSTRUCTIONS_ENTRY_FILE,
  ANALYST_INSTRUCTIONS_MAX_CHARS,
  CONFIG_KEYS,
  DATA_KEYS,
  PLUGIN_ID,
  analysisStreamChannel,
} from "./constants.js";
import { AGREEMENT_ID_LENGTH, oneOf } from "./contract.js";
import { SHIPPED_ANALYST_INSTRUCTIONS, savedAnalystInstructions } from "./instructions.js";
import { analysisAuthorship, buildAnalysisMessage, buildQuestionMessage, entriesSince, type AnalysisAuthorship } from "./messages.js";
import {
  CONVERSATION_ENDED_ACTIVITY_ACTION,
  NOT_NEWEST_ANALYSIS,
  QUESTION_ACTIVITY_ACTION,
  QUESTION_INTERRUPTED_BY_RESTART,
  QUESTION_INTERRUPTED_BY_TIMEOUT,
  QUESTION_RUNNING,
  checkAnswer,
  conversationView,
  effectiveQuestion,
  parseQuestion,
  sqlQuestionStore,
  type AnalysisQuestion,
  type QuestionFinish,
  type QuestionStore,
} from "./questions.js";
import { readAgreementComments } from "./agreement-comments.js";
import {
  KIND_FILTERS,
  RECORD_ISSUE_FILTER,
  RECORD_STATES,
  RECORDS_PAGE_SIZE,
  agentSummaries,
  exchangeEntries,
  holderRecords,
  iso,
  matchesKindFilter,
  matchesProject,
  pageOf,
  recordKind,
  recordSnapshot,
  sortRows,
  type KindFilter,
  type ProjectFilter,
  type RecordRow,
  type RecordState,
} from "./records.js";
import {
  REVIEW_ACTIVITY_ACTION,
  REVIEW_FILTERS,
  groupReviews,
  matchesReviewFilter,
  parseReviewInput,
  recordKey,
  reviewStatus,
  sqlReviewStore,
  type DecisionReview,
  type ReviewFilter,
  type ReviewStore,
} from "./reviews.js";
import type {
  AnalysisStreamEvent,
  AnalyzeResult,
  AskResult,
  EndConversationResult,
  ExchangeView,
  InstructionsView,
  LatestView,
  ProjectOption,
  RecordsView,
  ReviewResult,
  ReviewedRecord,
} from "./views.js";

export const ISSUE_PAGE_SIZE = 500;

interface CompanySettings {
  analysis: boolean;
  automatic: boolean;
  /** The analyst's instructions the company's saved settings give. */
  instructions: string;
  /** Whether those are the settings' own text rather than the shipped instructions. */
  instructionsSaved: boolean;
}

const companySettings = new Map<string, CompanySettings>();
/** The context `setup` received, for the hooks Paperclip calls without one. */
let pluginContext: PluginContext | null = null;
const automaticQueues = new Map<string, Promise<void>>();
const UNAVAILABLE_ANALYST_STATUSES: ReadonlySet<string> = new Set(["paused", "terminated", "pending_approval"]);

interface Stores {
  reviews: ReviewStore;
  analyses: AnalysisStore;
  questions: QuestionStore;
}

interface AnalysisJob {
  analysis: DecisionAnalysis;
  agentName: string;
  sessionId: string;
}

/** Results whose save failed after the retries, per company, saved again at that company's next page load or action. */
const keptSaves = new Map<string, Map<string, () => Promise<void>>>();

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

function publish(ctx: PluginContext, companyId: string, event: AnalysisStreamEvent): void {
  const channel = analysisStreamChannel(companyId);
  try {
    ctx.streams.open(channel, companyId);
    ctx.streams.emit(channel, event);
  } catch (error) {
    ctx.logger.warn("arbitration status was not streamed", { analysisId: event.analysisId, error: errorText(error) });
  }
}

function publishAnalysis(ctx: PluginContext, analysis: DecisionAnalysis, status: AnalysisStatus, extra: Partial<AnalysisStreamEvent> = {}): void {
  publish(ctx, analysis.companyId, { issueId: analysis.issueId, analysisId: analysis.id, status, origin: analysis.origin, ...extra });
}

/**
 * Saves a result with the scope retries; when the save still fails, keeps it
 * in memory and logs it, so the company's next page load or action saves it.
 * Each save must be safe to run twice.
 */
async function saveOrKeep(ctx: PluginContext, companyId: string, key: string, save: () => Promise<void>): Promise<void> {
  try {
    await withScopeRetry(save);
  } catch (error) {
    ctx.logger.error("arbitration kept a result it couldn't save", { key, error: errorText(error) });
    const saves = keptSaves.get(companyId) ?? new Map<string, () => Promise<void>>();
    saves.set(key, save);
    keptSaves.set(companyId, saves);
  }
}

async function saveKeptResults(ctx: PluginContext, companyId: string): Promise<void> {
  const saves = keptSaves.get(companyId);
  if (!saves) return;
  for (const [key, save] of [...saves]) {
    try {
      await save();
      saves.delete(key);
      ctx.logger.info("arbitration saved a kept result", { key });
    } catch (error) {
      ctx.logger.warn("arbitration still can't save a kept result", { key, error: errorText(error) });
    }
  }
  if (saves.size === 0) keptSaves.delete(companyId);
}

/** The issues holding a record, page by page: the host lists only the issues whose kind label names a record kind. */
async function listRecordIssues(ctx: PluginContext, companyId: string): Promise<Issue[]> {
  const all: Issue[] = [];
  for (let offset = 0; ; offset += ISSUE_PAGE_SIZE) {
    const page = await ctx.issues.list({ companyId, kvLabel: [RECORD_ISSUE_FILTER], limit: ISSUE_PAGE_SIZE, offset });
    all.push(...page);
    if (page.length < ISSUE_PAGE_SIZE) return all;
  }
}

/**
 * Every record in the company, newest first. The kind check stays after the
 * list's label filter because a Paperclip server older than the filter
 * ignores it and lists every issue.
 */
async function companyRecords(ctx: PluginContext, companyId: string): Promise<RecordRow[]> {
  const holders = (await listRecordIssues(ctx, companyId)).filter((issue) => recordKind(issue) !== null);
  const comments = await readAgreementComments(ctx.db, companyId, holders);
  const rows = holders.flatMap((issue) => holderRecords(issue, recordKind(issue) === "agreement" ? comments.get(issue.id) ?? [] : null));
  return sortRows(rows);
}

function withReview(row: RecordRow, reviews: readonly DecisionReview[]): ReviewedRecord {
  return { ...row, review: reviewStatus(row, reviews) };
}

/** The filters the `records` and `latest` data keys share: the Arbitration page's, and a record state. */
interface RecordFilters {
  project: ProjectFilter;
  kind: KindFilter;
  review: ReviewFilter;
  state: RecordState | null;
}

function recordFilters(params: Record<string, unknown>): RecordFilters {
  return {
    project: parseProjectFilter(optionalString(params, "project")),
    kind: choice(params, "kind", KIND_FILTERS) ?? "all",
    review: choice(params, "review", REVIEW_FILTERS) ?? "all",
    state: choice(params, "state", RECORD_STATES),
  };
}

/** The records that match every filter, newest first, each with its review status. */
function matchingRecords(rows: readonly RecordRow[], reviews: readonly DecisionReview[], filters: RecordFilters): ReviewedRecord[] {
  const byRecord = groupReviews(reviews);
  return rows
    .filter((row) => matchesProject(row, filters.project) && matchesKindFilter(row, filters.kind) && (filters.state === null || row.state === filters.state))
    .map((row) => withReview(row, byRecord.get(recordKey(row.issueId, row.commentPrefix)) ?? []))
    .filter((row) => matchesReviewFilter(row.review.state, filters.review));
}

/** The `page` parameter: a whole number from 1, and 1 when it's absent. */
export function parsePage(params: Record<string, unknown>): number {
  const value = params.page;
  if (value === undefined || value === null) return 1;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1) throw new Error("page must be a whole number from 1");
  return value;
}

/** One page of the records that match the filters, with the counts the page's filters show. */
async function loadRecords(ctx: PluginContext, stores: Stores, params: Record<string, unknown>): Promise<RecordsView> {
  const companyId = requiredString(params, "companyId");
  const filters = recordFilters(params);
  const requestedPage = parsePage(params);
  await saveKeptResults(ctx, companyId);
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
  const matching = matchingRecords(rows, reviews, filters);
  const shown = pageOf(matching, requestedPage);
  return {
    rows: shown.rows,
    matches: matching.length,
    page: shown.page,
    pageSize: RECORDS_PAGE_SIZE,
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

interface AnalystReading {
  agent: Agent | null;
  lookupRefusal: string | null;
}

async function readAnalyst(ctx: PluginContext, companyId: string): Promise<AnalystReading> {
  try {
    return { agent: (await ctx.agents.managed.get(ANALYST_AGENT_KEY, companyId)).agent, lookupRefusal: null };
  } catch (error) {
    return { agent: null, lookupRefusal: `Paperclip couldn't read the Arbitration Analyst: ${errorText(error)}` };
  }
}

async function decisionViews(
  ctx: PluginContext,
  companyId: string,
  record: RecordRow,
  analyses: DecisionAnalysis[],
  questions: AnalysisQuestion[],
): Promise<Pick<ExchangeView, "analysis" | "conversation">> {
  const { agent, lookupRefusal } = await readAnalyst(ctx, companyId);
  const now = new Date();
  const refusal = settingsRefusal(companyId) ?? lookupRefusal ?? analystRefusal(agent);
  const questionRunning = questions.some((question) => effectiveQuestion(question, now).status === "running");
  const analyst = agent ? { id: agent.id, name: agent.name, status: agent.status } : null;
  return {
    analysis: analysisView(record, analyses, analyst, refusal ?? (questionRunning ? QUESTION_RUNNING : null), now),
    conversation: conversationView({ analyses: analyses.map((analysis) => effectiveAnalysis(analysis, now)), questions, analyst: agent, refusal, now }),
  };
}

async function logAnalyzed(ctx: PluginContext, analysis: DecisionAnalysis, commentId: string, runId: string | null, repaired: boolean): Promise<void> {
  await ctx.activity.log({
    companyId: analysis.companyId,
    message: ANALYSIS_ACTIVITY_ACTION,
    entityType: "issue",
    entityId: analysis.issueId,
    metadata: {
      analysisId: analysis.id,
      commentId,
      runId,
      analystAgentId: analysis.agentId,
      recordState: analysis.recordState,
      recordProposal: analysis.recordProposal,
      recordOption: analysis.recordOption,
      origin: analysis.origin,
      requestedByUserId: analysis.requestedByUserId,
      ...(repaired ? { recordedFromPostedComment: true } : {}),
    },
  });
}

/** Closes an agent session and marks the analyses on it closed. A session Paperclip no longer has counts as closed. */
async function endSession(ctx: PluginContext, stores: Stores, companyId: string, sessionId: string): Promise<string> {
  await ctx.agents.sessions.close(sessionId, companyId).catch((error: unknown) => {
    if (!/session not found/i.test(errorText(error))) throw error;
  });
  const closedAt = new Date().toISOString();
  await stores.analyses.closeConversation(companyId, sessionId, closedAt);
  return closedAt;
}

/** Keeps one conversation open per decision: the newest done analysis's (`supersededConversations`). */
async function closeSupersededConversations(ctx: PluginContext, stores: Stores, companyId: string, issueId: string): Promise<void> {
  for (const analysis of supersededConversations(await stores.analyses.listForIssue(companyId, issueId))) {
    try {
      await endSession(ctx, stores, companyId, analysis.sessionId!);
    } catch (error) {
      ctx.logger.warn("arbitration analysis conversation did not close", { analysisId: analysis.id, error: errorText(error) });
    }
  }
}

/**
 * Records as done each analysis that isn't but whose run's comment is on the
 * issue: its save failed, or the worker restarted after posting it.
 */
async function recordPostedAnalyses(
  ctx: PluginContext,
  stores: Stores,
  record: RecordRow,
  comments: IssueComment[],
  analyses: DecisionAnalysis[],
): Promise<DecisionAnalysis[]> {
  const companyId = analyses[0]?.companyId;
  if (!companyId) return analyses;
  const claimed = new Set(analyses.flatMap((analysis) => (analysis.commentId ? [analysis.commentId] : [])));
  let recorded = 0;
  try {
    for (const analysis of analyses) {
      const comment = postedAnalysisComment(analysis, comments, claimed);
      if (!comment || !(await stores.analyses.markPosted(analysis.id, comment.id, iso(comment.createdAt) ?? new Date().toISOString()))) continue;
      claimed.add(comment.id);
      recorded += 1;
      ctx.logger.info("arbitration recorded a posted analysis", { analysisId: analysis.id, issueId: record.issueId, commentId: comment.id });
      await logAnalyzed(ctx, analysis, comment.id, analysis.runId, true);
    }
    if (recorded === 0) return analyses;
    await closeSupersededConversations(ctx, stores, companyId, record.issueId);
    return await stores.analyses.listForIssue(companyId, record.issueId);
  } catch (error) {
    ctx.logger.warn("arbitration couldn't record a posted analysis", { issueId: record.issueId, error: errorText(error) });
    return analyses;
  }
}

async function loadExchange(ctx: PluginContext, stores: Stores, params: Record<string, unknown>): Promise<ExchangeView> {
  const companyId = requiredString(params, "companyId");
  const prefix = optionalString(params, "comment");
  await saveKeptResults(ctx, companyId);
  const { issue, comments, record } = await findRecord(ctx, companyId, requiredString(params, "issueId"), prefix);
  const isDecision = record.kind === "decision";
  const [agents, reviews, stored, questions] = await Promise.all([
    ctx.agents.list({ companyId }),
    stores.reviews.listForRecord(companyId, record.issueId, record.commentPrefix),
    isDecision ? stores.analyses.listForIssue(companyId, record.issueId) : Promise.resolve([]),
    isDecision ? stores.questions.listForIssue(companyId, record.issueId) : Promise.resolve([]),
  ]);
  const analyses = isDecision ? await recordPostedAnalyses(ctx, stores, record, comments, stored) : [];
  const summaries = agentSummaries(agents);
  const project = record.projectId ? await ctx.projects.get(record.projectId, companyId) : null;
  const views = isDecision ? await decisionViews(ctx, companyId, record, analyses, questions) : { analysis: null, conversation: null };
  return {
    record: withReview(record, reviews),
    projectName: project?.name ?? null,
    entries: exchangeEntries(issue, comments, summaries, prefix),
    agents: [...summaries.values()],
    reviews,
    ...views,
  };
}

function choice<T extends string>(params: Record<string, unknown>, key: string, values: readonly T[]): T | null {
  const value = optionalString(params, key);
  if (value === null) return null;
  const known = oneOf(values, value);
  if (!known) throw new Error(`${key} must be one of: ${values.join(", ")}`);
  return known;
}

/** The newest record that matches the Arbitration page's filters and a state, as `paperclipai arbitration latest` asks. */
async function loadLatest(ctx: PluginContext, stores: Stores, params: Record<string, unknown>): Promise<LatestView> {
  const companyId = requiredString(params, "companyId");
  const filters = recordFilters(params);
  await saveKeptResults(ctx, companyId);
  const [rows, reviews] = await Promise.all([companyRecords(ctx, companyId), stores.reviews.listForCompany(companyId)]);
  const matching = matchingRecords(rows, reviews, filters);
  const newest = matching[0];
  if (!newest) return { matches: 0, record: null, exchange: null };
  const exchange = await loadExchange(ctx, stores, { companyId, issueId: newest.issueId, comment: newest.commentPrefix });
  return { matches: matching.length, record: exchange.record, exchange };
}

function boardUser(context: PluginPerformActionContext, params: Record<string, unknown>, what: string): { companyId: string; userId: string } {
  if (context.actor.type !== "user" || !context.actor.userId) throw new Error(`Only a board user can ${what}`);
  return { companyId: context.companyId ?? requiredString(params, "companyId"), userId: context.actor.userId };
}

async function recordReview(
  ctx: PluginContext,
  stores: Stores,
  params: Record<string, unknown>,
  context: PluginPerformActionContext,
): Promise<ReviewResult> {
  const { companyId, userId } = boardUser(context, params, "review a decision");
  await saveKeptResults(ctx, companyId);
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
    reviewerUserId: userId,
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
  ctx.logger.warn("arbitration analysis failed", { analysisId: analysis.id, issueId: analysis.issueId, origin: analysis.origin, runId, error });
  const finishedAt = new Date().toISOString();
  await saveOrKeep(ctx, analysis.companyId, `analysis:${analysis.id}`, async () => {
    await store.finish(analysis.id, { status: "failed", runId, error, finishedAt });
    publishAnalysis(ctx, analysis, "failed");
  });
}

async function settleAnalysis(ctx: PluginContext, stores: Stores, job: AnalysisJob, event: AgentSessionEvent): Promise<void> {
  await postAnalysis(ctx, stores, job, event);
  await queueAutomaticAnalysis(ctx, stores, job.analysis.companyId, job.analysis.issueId);
}

/** Posts the analyst's synopsis as its comment and records the analysis done. Its conversation stays open for questions. */
async function postAnalysis(ctx: PluginContext, stores: Stores, job: AnalysisJob, event: AgentSessionEvent): Promise<void> {
  const { analysis } = job;
  if (event.eventType === "error") {
    await failAnalysis(ctx, stores.analyses, analysis, `The analyst's run ended without a reply: ${event.message ?? "no reason given"}.`, event.runId);
    return;
  }
  const reply = checkReply(event.message);
  if (!reply.ok) {
    await failAnalysis(ctx, stores.analyses, analysis, reply.reason, event.runId);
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
    await failAnalysis(ctx, stores.analyses, analysis, `Paperclip refused the analysis comment: ${errorText(error)}`, event.runId);
    return;
  }
  const adapterSessionId = event.adapterSessionId ?? null;
  const workspaceCwd = event.workspaceCwd ?? null;
  const finishedAt = new Date().toISOString();
  await saveOrKeep(ctx, analysis.companyId, `analysis:${analysis.id}`, async () => {
    const finished = await stores.analyses.finish(analysis.id, { status: "done", runId: event.runId, commentId, finishedAt, adapterSessionId, workspaceCwd });
    if (!finished) await stores.analyses.updateConversation(analysis.id, adapterSessionId, workspaceCwd);
    publishAnalysis(ctx, analysis, "done");
    if (finished) await logAnalyzed(ctx, analysis, commentId, event.runId, false);
  });
  await closeSupersededConversations(ctx, stores, analysis.companyId, analysis.issueId).catch((error: unknown) => {
    ctx.logger.warn("arbitration couldn't close superseded conversations", { analysisId: analysis.id, error: errorText(error) });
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

/** Writes the instructions the company's saved settings give to the analyst; writes nothing while the analyst doesn't exist. */
async function writeAnalystInstructions(ctx: PluginContext, companyId: string): Promise<void> {
  const instructions = companySettings.get(companyId)?.instructions ?? SHIPPED_ANALYST_INSTRUCTIONS;
  try {
    await ctx.agents.managed.setInstructions(ANALYST_AGENT_KEY, companyId, instructions);
  } catch (error) {
    throw new Error(`Paperclip didn't save the analyst's instructions from the plugin's settings: ${errorText(error)}`);
  }
}

/** The instructions the plugin writes to the company's analyst, their source, and the analyst; creates no analyst. */
async function loadInstructions(ctx: PluginContext, params: Record<string, unknown>): Promise<InstructionsView> {
  const companyId = requiredString(params, "companyId");
  const settings = companySettings.get(companyId);
  const { agent, lookupRefusal } = await readAnalyst(ctx, companyId);
  if (lookupRefusal) throw new Error(lookupRefusal);
  return {
    source: settings?.instructionsSaved ? "saved" : "shipped",
    instructions: settings?.instructions ?? SHIPPED_ANALYST_INSTRUCTIONS,
    entryFile: ANALYST_INSTRUCTIONS_ENTRY_FILE,
    maxChars: ANALYST_INSTRUCTIONS_MAX_CHARS,
    analyst: agent ? { id: agent.id, name: agent.name, status: agent.status } : null,
  };
}

async function readyAnalyst(ctx: PluginContext, companyId: string): Promise<Agent> {
  const reconciled = (await ctx.agents.managed.reconcile(ANALYST_AGENT_KEY, companyId)).agent;
  if (!reconciled) throw new Error("Paperclip didn't create the Arbitration Analyst for this company");
  const agent = await waitForAnalystSetup(reconciled, async () => (await ctx.agents.managed.get(ANALYST_AGENT_KEY, companyId)).agent);
  if (!agent) throw new Error("The Arbitration Analyst was removed while Paperclip set it up");
  await writeAnalystInstructions(ctx, companyId);
  return agent;
}

function promptFor(
  record: RecordRow,
  entries: ReturnType<typeof exchangeEntries>,
  authorship: AnalysisAuthorship,
): { prompt: string; refusal: null } | { prompt: null; refusal: string } {
  try {
    return { prompt: buildAnalysisMessage(record, entries, authorship), refusal: null };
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
  await stores.questions.interruptRunning({
    error: QUESTION_INTERRUPTED_BY_TIMEOUT,
    finishedAt: now.toISOString(),
    companyId,
    startedBefore: staleCutoff(now),
  });
  const [agents, previous, questions] = await Promise.all([
    ctx.agents.list({ companyId }),
    stores.analyses.listForIssue(companyId, record.issueId),
    stores.questions.listForIssue(companyId, record.issueId),
  ]);
  if (questions.some((question) => question.status === "running")) {
    if (origin === "click") throw new Error(QUESTION_RUNNING);
    return null;
  }
  const analystAgentId = (await ctx.agents.managed.get(ANALYST_AGENT_KEY, companyId)).agent?.id ?? null;
  const built = promptFor(record, exchangeEntries(issue, comments, agentSummaries(agents), null), analysisAuthorship(previous, analystAgentId));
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
    conversationClosedAt: null,
    adapterSessionId: null,
    workspaceCwd: null,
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
  const { companyId, userId } = boardUser(context, params, "analyze a decision");
  await saveKeptResults(ctx, companyId);
  const settings = settingsRefusal(companyId);
  if (settings) throw new Error(settings);
  const { issue, comments, record } = await findRecord(ctx, companyId, requiredString(params, "issueId"), null);
  if (record.kind !== "decision") throw new Error("Only a decision can be analyzed");
  const unconfirmed = confirmationRefusal(record.state);
  if (unconfirmed && params.confirmOpen !== true) throw new Error(unconfirmed);
  const result = await beginAnalysis(ctx, stores, { companyId, issue, comments, record, origin: "click", requestedByUserId: userId });
  if (!result) throw new Error("The analysis didn't start");
  return result;
}

interface QuestionJob {
  question: AnalysisQuestion;
  analysis: DecisionAnalysis;
}

async function finishQuestion(
  ctx: PluginContext,
  stores: Stores,
  job: QuestionJob,
  finish: QuestionFinish,
  event: AgentSessionEvent | null,
): Promise<void> {
  const { question, analysis } = job;
  if (finish.status !== "done") ctx.logger.warn("arbitration question failed", { questionId: question.id, analysisId: analysis.id, runId: finish.runId ?? null, error: finish.error });
  await saveOrKeep(ctx, question.companyId, `question:${question.id}`, async () => {
    const finished = await stores.questions.finish(question.id, finish);
    if (finish.status === "done" && event) {
      await stores.analyses.updateConversation(analysis.id, event.adapterSessionId ?? null, event.workspaceCwd ?? null);
    }
    publishAnalysis(ctx, analysis, finish.status, { questionId: question.id });
    if (!finished || finish.status !== "done") return;
    await ctx.activity.log({
      companyId: question.companyId,
      message: QUESTION_ACTIVITY_ACTION,
      entityType: "issue",
      entityId: question.issueId,
      metadata: { questionId: question.id, analysisId: analysis.id, runId: finish.runId ?? null, analystAgentId: analysis.agentId, askedByUserId: question.askedByUserId },
    });
  });
}

async function settleQuestion(ctx: PluginContext, stores: Stores, job: QuestionJob, event: AgentSessionEvent): Promise<void> {
  const finishedAt = new Date().toISOString();
  const reply = event.eventType === "error"
    ? { ok: false as const, reason: `The analyst's run ended without an answer: ${event.message ?? "no reason given"}.` }
    : checkAnswer(event.message);
  const finish: QuestionFinish = reply.ok
    ? { status: "done", runId: event.runId, answer: reply.answer, finishedAt }
    : { status: "failed", runId: event.runId, error: reply.reason, finishedAt };
  await finishQuestion(ctx, stores, job, finish, event);
  await queueAutomaticAnalysis(ctx, stores, job.question.companyId, job.question.issueId);
}

function questionEventHandler(ctx: PluginContext, stores: Stores, job: QuestionJob) {
  let settled = false;
  return (event: AgentSessionEvent): Promise<void> | void => {
    if (settled || (event.eventType !== "done" && event.eventType !== "error")) return;
    settled = true;
    return settleQuestion(ctx, stores, job, event).catch((error) => {
      ctx.logger.error("arbitration question could not be settled", { questionId: job.question.id, error: errorText(error) });
    });
  };
}

/**
 * Sends a board user's question about the decision's newest done analysis to
 * the analyst, in that analysis's own conversation. The answer is saved in
 * the plugin only: nothing is posted on the issue.
 */
async function askQuestion(
  ctx: PluginContext,
  stores: Stores,
  params: Record<string, unknown>,
  context: PluginPerformActionContext,
): Promise<AskResult> {
  const { companyId, userId } = boardUser(context, params, "ask about a decision");
  await saveKeptResults(ctx, companyId);
  const settings = settingsRefusal(companyId);
  if (settings) throw new Error(settings);
  const text = parseQuestion(params.question);
  const analysisId = requiredString(params, "analysisId");
  const { issue, comments, record } = await findRecord(ctx, companyId, requiredString(params, "issueId"), null);
  if (record.kind !== "decision") throw new Error("Only a decision's analysis takes questions");
  const now = new Date();
  await stores.questions.interruptRunning({ error: QUESTION_INTERRUPTED_BY_TIMEOUT, finishedAt: now.toISOString(), companyId, startedBefore: staleCutoff(now) });
  const analyses = (await stores.analyses.listForIssue(companyId, record.issueId)).map((analysis) => effectiveAnalysis(analysis, now));
  const analysis = analyses.find((candidate) => candidate.status === "done");
  if (!analysis || analysis.id !== analysisId) throw new Error(NOT_NEWEST_ANALYSIS);
  const sessionId = analysis.sessionId;
  if (!sessionId || analysis.conversationClosedAt) throw new Error(CONVERSATION_ENDED);
  if (analyses.some((candidate) => candidate.status === "running")) throw new Error("An analysis of this decision is running.");
  const { agent, lookupRefusal } = await readAnalyst(ctx, companyId);
  const refusal = lookupRefusal ?? analystRefusal(agent);
  if (refusal) throw new Error(refusal);
  const entries = exchangeEntries(issue, comments, agentSummaries(await ctx.agents.list({ companyId })), null);
  const added = entriesSince(analysis, entries, analysisAuthorship(analyses, agent?.id ?? null));
  const prompt = buildQuestionMessage({ record, analysis, added, question: text });
  await writeAnalystInstructions(ctx, companyId);
  const question: AnalysisQuestion = {
    id: randomUUID(),
    companyId,
    issueId: record.issueId,
    analysisId: analysis.id,
    question: text,
    askedByUserId: userId,
    status: "running",
    answer: null,
    runId: null,
    error: null,
    createdAt: now.toISOString(),
    finishedAt: null,
  };
  if (!(await stores.questions.startRunning(question))) throw new Error(QUESTION_RUNNING);
  const job: QuestionJob = { question, analysis };
  try {
    const { runId } = await ctx.agents.sessions.sendMessage(sessionId, companyId, {
      prompt,
      reason: "Arbitration decision question",
      onEvent: questionEventHandler(ctx, stores, job),
    });
    await stores.questions.attachRun(question.id, runId);
    publishAnalysis(ctx, analysis, "running", { questionId: question.id });
    return { questionId: question.id, analysisId: analysis.id, runId };
  } catch (error) {
    const ended = /session not found/i.test(errorText(error));
    if (ended) await stores.analyses.closeConversation(companyId, sessionId, new Date().toISOString());
    const reason = ended ? CONVERSATION_ENDED : `Paperclip didn't start the analyst's run: ${errorText(error)}`;
    await finishQuestion(ctx, stores, job, { status: "failed", error: reason, finishedAt: new Date().toISOString() }, null);
    throw new Error(reason);
  }
}

/** Closes the analysis's conversation at a board user's request. Its thread stays on the page, read only. */
async function endConversation(
  ctx: PluginContext,
  stores: Stores,
  params: Record<string, unknown>,
  context: PluginPerformActionContext,
): Promise<EndConversationResult> {
  const { companyId, userId } = boardUser(context, params, "end a conversation");
  await saveKeptResults(ctx, companyId);
  const analysisId = requiredString(params, "analysisId");
  const { record } = await findRecord(ctx, companyId, requiredString(params, "issueId"), null);
  const analysis = (await stores.analyses.listForIssue(companyId, record.issueId)).find((candidate) => candidate.id === analysisId);
  if (!analysis || analysis.status !== "done" || !analysis.sessionId) throw new Error("This analysis has no conversation to end");
  if (analysis.conversationClosedAt) return { analysisId, conversationClosedAt: analysis.conversationClosedAt };
  const now = new Date();
  const questions = await stores.questions.listForIssue(companyId, record.issueId);
  if (questions.some((question) => effectiveQuestion(question, now).status === "running")) throw new Error(QUESTION_RUNNING);
  const conversationClosedAt = await endSession(ctx, stores, companyId, analysis.sessionId);
  await ctx.activity.log({
    companyId,
    message: CONVERSATION_ENDED_ACTIVITY_ACTION,
    entityType: "issue",
    entityId: record.issueId,
    metadata: { analysisId, endedByUserId: userId },
  });
  publishAnalysis(ctx, analysis, analysis.status, { conversationEnded: true });
  return { analysisId, conversationClosedAt };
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
    pluginContext = ctx;
    const stores: Stores = { reviews: sqlReviewStore(ctx.db), analyses: sqlAnalysisStore(ctx.db), questions: sqlQuestionStore(ctx.db) };
    keptSaves.clear();
    ctx.data.register(DATA_KEYS.records, (params) => loadRecords(ctx, stores, params));
    ctx.data.register(DATA_KEYS.exchange, (params) => loadExchange(ctx, stores, params));
    ctx.data.register(DATA_KEYS.latest, (params) => loadLatest(ctx, stores, params));
    ctx.data.register(DATA_KEYS.instructions, (params) => loadInstructions(ctx, params));
    ctx.actions.register(ACTION_KEYS.review, (params, context) => recordReview(ctx, stores, params, context));
    ctx.actions.register(ACTION_KEYS.analyze, (params, context) => startAnalysis(ctx, stores, params, context));
    ctx.actions.register(ACTION_KEYS.ask, (params, context) => askQuestion(ctx, stores, params, context));
    ctx.actions.register(ACTION_KEYS.endConversation, (params, context) => endConversation(ctx, stores, params, context));
    ctx.events.on("issue.updated", (event) => onIssueUpdated(ctx, stores, event));
    try {
      const interrupted = await stores.analyses.interruptRunning({
        error: INTERRUPTED_BY_RESTART,
        finishedAt: new Date().toISOString(),
        companyId: null,
        startedBefore: null,
      });
      const questions = await stores.questions.interruptRunning({
        error: QUESTION_INTERRUPTED_BY_RESTART,
        finishedAt: new Date().toISOString(),
        companyId: null,
        startedBefore: null,
      });
      if (interrupted + questions > 0) ctx.logger.info("arbitration marked runs interrupted by the restart", { interrupted, questions });
    } catch (error) {
      ctx.logger.error("arbitration couldn't mark running analyses and questions interrupted", { error: errorText(error) });
    }
    ctx.logger.info("arbitration ready");
  },

  async onConfigChanged(config, context) {
    const companyId = context?.companyId;
    if (!companyId) return;
    const saved = savedAnalystInstructions(config);
    companySettings.set(companyId, {
      analysis: analysisEnabled(config),
      automatic: automaticAnalysisEnabled(config),
      instructions: saved ?? SHIPPED_ANALYST_INSTRUCTIONS,
      instructionsSaved: saved !== null,
    });
    if (!pluginContext) return;
    try {
      await writeAnalystInstructions(pluginContext, companyId);
    } catch (error) {
      pluginContext.logger.warn("arbitration couldn't write the analyst's instructions after a settings change", { companyId, error: errorText(error) });
    }
  },

  async onHealth() {
    return { status: "ok", message: "Arbitration ready" };
  },
});

export default plugin;
runWorker(plugin, import.meta.url);
