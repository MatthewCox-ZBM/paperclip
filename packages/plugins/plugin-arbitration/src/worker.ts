import { definePlugin, runWorker, type Issue, type PluginContext } from "@paperclipai/plugin-sdk";
import { AGREEMENT_ID_LENGTH } from "./contract.js";
import { DATA_KEYS } from "./manifest.js";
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
import type { ExchangeView, ProjectOption, RecordsView } from "./views.js";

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

async function loadRecords(ctx: PluginContext, params: Record<string, unknown>): Promise<RecordsView> {
  const companyId = requiredString(params, "companyId");
  const filter = parseProjectFilter(optionalString(params, "project"));
  const [rows, projects, agents] = await Promise.all([
    companyRecords(ctx, companyId),
    ctx.projects.list({ companyId }),
    ctx.agents.list({ companyId }),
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
  return {
    rows: rows.filter((row) => matchesProject(row, filter)),
    projects: options,
    noProjectCount: rows.filter((row) => row.projectId === null).length,
    total: rows.length,
    agents: [...agentSummaries(agents).values()],
  };
}

async function loadExchange(ctx: PluginContext, params: Record<string, unknown>): Promise<ExchangeView> {
  const companyId = requiredString(params, "companyId");
  const issueId = requiredString(params, "issueId");
  const prefix = optionalString(params, "comment");
  if (prefix !== null && prefix.length !== AGREEMENT_ID_LENGTH) {
    throw new Error(`comment must be the first ${AGREEMENT_ID_LENGTH} characters of a comment id`);
  }
  const issue = await ctx.issues.get(issueId, companyId);
  if (!issue || recordKind(issue) === null) throw new Error("No Arbitration record on this issue");
  const [comments, agents] = await Promise.all([
    ctx.issues.listComments(issue.id, companyId),
    ctx.agents.list({ companyId }),
  ]);
  const record = holderRecords(issue, comments).find((row) => row.commentPrefix === prefix);
  if (!record) throw new Error(prefix ? `No agreement ${prefix} on this issue` : "This issue's record is an agreement: name its comment");
  const summaries = agentSummaries(agents);
  const project = record.projectId ? await ctx.projects.get(record.projectId, companyId) : null;
  return {
    record,
    projectName: project?.name ?? null,
    entries: exchangeEntries(issue, comments, summaries, prefix),
    agents: [...summaries.values()],
  };
}

const plugin = definePlugin({
  async setup(ctx) {
    ctx.data.register(DATA_KEYS.records, (params) => loadRecords(ctx, params));
    ctx.data.register(DATA_KEYS.exchange, (params) => loadExchange(ctx, params));
    ctx.logger.info("arbitration ready");
  },

  async onHealth() {
    return { status: "ok", message: "Arbitration ready" };
  },
});

export default plugin;
runWorker(plugin, import.meta.url);
