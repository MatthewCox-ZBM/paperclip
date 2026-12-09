import { randomUUID } from "node:crypto";
import {
  definePlugin,
  runWorker,
  type Issue,
  type PluginContext,
  type PluginPerformActionContext,
} from "@paperclipai/plugin-sdk";
import { AGREEMENT_ID_LENGTH } from "./contract.js";
import { ACTION_KEYS, DATA_KEYS } from "./manifest.js";
import {
  agentSummaries,
  exchangeEntries,
  holderRecords,
  matchesProject,
  recordKind,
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
import type { ExchangeView, ProjectOption, RecordsView, ReviewResult, ReviewedRecord } from "./views.js";

export const ISSUE_PAGE_SIZE = 500;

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

export function parseProjectFilter(value: string | null): ProjectFilter {
  if (value === null || value === "all") return { kind: "all" };
  if (value === "none") return { kind: "none" };
  return { kind: "project", projectId: value };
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

async function loadRecords(ctx: PluginContext, store: ReviewStore, params: Record<string, unknown>): Promise<RecordsView> {
  const companyId = requiredString(params, "companyId");
  const filter = parseProjectFilter(optionalString(params, "project"));
  const [rows, projects, agents, reviews] = await Promise.all([
    companyRecords(ctx, companyId),
    ctx.projects.list({ companyId }),
    ctx.agents.list({ companyId }),
    store.listForCompany(companyId),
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

async function loadExchange(ctx: PluginContext, store: ReviewStore, params: Record<string, unknown>): Promise<ExchangeView> {
  const companyId = requiredString(params, "companyId");
  const prefix = optionalString(params, "comment");
  const { issue, comments, record } = await findRecord(ctx, companyId, requiredString(params, "issueId"), prefix);
  const [agents, reviews] = await Promise.all([
    ctx.agents.list({ companyId }),
    store.listForRecord(companyId, record.issueId, record.commentPrefix),
  ]);
  const summaries = agentSummaries(agents);
  const project = record.projectId ? await ctx.projects.get(record.projectId, companyId) : null;
  return {
    record: withReview(record, reviews),
    projectName: project?.name ?? null,
    entries: exchangeEntries(issue, comments, summaries, prefix),
    agents: [...summaries.values()],
    reviews,
  };
}

async function recordReview(
  ctx: PluginContext,
  store: ReviewStore,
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
    recordState: record.state,
    recordProposal: record.proposal,
    recordOption: record.option,
    verdict: input.verdict,
    note: input.note,
    reviewerUserId: context.actor.userId,
    createdAt: new Date().toISOString(),
  };
  await store.add(review);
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

const plugin = definePlugin({
  async setup(ctx) {
    const store = sqlReviewStore(ctx.db);
    ctx.data.register(DATA_KEYS.records, (params) => loadRecords(ctx, store, params));
    ctx.data.register(DATA_KEYS.exchange, (params) => loadExchange(ctx, store, params));
    ctx.actions.register(ACTION_KEYS.review, (params, context) => recordReview(ctx, store, params, context));
    ctx.logger.info("arbitration ready");
  },

  async onHealth() {
    return { status: "ok", message: "Arbitration ready" };
  },
});

export default plugin;
runWorker(plugin, import.meta.url);
