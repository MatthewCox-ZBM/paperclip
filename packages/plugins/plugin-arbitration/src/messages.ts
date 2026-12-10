import { PLUGIN_SESSION_MESSAGE_MAX_CHARS } from "@paperclipai/plugin-sdk";
import { snapshotText, type DecisionAnalysis } from "./analysis.js";
import { ANSWERING_RULES } from "./questions.js";
import { iso, snapshotMatches, type ExchangeEntry, type RecordRow } from "./records.js";

/**
 * What tells an analysis apart from the decision's own exchange: the comment
 * ids the plugin recorded for its analyses, and the analyst agent, which posts
 * nothing but analyses. Null when the analyst isn't created yet.
 */
export interface AnalysisAuthorship {
  commentIds: ReadonlySet<string>;
  analystAgentId: string | null;
}

export function analysisAuthorship(
  analyses: readonly Pick<DecisionAnalysis, "commentId">[],
  analystAgentId: string | null,
): AnalysisAuthorship {
  return {
    commentIds: new Set(analyses.flatMap((analysis) => (analysis.commentId ? [analysis.commentId] : []))),
    analystAgentId,
  };
}

/** A comment is an analysis when a recorded analysis holds its id or the analyst agent wrote it. The description never is. */
export function isAnalysis(entry: Pick<ExchangeEntry, "id" | "source" | "authorAgentId">, authorship: AnalysisAuthorship): boolean {
  if (entry.source !== "comment") return false;
  if (authorship.commentIds.has(entry.id)) return true;
  return authorship.analystAgentId !== null && entry.authorAgentId === authorship.analystAgentId;
}

function minute(value: string | null): string {
  return value ? `${value.slice(0, 16).replace("T", " ")} UTC` : "time unknown";
}

function authorName(entry: ExchangeEntry): string {
  if (entry.authorType === "agent") return entry.authorAgentName ?? `agent ${entry.authorAgentId?.slice(0, 8) ?? ""}`.trim();
  return entry.authorType === "user" ? "a board user" : "the system";
}

function verdictText(entry: ExchangeEntry): string {
  if (entry.verdict === "decided") return `decided, Option ${entry.option ?? "?"}`;
  if (entry.verdict === "reserved") return `reserved${entry.category ? ` (${entry.category})` : ""}`;
  return entry.verdict ?? "no verdict label";
}

/** The step an entry's labels give it, as the analyst reads it in the message. */
export function entryLabel(entry: ExchangeEntry): string {
  if (entry.source === "description") return "Proposal 1 (the issue's description)";
  const proposal = entry.proposal ?? "?";
  switch (entry.step) {
    case "proposal":
      return `Proposal ${proposal}`;
    case "verdict":
      return `Verdict on proposal ${proposal}: ${verdictText(entry)}`;
    case "progress":
      return `Arbiter progress on proposal ${proposal}`;
    case "developer":
      return `Put to the developer (proposal ${proposal})`;
    case "answered":
      return `Developer's answer (proposal ${proposal})`;
    case "overruled":
      return `Developer overruled the verdict (proposal ${proposal})`;
    case null:
      return "Comment (no step label)";
    default:
      return `Comment (step ${entry.step})`;
  }
}

function attribute(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/** One entry of the exchange, whole. A body can't close its entry early: its `</entry>` is written `<\/entry>`. */
export function renderEntry(entry: ExchangeEntry): string {
  const id = entry.source === "description" ? "description" : entry.id;
  const body = entry.body.replace(/<\/entry>/gi, (match) => `<\\/${match.slice(2)}`);
  return [
    `<entry id="${attribute(id)}" label="${attribute(entryLabel(entry))}" author="${attribute(authorName(entry))}" at="${minute(entry.at)}">`,
    body,
    "</entry>",
  ].join("\n");
}

function checkSize(message: string, what: string, remedy: string | null): string {
  if (message.length > PLUGIN_SESSION_MESSAGE_MAX_CHARS) {
    const refusal = `${what} is ${message.length} characters, over the ${PLUGIN_SESSION_MESSAGE_MAX_CHARS} Paperclip passes to an agent`;
    throw new Error(remedy ? `${refusal}: ${remedy}` : refusal);
  }
  return message;
}

function analysesLeftOut(count: number): string {
  if (count === 0) return "It has no earlier analysis.";
  return count === 1 ? "Its 1 earlier analysis is left out." : `Its ${count} earlier analyses are left out.`;
}

/**
 * The message that starts an analysis: the decision, then its exchange whole,
 * oldest first, with every analysis and deleted comment left out. Throws when
 * the message is over what Paperclip passes to an agent.
 */
export function buildAnalysisMessage(record: RecordRow, entries: readonly ExchangeEntry[], authorship: AnalysisAuthorship): string {
  const present = entries.filter((entry) => !entry.deleted);
  const exchange = present.filter((entry) => !isAnalysis(entry, authorship));
  const lines = [
    "Analyze this Arbitration decision and reply with the synopsis your instructions describe.",
    "",
    "## Decision",
    `- Issue: ${record.identifier ?? "(no identifier)"} (id ${record.issueId})`,
    `- Title: ${record.title}`,
    `- State: ${record.state ?? "no state label"}`,
    `- Latest proposal: ${record.proposal ?? "unknown"}`,
    `- Chosen option: ${record.option ?? "none"}`,
    `- Subject items: ${record.subject.join(", ") || "none"}`,
    "",
    "## Exchange",
    `The decision's description (proposal 1) and every comment on it, oldest first, each whole. ${analysesLeftOut(present.length - exchange.length)} This is the decision's whole exchange: don't fetch the issue or its comments. You may read the issues and documents it cites through Paperclip's API.`,
    "",
    exchange.map(renderEntry).join("\n\n"),
  ];
  return checkSize(lines.join("\n"), "This decision's analysis message", null);
}

/** The comments added after the analysis's own comment, oldest first, with every analysis and deleted comment left out. */
export function entriesSince(
  analysis: Pick<DecisionAnalysis, "commentId" | "finishedAt">,
  entries: readonly ExchangeEntry[],
  authorship: AnalysisAuthorship,
): ExchangeEntry[] {
  const own = analysis.commentId ? entries.find((entry) => entry.source === "comment" && entry.id === analysis.commentId) : undefined;
  const since = own?.at ?? iso(analysis.finishedAt);
  if (!since) return [];
  return entries
    .filter((entry) => entry.source === "comment" && !entry.deleted && !isAnalysis(entry, authorship) && (entry.at ?? "") > since)
    .sort((a, b) => (a.at ?? "").localeCompare(b.at ?? "") || a.id.localeCompare(b.id));
}

/**
 * The message that carries a board user's question to the analyst in its
 * analysis's conversation: the decision now, the comments added since the
 * analysis, whole, the answering rules and the question. Throws when the
 * message is over what Paperclip passes to an agent.
 */
export function buildQuestionMessage(input: {
  record: RecordRow;
  analysis: DecisionAnalysis;
  added: readonly ExchangeEntry[];
  question: string;
}): string {
  const { record, analysis, added, question } = input;
  const changed = !snapshotMatches(analysis, record) || added.length > 0;
  const lines = [
    "A board user asks about this Arbitration decision and your analysis of it. Answer under the rules below.",
    "",
    "## Decision now",
    `- Issue: ${record.identifier ?? "(no identifier)"} (id ${record.issueId})`,
    `- State: ${record.state ?? "no state label"}`,
    `- Latest proposal: ${record.proposal ?? "unknown"}`,
    `- Chosen option: ${record.option ?? "none"}`,
    `- Your analysis: comment ${analysis.commentId ?? "unknown"}, of ${snapshotText(analysis)}, posted ${minute(analysis.finishedAt)}`,
    "",
    "## Since your analysis",
    changed
      ? added.length > 0
        ? `- ${added.length === 1 ? "1 comment was" : `${added.length} comments were`} added since, under "Comments added since your analysis": read ${added.length === 1 ? "it" : "them"} first.`
        : "- No comment was added, but the decision's state, proposal or option changed."
      : "- Nothing changed: no comment was added and the state, proposal and option are the same.",
    "",
    "## Comments added since your analysis",
    added.length > 0 ? added.map(renderEntry).join("\n\n") : "None.",
    "",
    "## Answering rules",
    ...ANSWERING_RULES.map((rule) => `- ${rule}`),
    "",
    "## Question",
    question,
  ];
  return checkSize(lines.join("\n"), "This question's message", "too many comments were added since the analysis. Analyze again.");
}
