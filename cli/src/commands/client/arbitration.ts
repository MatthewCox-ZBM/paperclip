import type { Command } from "commander";
import type { Company, HeartbeatRun, Issue } from "@paperclipai/shared";
import {
  addCommonClientOptions,
  apiPath,
  handleCommandError,
  printOutput,
  resolveCommandContext,
  type BaseClientOptions,
  type ResolvedClientContext,
} from "./common.js";
import { openPluginBridgeStream } from "./plugin.js";

/**
 * The Arbitration plugin's key, and the keys and values of its contract these
 * commands send. `arbitration.test.ts` compares each one with the plugin's own
 * constants (`packages/plugins/plugin-arbitration/src`), so a rename there
 * fails the CLI's tests.
 */
export const ARBITRATION_PLUGIN_ID = "paperclip.arbitration";
export const ARBITRATION_DATA_KEYS = { latest: "latest", exchange: "exchange" } as const;
export const ARBITRATION_ACTION_KEYS = { review: "review", analyze: "analyze" } as const;
export const ARBITRATION_ANALYSES_CHANNEL = "analyses";
export const ARBITRATION_KIND_FILTERS = ["all", "decision", "audit", "agreement"] as const;
export const ARBITRATION_REVIEW_FILTERS = ["all", "pending", "approved", "flagged"] as const;
/** A decision's states, then an audit's. */
export const ARBITRATION_STATES = [
  "proposed",
  "decided",
  "rejected",
  "reserved",
  "exhausted",
  "developer",
  "answered",
  "overruled",
  "pending",
  "ruled",
] as const;
/** Review verdicts: `--approve` and `--flag`. */
export const ARBITRATION_VERDICTS = { approve: "approved", flag: "flagged" } as const;
/** The analysis statuses that end an analysis: every status but running. */
export const ARBITRATION_ANALYSIS_END_STATUSES = ["done", "failed", "interrupted"] as const;
export const ARBITRATION_RESPONSE_MAX_LENGTH = 4000;
export const ARBITRATION_COMMENT_PREFIX_LENGTH = 8;
/** How long `analyze --wait` waits: the plugin's limit for a running analysis (32 minutes). */
export const ANALYSIS_WAIT_LIMIT_MS = 32 * 60 * 1000;

const EXIT_NOT_FOUND_OR_FAILED = 1;
const EXIT_USAGE = 2;
const EXIT_STOPPED_WAITING = 3;

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type AnalysisEndStatus = (typeof ARBITRATION_ANALYSIS_END_STATUSES)[number];
const ANALYSIS_END_STATUSES: readonly string[] = ARBITRATION_ANALYSIS_END_STATUSES;


interface ReviewSummary {
  verdict: string;
  note: string | null;
  createdAt: string | null;
}

interface ArbitrationRecord {
  kind: string;
  issueId: string;
  identifier: string | null;
  title: string;
  projectId: string | null;
  state: string | null;
  proposal: number | null;
  option: string | null;
  commentPrefix: string | null;
  at: string | null;
  review: { state: string; latest: ReviewSummary | null };
}

interface ArbitrationAnalysis {
  id: string;
  status: string;
  agentId: string;
  runId: string | null;
  commentId: string | null;
  error: string | null;
  createdAt: string | null;
  finishedAt: string | null;
}

interface ArbitrationExchange {
  record: ArbitrationRecord;
  projectName: string | null;
  entries: Array<{ id: string; body: string }>;
  analysis: { analyses: ArbitrationAnalysis[]; running: ArbitrationAnalysis | null } | null;
}

interface LatestView {
  matches: number;
  record: ArbitrationRecord | null;
  exchange: ArbitrationExchange | null;
}

interface ReviewResult {
  review: ReviewSummary & { recordState: string | null; recordProposal: number | null; recordOption: string | null };
  status: { state: string; latest: ReviewSummary | null };
}

interface AnalyzeResult {
  analysisId: string;
  runId: string;
}

interface LatestOptions extends BaseClientOptions {
  state?: string;
  kind?: string;
  review?: string;
  project?: string;
}

interface ResolveOptions extends BaseClientOptions {
  approve?: boolean;
  flag?: boolean;
  response?: string;
  comment?: string;
}

interface AnalyzeOptions extends BaseClientOptions {
  wait?: boolean;
  confirmOpen?: boolean;
}

/** A command refused before it sent anything, exit code 2. */
class UsageError extends Error {}

export function registerArbitrationCommands(program: Command): void {
  const arbitration = program
    .command("arbitration")
    .description("Arbitration records: the newest one, your review of a decision, and its analysis (the Arbitration plugin)");

  addCommonClientOptions(
    arbitration
      .command("latest")
      .description("Print the newest Arbitration record, in the Arbitration page's order, that matches the filters")
      .option("--state <state>", `Record state: ${ARBITRATION_STATES.join(", ")}`)
      .option("--kind <kind>", `Record kind: ${ARBITRATION_KIND_FILTERS.join(", ")}`)
      .option("--review <review>", `Your review: ${ARBITRATION_REVIEW_FILTERS.join(", ")}`)
      .option("--project <project>", "Project id, or none for records with no project")
      .action(async (opts: LatestOptions) => {
        const code = await runCommand(() => latest(opts));
        if (code !== 0) process.exit(code);
      }),
    { includeCompany: true },
  );

  addCommonClientOptions(
    arbitration
      .command("resolve")
      .description("Record your review of a decision, as the record page's Your review panel does")
      .argument("<decision>", "The decision's issue identifier (for example HLA-1535) or issue id")
      .option("--approve", "Approve the decision")
      .option("--flag", "Flag the decision as incorrect")
      .option("--response <text>", `Your review's note, at most ${ARBITRATION_RESPONSE_MAX_LENGTH} characters`)
      .option("--comment <prefix>", `An agreement's comment: the first ${ARBITRATION_COMMENT_PREFIX_LENGTH} characters of its id`)
      .action(async (decision: string, opts: ResolveOptions) => {
        const code = await runCommand(() => resolve(decision, opts));
        if (code !== 0) process.exit(code);
      }),
    { includeCompany: true },
  );

  addCommonClientOptions(
    arbitration
      .command("analyze")
      .description("Start an analysis of a decision, as the record page's Analyze button does")
      .argument("<decision>", "The decision's issue identifier (for example HLA-1535) or issue id")
      .option("--wait", "Wait for the analysis and print it (exit code 0 done, 1 failed, 3 stopped waiting after 32 minutes)")
      .option("--confirm-open", "Analyze a decision that is still open, as Analyze anyway does")
      .action(async (decision: string, opts: AnalyzeOptions) => {
        const code = await runCommand(() => analyze(decision, opts));
        if (code !== 0) process.exit(code);
      }),
    { includeCompany: true },
  );
}

/** Runs a command and returns its exit code; a refused or failed request exits from `handleCommandError`. */
async function runCommand(command: () => Promise<number>): Promise<number> {
  try {
    return await command();
  } catch (error) {
    if (error instanceof UsageError) {
      console.error(error.message);
      return EXIT_USAGE;
    }
    handleCommandError(error);
  }
}

function companyContext(opts: BaseClientOptions): { ctx: ResolvedClientContext; companyId: string } {
  const ctx = resolveCommandContext(opts, { requireCompany: true });
  if (!ctx.companyId) throw new Error("Company ID is required.");
  return { ctx, companyId: ctx.companyId };
}

function acceptedValue<T extends string>(option: string, value: string | undefined, accepted: readonly T[]): T | undefined {
  if (value === undefined) return undefined;
  const known = accepted.find((entry) => entry === value);
  if (!known) throw new UsageError(`${option} must be one of: ${accepted.join(", ")}`);
  return known;
}

async function pluginData<T>(ctx: ResolvedClientContext, companyId: string, key: string, params: Record<string, unknown>): Promise<T> {
  const body = await ctx.api.post<{ data: T }>(apiPath`/api/plugins/${ARBITRATION_PLUGIN_ID}/data/${key}`, { companyId, params });
  if (!body) throw new Error(`The Arbitration plugin sent no ${key} data.`);
  return body.data;
}

async function pluginAction<T>(ctx: ResolvedClientContext, companyId: string, key: string, params: Record<string, unknown>): Promise<T> {
  const body = await ctx.api.post<{ data: T }>(apiPath`/api/plugins/${ARBITRATION_PLUGIN_ID}/actions/${key}`, { companyId, params });
  if (!body) throw new Error(`The Arbitration plugin sent no result for ${key}.`);
  return body.data;
}

/** A decision named by its issue id, or by its identifier read through the issue API. */
async function decisionIssueId(ctx: ResolvedClientContext, companyId: string, decision: string): Promise<string> {
  const reference = decision.trim();
  if (UUID_PATTERN.test(reference)) return reference;
  const issue = await ctx.api.get<Pick<Issue, "id" | "companyId">>(apiPath`/api/issues/${reference}`);
  if (!issue) throw new Error(`No issue is named ${reference}.`);
  if (issue.companyId !== companyId) throw new Error(`${reference} belongs to another company.`);
  return issue.id;
}

async function companyPrefix(ctx: ResolvedClientContext, companyId: string): Promise<string> {
  const company = await ctx.api.get<Pick<Company, "issuePrefix">>(apiPath`/api/companies/${companyId}`);
  if (!company) throw new Error(`Company ${companyId} wasn't found.`);
  return company.issuePrefix;
}

function utc(value: string | null): string {
  if (!value) return "unknown time";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return `${date.toISOString().slice(0, 16).replace("T", " ")} UTC`;
}

function stateText(state: string | null, proposal: number | null, option: string | null): string {
  const parts = [state ?? "no state"];
  if (proposal !== null) parts.push(`proposal ${proposal}`);
  if (option) parts.push(`Option ${option}`);
  return parts.join(", ");
}

/** The review badge's text on the Arbitration page. */
function reviewText(status: { state: string; latest: ReviewSummary | null }): string {
  const label = { approved: "Approved", flagged: "Flagged", changed: "Changed since review" }[status.state] ?? "Not reviewed";
  return status.latest && status.state !== "unreviewed" ? `${label} (reviewed ${utc(status.latest.createdAt)})` : label;
}

function analysisText(analysis: ArbitrationExchange["analysis"]): string {
  if (!analysis) return "none";
  if (analysis.running) return `running since ${utc(analysis.running.createdAt)}`;
  const newest = analysis.analyses[0];
  if (!newest) return "none";
  if (newest.status === "done") return `done at ${utc(newest.finishedAt)}`;
  return `failed at ${utc(newest.finishedAt)}: ${newest.error ?? "no reason recorded"}`;
}

function recordName(record: ArbitrationRecord): string {
  return record.identifier ?? record.issueId;
}

async function latest(opts: LatestOptions): Promise<number> {
  const state = acceptedValue("--state", opts.state, ARBITRATION_STATES);
  const kind = acceptedValue("--kind", opts.kind, ARBITRATION_KIND_FILTERS);
  const review = acceptedValue("--review", opts.review, ARBITRATION_REVIEW_FILTERS);
  const project = opts.project?.trim() || undefined;
  const { ctx, companyId } = companyContext(opts);
  const filters = { state, kind, review, project };
  const params = Object.fromEntries(Object.entries(filters).filter(([, value]) => value !== undefined));
  const view = await pluginData<LatestView>(ctx, companyId, ARBITRATION_DATA_KEYS.latest, params);
  if (ctx.json) printOutput(view, { json: true });
  if (!view.record || !view.exchange) {
    const given = Object.entries(params).map(([key, value]) => `${key} ${String(value)}`);
    console.error(`No Arbitration record matches${given.length > 0 ? ` (${given.join(", ")})` : ""}.`);
    return EXIT_NOT_FOUND_OR_FAILED;
  }
  if (ctx.json) return 0;
  const { record, exchange } = view;
  const prefix = await companyPrefix(ctx, companyId);
  const page = `${ctx.api.apiBase}/${prefix}/arbitration/${record.issueId}${record.commentPrefix ? `/${record.commentPrefix}` : ""}`;
  console.log(
    [
      `${recordName(record)}  ${record.kind}  ${stateText(record.state, record.proposal, record.option)}`,
      record.title,
      `Project:   ${exchange.projectName ?? (record.projectId ? record.projectId : "none")}`,
      `Review:    ${reviewText(record.review)}`,
      `Time:      ${utc(record.at)}`,
      `Analysis:  ${analysisText(exchange.analysis)}`,
      `Page:      ${page}`,
      `Matches:   ${view.matches}`,
    ].join("\n"),
  );
  return 0;
}

async function resolve(decision: string, opts: ResolveOptions): Promise<number> {
  if (Boolean(opts.approve) === Boolean(opts.flag)) throw new UsageError("Pass exactly one of --approve or --flag.");
  const note = opts.response?.trim() || null;
  if (note && note.length > ARBITRATION_RESPONSE_MAX_LENGTH) {
    throw new UsageError(`--response must be at most ${ARBITRATION_RESPONSE_MAX_LENGTH} characters.`);
  }
  const comment = opts.comment?.trim() || undefined;
  if (comment !== undefined && comment.length !== ARBITRATION_COMMENT_PREFIX_LENGTH) {
    throw new UsageError(`--comment must be the first ${ARBITRATION_COMMENT_PREFIX_LENGTH} characters of the agreement's comment id.`);
  }
  const { ctx, companyId } = companyContext(opts);
  const issueId = await decisionIssueId(ctx, companyId, decision);
  const result = await pluginAction<ReviewResult>(ctx, companyId, ARBITRATION_ACTION_KEYS.review, {
    issueId,
    verdict: opts.approve ? ARBITRATION_VERDICTS.approve : ARBITRATION_VERDICTS.flag,
    note,
    ...(comment ? { comment } : {}),
  });
  if (ctx.json) {
    printOutput(result, { json: true });
    return 0;
  }
  const { review } = result;
  const lines = [
    `Recorded your review of ${decision.trim()} (${stateText(review.recordState, review.recordProposal, review.recordOption)}): ${review.verdict === ARBITRATION_VERDICTS.approve ? "Approved" : "Flagged as incorrect"}.`,
  ];
  if (review.note) lines.push(`Response: ${review.note}`);
  lines.push(`Review status: ${reviewText(result.status)}`);
  console.log(lines.join("\n"));
  return 0;
}

async function analysisRunUrl(ctx: ResolvedClientContext, companyId: string, runId: string): Promise<string> {
  const [run, prefix] = await Promise.all([
    ctx.api.get<Pick<HeartbeatRun, "agentId">>(apiPath`/api/heartbeat-runs/${runId}`),
    companyPrefix(ctx, companyId),
  ]);
  if (!run) throw new Error(`Run ${runId} wasn't found.`);
  return `${ctx.api.apiBase}/${prefix}/agents/${run.agentId}/runs/${runId}`;
}

async function analyze(decision: string, opts: AnalyzeOptions): Promise<number> {
  const { ctx, companyId } = companyContext(opts);
  const issueId = await decisionIssueId(ctx, companyId, decision);
  const params = { issueId, confirmOpen: Boolean(opts.confirmOpen) };
  const name = decision.trim();
  if (!opts.wait) {
    const result = await pluginAction<AnalyzeResult>(ctx, companyId, ARBITRATION_ACTION_KEYS.analyze, params);
    if (ctx.json) {
      printOutput(result, { json: true });
      return 0;
    }
    console.log(`The analysis of ${name} started.\nThe analyst's run: ${await analysisRunUrl(ctx, companyId, result.runId)}`);
    return 0;
  }

  const controller = new AbortController();
  const limit = setTimeout(() => controller.abort(), ANALYSIS_WAIT_LIMIT_MS);
  try {
    // Listen before starting, so the analysis's end can't be streamed before the listener exists.
    const body = await openPluginBridgeStream(
      {
        apiBase: ctx.api.apiBase,
        apiKey: ctx.api.apiKey,
        pluginId: ARBITRATION_PLUGIN_ID,
        channel: `${ARBITRATION_ANALYSES_CHANNEL}.${companyId}`,
        companyId,
      },
      controller.signal,
    );
    const listener = listenForAnalysisEnds(body, issueId);
    await listener.ready;
    if (listener.closed()) throw new Error("The Arbitration analysis stream closed before the analysis started.");
    const result = await pluginAction<AnalyzeResult>(ctx, companyId, ARBITRATION_ACTION_KEYS.analyze, params);
    if (!ctx.json) {
      const runUrl = await analysisRunUrl(ctx, companyId, result.runId);
      process.stderr.write(`The analysis of ${name} started. Waiting for it, at most ${ANALYSIS_WAIT_LIMIT_MS / 60_000} minutes.\nThe analyst's run: ${runUrl}\n`);
    }
    const end = await listener.ended(result.analysisId);
    if (end === null) {
      const why = controller.signal.aborted
        ? `Stopped waiting after ${ANALYSIS_WAIT_LIMIT_MS / 60_000} minutes`
        : "The analysis stream closed before the analysis ended";
      if (ctx.json) printOutput({ ...result, status: "waiting" }, { json: true });
      console.error(`${why}. The analysis may still finish; \`paperclipai arbitration latest\` shows it.`);
      return EXIT_STOPPED_WAITING;
    }
    return await printAnalysisEnd(ctx, companyId, issueId, result, end);
  } finally {
    clearTimeout(limit);
    controller.abort();
  }
}

async function printAnalysisEnd(
  ctx: ResolvedClientContext,
  companyId: string,
  issueId: string,
  result: AnalyzeResult,
  end: AnalysisEndStatus,
): Promise<number> {
  const exchange = await pluginData<ArbitrationExchange>(ctx, companyId, ARBITRATION_DATA_KEYS.exchange, { issueId });
  const analysis = exchange.analysis?.analyses.find((entry) => entry.id === result.analysisId) ?? null;
  const commentId = analysis?.commentId ?? null;
  const text = end === "done" && commentId ? exchange.entries.find((entry) => entry.id === commentId)?.body ?? null : null;
  const error = end === "done" ? null : analysis?.error ?? "no reason recorded";
  if (ctx.json) {
    printOutput({ ...result, status: end, commentId, text, error }, { json: true });
  } else if (end === "done") {
    console.log(text ?? `The analysis is done: comment ${commentId ?? "unknown"} on the decision.`);
  } else {
    console.error(`The analysis ${end === "interrupted" ? "was interrupted" : "failed"}: ${error}`);
  }
  return end === "done" ? 0 : EXIT_NOT_FOUND_OR_FAILED;
}

interface AnalysisListener {
  /** Resolves when the server has subscribed the stream (its first comment line) or the stream ended. */
  ready: Promise<void>;
  closed(): boolean;
  /** How the analysis ended, or null when the stream ended first (closed, or the wait limit passed). */
  ended(analysisId: string): Promise<AnalysisEndStatus | null>;
}

/**
 * Reads the plugin's analysis stream (server-sent events) and keeps the end of
 * each analysis of one decision. A question's events and a conversation's end
 * share the stream and are left out.
 */
function listenForAnalysisEnds(body: ReadableStream<Uint8Array> | null, issueId: string): AnalysisListener {
  const ends = new Map<string, AnalysisEndStatus>();
  let over = false;
  let wake: () => void = () => {};
  let markReady: () => void = () => {};
  const ready = new Promise<void>((resolveReady) => {
    markReady = resolveReady;
  });

  const keep = (eventType: string, data: string) => {
    if (eventType !== "message" || data === "") return;
    let event: unknown;
    try {
      event = JSON.parse(data);
    } catch {
      return;
    }
    if (typeof event !== "object" || event === null) return;
    const fields = event as Record<string, unknown>;
    if (fields.issueId !== issueId || typeof fields.analysisId !== "string") return;
    if (fields.questionId !== undefined || fields.conversationEnded !== undefined) return;
    if (typeof fields.status !== "string" || !ANALYSIS_END_STATUSES.includes(fields.status)) return;
    ends.set(fields.analysisId, fields.status as AnalysisEndStatus);
    wake();
  };

  void (async () => {
    if (!body) return;
    const reader = body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let eventType = "message";
    let data: string[] = [];
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let newline = buffer.indexOf("\n");
        while (newline >= 0) {
          const line = buffer.slice(0, newline).replace(/\r$/, "");
          buffer = buffer.slice(newline + 1);
          newline = buffer.indexOf("\n");
          if (line === "") {
            keep(eventType, data.join("\n"));
            eventType = "message";
            data = [];
          } else if (line.startsWith(":")) {
            markReady();
          } else if (line.startsWith("event:")) {
            eventType = line.slice("event:".length).trim();
          } else if (line.startsWith("data:")) {
            data.push(line.slice("data:".length).replace(/^ /, ""));
          }
        }
      }
    } catch {
      // An aborted or broken stream ends the wait; `ended` reports it.
    }
  })().finally(() => {
    over = true;
    markReady();
    wake();
  });

  return {
    ready,
    closed: () => over,
    async ended(analysisId: string) {
      while (true) {
        const end = ends.get(analysisId);
        if (end) return end;
        if (over) return null;
        await new Promise<void>((resolveWake) => {
          wake = resolveWake;
        });
      }
    },
  };
}
