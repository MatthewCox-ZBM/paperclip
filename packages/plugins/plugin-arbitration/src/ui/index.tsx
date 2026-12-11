import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import {
  MarkdownBlock,
  StatusBadge,
  useHostContext,
  useHostLocation,
  useHostNavigation,
  usePluginAction,
  usePluginData,
  usePluginStream,
  type HostNavigationLinkProps,
  type PluginPageProps,
  type PluginSidebarProps,
} from "@paperclipai/plugin-sdk/ui";
import { CONVERSATION_ENDED, type AnalysisBadge, type AnalysisView } from "../analysis.js";
import { ACTION_KEYS, DATA_KEYS, PAGE_ROUTE, analysisStreamChannel } from "../constants.js";
import type { AnalysisQuestion, ConversationView } from "../questions.js";
import type { ExchangeEntry, KindFilter } from "../records.js";
import type { DecisionReview, ReviewFilter, ReviewVerdict } from "../reviews.js";
import type { AnalysisStreamEvent, ExchangeView, RecordsView, ReviewedRecord } from "../views.js";
import {
  ANALYSIS_REFRESH_MS,
  KIND_LABELS,
  TERMINAL_COMMAND_NOTE,
  analysisBadgeLabel,
  analysisFailureText,
  analysisOfComment,
  detailPath,
  exchangeNewestFirst,
  failureText,
  formatTime,
  issueStatusBadge,
  listPath,
  originLabel,
  outcome,
  pageCount,
  pageRange,
  pollWhileRunning,
  questionBlocker,
  questionFailureText,
  readRoute,
  reviewBadge,
  snapshotLabel,
  stepLabel,
  streamEventConcernsRecord,
  type Route,
} from "./presentation.js";

const GRID_COLUMNS = "minmax(0, 2.4fr) minmax(0, 0.8fr) minmax(0, 1.5fr) minmax(0, 1fr) minmax(0, 0.8fr) minmax(0, 0.7fr) minmax(0, 0.9fr)";
const HEADER_CLASS = "hidden border-b bg-muted/35 px-3 py-2 text-xs font-medium uppercase tracking-wide text-muted-foreground md:grid md:[grid-template-columns:var(--plugin-grid-cols)]";
const ROW_CLASS = "grid gap-2 px-3 py-3 md:items-center md:[grid-template-columns:var(--plugin-grid-cols)] text-foreground/80 hover:bg-accent/50 hover:text-foreground";

function Message({ children }: { children: ReactNode }) {
  return <div className="text-sm text-muted-foreground">{children}</div>;
}

function ErrorMessage({ message }: { message: string }) {
  return <div className="rounded-md border px-3 py-2 text-sm text-destructive">{message}</div>;
}

function Pager({ view, route }: { view: RecordsView; route: Route }) {
  const navigation = useHostNavigation();
  const pages = pageCount(view);
  if (pages === 1) return null;
  const step = (page: number, label: string) =>
    page >= 1 && page <= pages ? (
      <a className="rounded-md border px-2 py-1 text-sm hover:bg-accent/50" {...navigation.linkProps(listPath({ ...route, page }))}>{label}</a>
    ) : (
      <span className="rounded-md border px-2 py-1 text-sm text-muted-foreground opacity-50" aria-disabled="true">{label}</span>
    );
  return (
    <nav aria-label="Pages" className="flex items-center gap-2">
      {step(view.page - 1, "Previous")}
      <span className="text-sm text-muted-foreground">Page {view.page} of {pages}</span>
      {step(view.page + 1, "Next")}
    </nav>
  );
}

function RecordsList({ route }: { route: Route }) {
  const navigation = useHostNavigation();
  const { data, loading, error, refresh } = usePluginData<RecordsView>(DATA_KEYS.records, {
    project: route.project,
    kind: route.kind,
    review: route.review,
    page: route.page,
  });
  const rows = data?.rows ?? [];
  const agentNames = new Map((data?.agents ?? []).map((agent) => [agent.id, agent.name]));
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-2">
        <select
          aria-label="Project"
          className="rounded-md border bg-background px-2 py-1 text-sm"
          value={route.project}
          onChange={(event) => navigation.navigate(listPath({ ...route, project: event.target.value, page: 1 }))}
        >
          <option value="all">All projects ({data?.total ?? "…"})</option>
          {(data?.projects ?? []).map((project) => (
            <option key={project.id} value={project.id}>{project.name} ({project.count})</option>
          ))}
          <option value="none">No project ({data?.noProjectCount ?? "…"})</option>
        </select>
        <select
          aria-label="Kind"
          className="rounded-md border bg-background px-2 py-1 text-sm"
          value={route.kind}
          onChange={(event) => navigation.navigate(listPath({ ...route, kind: event.target.value as KindFilter, page: 1 }))}
        >
          <option value="all">All kinds</option>
          <option value="decision">Decisions</option>
          <option value="audit">Release audits</option>
          <option value="agreement">Agreements</option>
        </select>
        <select
          aria-label="Review"
          className="rounded-md border bg-background px-2 py-1 text-sm"
          value={route.review}
          onChange={(event) => navigation.navigate(listPath({ ...route, review: event.target.value as ReviewFilter, page: 1 }))}
        >
          <option value="all">All reviews</option>
          <option value="pending">Not reviewed or changed</option>
          <option value="approved">Approved</option>
          <option value="flagged">Flagged</option>
        </select>
        <button type="button" className="rounded-md border px-2 py-1 text-sm hover:bg-accent/50" onClick={() => refresh()}>
          Refresh
        </button>
        <span className="text-sm text-muted-foreground">{data ? pageRange(data) : ""}</span>
      </div>
      {error ? <ErrorMessage message={error.message} /> : null}
      {loading && !data ? <Message>Loading…</Message> : null}
      {data && rows.length === 0 ? <Message>No records match these filters.</Message> : null}
      {rows.length > 0 ? (
        <div className="overflow-hidden rounded-md border">
          <div className={HEADER_CLASS} style={{ "--plugin-grid-cols": GRID_COLUMNS } as CSSProperties}>
            <div>Record</div>
            <div>Kind</div>
            <div>Outcome</div>
            <div>Review</div>
            <div>Subject</div>
            <div>Issue status</div>
            <div>Last activity</div>
          </div>
          <div className="divide-y">
            {rows.map((row) => {
              const result = outcome(row);
              const review = reviewBadge(row.review);
              const issueStatus = issueStatusBadge(row.issueStatus);
              const assignee = row.assigneeAgentId ? agentNames.get(row.assigneeAgentId) : null;
              return (
                <a
                  key={row.id}
                  {...navigation.linkProps(detailPath(row, route))}
                  className={ROW_CLASS}
                  style={{ "--plugin-grid-cols": GRID_COLUMNS } as CSSProperties}
                >
                  <div className="min-w-0 text-sm">
                    <div className="truncate font-medium text-foreground">{row.identifier ?? row.issueId.slice(0, 8)} {row.title}</div>
                    {assignee ? <div className="truncate text-xs text-muted-foreground">With {assignee}</div> : null}
                  </div>
                  <div className="min-w-0 text-sm">{KIND_LABELS[row.kind]}</div>
                  <div className="min-w-0 text-sm"><StatusBadge label={result.label} status={result.status} /></div>
                  <div className="min-w-0 text-sm"><StatusBadge label={review.label} status={review.status} /></div>
                  <div className="min-w-0 truncate text-sm">{row.subject.join(", ") || "—"}</div>
                  <div className="min-w-0 text-sm"><StatusBadge label={issueStatus.label} status={issueStatus.status} /></div>
                  <div className="min-w-0 text-sm text-muted-foreground">{formatTime(row.at)}</div>
                </a>
              );
            })}
          </div>
        </div>
      ) : null}
      {data ? <Pager view={data} route={route} /> : null}
    </div>
  );
}

type LinkPropsFor = (path: string) => HostNavigationLinkProps;

function runPath(agentId: string, runId: string): string {
  return `/agents/${agentId}/runs/${runId}`;
}

function Entry({
  entry,
  analysisBadge,
  linkProps,
  children,
}: {
  entry: ExchangeEntry;
  analysisBadge: AnalysisBadge | null;
  linkProps: LinkPropsFor;
  children?: ReactNode;
}) {
  const step = stepLabel(entry);
  const analysis = analysisBadge ? analysisBadgeLabel(analysisBadge) : null;
  const author = entry.authorType === "agent"
    ? entry.authorAgentName ?? `Agent ${entry.authorAgentId?.slice(0, 8) ?? ""}`
    : entry.authorType === "user" ? "Board user" : "System";
  return (
    <section
      id={`entry-${entry.id}`}
      className={entry.focus ? "rounded-md border border-primary bg-accent/50 px-3 py-3" : "rounded-md border px-3 py-3"}
    >
      <div className="mb-2 flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
        {step ? <StatusBadge label={step} status={entry.step === "verdict" && entry.verdict === "decided" ? "ok" : "info"} /> : null}
        {analysis ? <StatusBadge label={analysis.label} status={analysis.status} /> : null}
        <span className="font-medium text-foreground">{author}</span>
        <span>{formatTime(entry.at)}</span>
        {entry.source === "description" ? <span>Issue description</span> : null}
        {entry.runId && entry.authorAgentId ? (
          <a className="underline" {...linkProps(runPath(entry.authorAgentId, entry.runId))}>Run {entry.runId.slice(0, 8)}</a>
        ) : null}
      </div>
      {entry.deleted ? <Message>This comment was deleted.</Message> : <MarkdownBlock content={entry.body} />}
      {children}
    </section>
  );
}

function ReviewHistory({ reviews }: { reviews: DecisionReview[] }) {
  if (reviews.length === 0) return <Message>No reviews yet.</Message>;
  return (
    <ul className="space-y-2">
      {reviews.map((review) => (
        <li key={review.id} className="rounded-md border px-3 py-2 text-sm">
          <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
            <StatusBadge label={review.verdict === "approved" ? "Approved" : "Flagged"} status={review.verdict === "approved" ? "ok" : "error"} />
            <span className="font-medium text-foreground">{review.reviewerUserId}</span>
            <span>{formatTime(review.createdAt)}</span>
            <span>Reviewed at: {snapshotLabel(review)}</span>
          </div>
          {review.note ? <div className="mt-1 whitespace-pre-wrap">{review.note}</div> : null}
        </li>
      ))}
    </ul>
  );
}

function ReviewPanel({ record, reviews, onSaved }: { record: ReviewedRecord; reviews: DecisionReview[]; onSaved: () => void }) {
  const saveReview = usePluginAction(ACTION_KEYS.review);
  const [verdict, setVerdict] = useState<ReviewVerdict>("approved");
  const [note, setNote] = useState("");
  const [saving, setSaving] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const badge = reviewBadge(record.review);
  async function save() {
    setSaving(true);
    setFailure(null);
    try {
      await saveReview({ issueId: record.issueId, comment: record.commentPrefix ?? "", verdict, note });
      setNote("");
      onSaved();
    } catch (cause) {
      setFailure(failureText(cause));
    } finally {
      setSaving(false);
    }
  }
  const choice = (value: ReviewVerdict, label: string) => (
    <button
      type="button"
      aria-pressed={verdict === value}
      className={verdict === value ? "rounded-md border border-primary bg-accent px-2 py-1 text-sm" : "rounded-md border px-2 py-1 text-sm hover:bg-accent/50"}
      onClick={() => setVerdict(value)}
    >
      {label}
    </button>
  );
  return (
    <section className="space-y-3 rounded-md border px-3 py-3">
      <div className="flex flex-wrap items-center gap-2">
        <h3 className="text-sm font-medium">Your review</h3>
        <StatusBadge label={badge.label} status={badge.status} />
      </div>
      {record.review.state === "changed" ? (
        <Message>The record changed after its last review. Review it again for its current state.</Message>
      ) : null}
      <div className="flex flex-wrap items-center gap-2" role="group" aria-label="Verdict">
        {choice("approved", "Approve")}
        {choice("flagged", "Flag as incorrect")}
      </div>
      <textarea
        aria-label="Review note"
        className="w-full rounded-md border bg-background px-2 py-1 text-sm"
        rows={3}
        placeholder="Optional note for the record"
        value={note}
        onChange={(event) => setNote(event.target.value)}
      />
      <div className="flex flex-wrap items-center gap-2">
        <button type="button" className="rounded-md border px-2 py-1 text-sm hover:bg-accent/50" disabled={saving} onClick={() => void save()}>
          {saving ? "Saving…" : "Save review"}
        </button>
        <span className="text-xs text-muted-foreground">Saved only in this plugin: nothing changes on the issue and no agent is woken.</span>
      </div>
      {failure ? <ErrorMessage message={failure} /> : null}
      <ReviewHistory reviews={reviews} />
    </section>
  );
}

function AnalyzeControl({
  issueId,
  analysis,
  onChange,
  children,
}: {
  issueId: string;
  analysis: AnalysisView;
  onChange: () => void;
  children: ReactNode;
}) {
  const analyze = usePluginAction(ACTION_KEYS.analyze);
  const [confirming, setConfirming] = useState(false);
  const [starting, setStarting] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const { allowed, reason, confirmation } = analysis.availability;
  async function start(confirmOpen: boolean) {
    setConfirming(false);
    setStarting(true);
    setFailure(null);
    try {
      await analyze({ issueId, confirmOpen });
    } catch (cause) {
      setFailure(failureText(cause));
    } finally {
      setStarting(false);
      onChange();
    }
  }
  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center gap-2 text-sm">
        {children}
        <button
          type="button"
          className="rounded-md border border-transparent bg-primary px-2 py-1 text-sm font-medium text-primary-foreground hover:bg-primary/90 disabled:pointer-events-none disabled:opacity-50"
          disabled={!allowed || starting}
          onClick={() => (confirmation ? setConfirming(true) : void start(false))}
        >
          {starting ? "Starting…" : "Analyze"}
        </button>
        {reason ? <span className="text-xs text-muted-foreground">{reason}</span> : null}
      </div>
      {confirming && confirmation ? (
        <div role="alertdialog" aria-label="Analyze an open decision" className="space-y-2 rounded-md border px-3 py-2 text-sm">
          <div>{confirmation}</div>
          <div className="flex flex-wrap items-center gap-2">
            <button type="button" className="rounded-md border px-2 py-1 text-sm hover:bg-accent/50" onClick={() => void start(true)}>
              Analyze anyway
            </button>
            <button type="button" className="rounded-md border px-2 py-1 text-sm hover:bg-accent/50" onClick={() => setConfirming(false)}>
              Cancel
            </button>
          </div>
        </div>
      ) : null}
      {failure ? <ErrorMessage message={failure} /> : null}
    </div>
  );
}

/**
 * Reloads the record while one analysis of it runs and the worker's stream
 * isn't connected; it stops when that analysis ends, fails or is interrupted.
 */
function RefreshWhileRunning({ analysisId, onTick }: { analysisId: string; onTick: () => void }) {
  const tick = useRef(onTick);
  tick.current = onTick;
  useEffect(() => {
    const timer = setInterval(() => tick.current(), ANALYSIS_REFRESH_MS);
    return () => clearInterval(timer);
  }, [analysisId]);
  return null;
}

function QuestionThread({ questions, agentId, linkProps }: { questions: AnalysisQuestion[]; agentId: string; linkProps: LinkPropsFor }) {
  if (questions.length === 0) return null;
  return (
    <ol className="space-y-2" aria-label="Questions about this analysis">
      {questions.map((question) => (
        <li key={question.id} className="space-y-2 rounded-md border px-3 py-2 text-sm">
          <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
            <span className="font-medium text-foreground">Question</span>
            <span>{formatTime(question.createdAt)}</span>
            {question.runId ? <a className="underline" {...linkProps(runPath(agentId, question.runId))}>Run {question.runId.slice(0, 8)}</a> : null}
          </div>
          <div className="whitespace-pre-wrap">{question.question}</div>
          {question.status === "running" ? <Message>Answering…</Message> : null}
          {question.status === "done" && question.answer ? <MarkdownBlock content={question.answer} /> : null}
          {question.status === "failed" || question.status === "interrupted" ? <ErrorMessage message={questionFailureText(question)} /> : null}
        </li>
      ))}
    </ol>
  );
}

function TerminalCommand({ command }: { command: string }) {
  const [copy, setCopy] = useState<"copied" | "refused" | null>(null);
  async function copyCommand() {
    try {
      await navigator.clipboard.writeText(command);
      setCopy("copied");
    } catch {
      setCopy("refused");
    }
  }
  return (
    <div className="space-y-1 text-sm">
      <div className="font-medium">Continue in your terminal</div>
      <div className="flex flex-wrap items-center gap-2">
        <code className="min-w-0 flex-1 overflow-x-auto whitespace-nowrap rounded-md border bg-muted/35 px-2 py-1 font-mono text-xs">{command}</code>
        <button type="button" className="rounded-md border px-2 py-1 text-sm hover:bg-accent/50" onClick={() => void copyCommand()}>
          {copy === "copied" ? "Copied" : "Copy"}
        </button>
      </div>
      {copy === "refused" ? <ErrorMessage message="The browser refused the clipboard: select the command and copy it." /> : null}
      <div className="text-xs text-muted-foreground">{TERMINAL_COMMAND_NOTE}</div>
    </div>
  );
}

function AskBox({ issueId, conversation, onChange }: { issueId: string; conversation: ConversationView; onChange: () => void }) {
  const ask = usePluginAction(ACTION_KEYS.ask);
  const end = usePluginAction(ACTION_KEYS.endConversation);
  const [question, setQuestion] = useState("");
  const [busy, setBusy] = useState<"ask" | "end" | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const reason = conversation.ask.reason ?? questionBlocker(question);
  async function act(kind: "ask" | "end") {
    setBusy(kind);
    setFailure(null);
    try {
      if (kind === "ask") {
        await ask({ issueId, analysisId: conversation.analysisId, question });
        setQuestion("");
      } else {
        await end({ issueId, analysisId: conversation.analysisId });
      }
    } catch (cause) {
      setFailure(failureText(cause));
    } finally {
      setBusy(null);
      onChange();
    }
  }
  if (!conversation.open) return <Message>{CONVERSATION_ENDED}</Message>;
  return (
    <div className="space-y-2">
      <textarea
        aria-label="Question for the analyst"
        className="w-full rounded-md border bg-background px-2 py-1 text-sm"
        rows={3}
        placeholder="Ask the analyst about this decision and its analysis"
        value={question}
        disabled={!conversation.ask.allowed || busy !== null}
        onChange={(event) => setQuestion(event.target.value)}
      />
      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          className="rounded-md border border-transparent bg-primary px-2 py-1 text-sm font-medium text-primary-foreground hover:bg-primary/90 disabled:pointer-events-none disabled:opacity-50"
          disabled={reason !== null || busy !== null}
          onClick={() => void act("ask")}
        >
          {busy === "ask" ? "Asking…" : "Ask"}
        </button>
        <button
          type="button"
          className="rounded-md border px-2 py-1 text-sm hover:bg-accent/50 disabled:pointer-events-none disabled:opacity-50"
          disabled={!conversation.end.allowed || busy !== null}
          onClick={() => void act("end")}
        >
          {busy === "end" ? "Ending…" : "End conversation"}
        </button>
        {reason ? <span className="text-xs text-muted-foreground">{reason}</span> : null}
      </div>
      <div className="text-xs text-muted-foreground">Answers are saved only in this plugin: nothing is posted on the issue and no agent is woken.</div>
      {failure ? <ErrorMessage message={failure} /> : null}
    </div>
  );
}

function AnalysisPanel({
  issueId,
  analysis,
  conversation,
  entries,
  linkProps,
  onChange,
}: {
  issueId: string;
  analysis: AnalysisView;
  conversation: ConversationView | null;
  entries: ExchangeEntry[];
  linkProps: LinkPropsFor;
  onChange: () => void;
}) {
  const { latest, running, lastFailure } = analysis;
  const current = latest && conversation?.analysisId === latest.id ? conversation : null;
  const command = latest ? current?.terminalCommands[latest.id] ?? null : null;
  if (!latest && !running && !lastFailure) return null;
  const comment = latest?.commentId ? entries.find((entry) => entry.id === latest.commentId) ?? null : null;
  return (
    <section className="space-y-3 rounded-md border px-3 py-3">
      <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
        <h3 className="text-sm font-medium text-foreground">Analysis</h3>
        {latest ? <span>Of: {snapshotLabel(latest)}</span> : null}
        {latest ? <span>{originLabel(latest.origin)}</span> : null}
        {latest ? <span>{formatTime(latest.finishedAt)}</span> : null}
        {latest?.runId ? <a className="underline" {...linkProps(runPath(latest.agentId, latest.runId))}>Run {latest.runId.slice(0, 8)}</a> : null}
      </div>
      {running ? (
        <div className="text-sm text-muted-foreground">
          {running.origin === "automatic" ? "Analyzing automatically…" : "Analyzing…"}{" "}
          {running.runId ? <a className="underline" {...linkProps(runPath(running.agentId, running.runId))}>Run {running.runId.slice(0, 8)}</a> : null}
        </div>
      ) : null}
      {lastFailure ? <ErrorMessage message={analysisFailureText(lastFailure)} /> : null}
      {latest && analysis.outOfDate ? (
        <Message>Analysis is out of date: the record changed after it. Analyze again for its current state.</Message>
      ) : null}
      {latest ? (
        comment && !comment.deleted ? <MarkdownBlock content={comment.body} /> : <Message>The analysis comment is no longer on the issue.</Message>
      ) : null}
      {latest && current ? (
        <div className="space-y-3 border-t pt-3">
          <QuestionThread questions={current.threads[latest.id] ?? []} agentId={latest.agentId} linkProps={linkProps} />
          <AskBox issueId={issueId} conversation={current} onChange={onChange} />
          {command ? <TerminalCommand command={command} /> : null}
        </div>
      ) : null}
    </section>
  );
}

/**
 * Reloads the record when the worker streams a status change of one of its
 * analyses, and once when the stream connects while an analysis runs, to
 * catch a change made before the page subscribed.
 */
function useAnalysisStream(companyId: string, issueId: string | null, running: boolean, refresh: () => void): boolean {
  const stream = usePluginStream<AnalysisStreamEvent>(analysisStreamChannel(companyId), { companyId });
  const reload = useRef(refresh);
  reload.current = refresh;
  const runningNow = useRef(running);
  runningNow.current = running;
  useEffect(() => {
    if (streamEventConcernsRecord(stream.lastEvent, issueId)) reload.current();
  }, [stream.lastEvent, issueId]);
  useEffect(() => {
    if (stream.connected && runningNow.current) reload.current();
  }, [stream.connected]);
  return stream.connected;
}

function ExchangeDetail({ route, companyId }: { route: Route; companyId: string }) {
  const navigation = useHostNavigation();
  const params: Record<string, unknown> = { issueId: route.issueId };
  if (route.comment) params.comment = route.comment;
  const { data, loading, error, refresh } = usePluginData<ExchangeView>(DATA_KEYS.exchange, params);
  const record = data?.record ?? null;
  const analysis = data?.analysis ?? null;
  const conversation = data?.conversation ?? null;
  const runningId = analysis?.running?.id ?? conversation?.running?.id ?? null;
  const streamConnected = useAnalysisStream(companyId, record?.issueId ?? null, runningId !== null, refresh);
  const result = record ? outcome(record) : null;
  const recordLinks = record ? (
    <>
      <a className="underline" {...navigation.linkProps(`/issues/${record.identifier ?? record.issueId}`)}>Open the issue</a>
      {record.subjectIssue ? (
        <a className="underline" {...navigation.linkProps(`/issues/${record.subjectIssue}`)}>
          Open the subject {record.subject.join(", ") || record.subjectIssue}
        </a>
      ) : null}
    </>
  ) : null;
  const focusId = data?.entries.find((entry) => entry.focus)?.id ?? null;
  useEffect(() => {
    if (focusId) document.getElementById(`entry-${focusId}`)?.scrollIntoView({ block: "center" });
  }, [focusId]);
  return (
    <div className="space-y-4">
      <a className="text-sm underline" {...navigation.linkProps(listPath(route))}>Back to all records</a>
      {error ? <ErrorMessage message={error.message} /> : null}
      {loading && !data ? <Message>Loading…</Message> : null}
      {record && result ? (
        <div className="space-y-2">
          <h2 className="text-lg font-medium">{record.identifier ?? record.issueId.slice(0, 8)} {record.title}</h2>
          <div className="flex flex-wrap items-center gap-2 text-sm">
            <span>{KIND_LABELS[record.kind]}</span>
            <StatusBadge label={result.label} status={result.status} />
            <span className="text-muted-foreground">Issue {record.issueStatus.replace(/_/g, " ")}</span>
            <span className="text-muted-foreground">Project: {data?.projectName ?? "none"}</span>
          </div>
          {analysis ? (
            <AnalyzeControl issueId={record.issueId} analysis={analysis} onChange={() => refresh()}>
              {recordLinks}
            </AnalyzeControl>
          ) : (
            <div className="flex flex-wrap items-center gap-2 text-sm">{recordLinks}</div>
          )}
        </div>
      ) : null}
      {runningId && pollWhileRunning(true, streamConnected) ? (
        <RefreshWhileRunning analysisId={runningId} onTick={() => refresh()} />
      ) : null}
      {record ? <ReviewPanel record={record} reviews={data?.reviews ?? []} onSaved={() => refresh()} /> : null}
      {analysis && record ? (
        <AnalysisPanel
          issueId={record.issueId}
          analysis={analysis}
          conversation={conversation}
          entries={data?.entries ?? []}
          linkProps={(path) => navigation.linkProps(path)}
          onChange={() => refresh()}
        />
      ) : null}
      {data ? (
        <div className="space-y-2">
          {exchangeNewestFirst(data.entries, analysis?.latest?.commentId ?? null).map((entry) => {
            const earlier = analysis?.badges[entry.id] === "superseded" ? analysisOfComment(analysis.analyses, entry.id) : null;
            const thread = earlier ? conversation?.threads[earlier.id] ?? [] : [];
            const command = earlier ? conversation?.terminalCommands[earlier.id] ?? null : null;
            return (
              <Entry
                key={entry.id}
                entry={entry}
                analysisBadge={analysis?.badges[entry.id] ?? null}
                linkProps={(path) => navigation.linkProps(path)}
              >
                {earlier && (thread.length > 0 || command) ? (
                  <div className="mt-3 space-y-3 border-t pt-3">
                    <QuestionThread questions={thread} agentId={earlier.agentId} linkProps={(path) => navigation.linkProps(path)} />
                    {command ? <TerminalCommand command={command} /> : null}
                  </div>
                ) : null}
              </Entry>
            );
          })}
        </div>
      ) : null}
    </div>
  );
}

export function ArbitrationPage({ context }: PluginPageProps) {
  const location = useHostLocation();
  const route = readRoute(location.pathname, location.search);
  if (!context.companyId) return <Message>Select a company to see its decisions.</Message>;
  return (
    <div className="space-y-4 p-4">
      <div>
        <h1 className="text-lg font-medium">Arbitration</h1>
        <p className="text-sm text-muted-foreground">Decisions your agents made, from the Arbitration labels on issues.</p>
      </div>
      {route.issueId ? <ExchangeDetail route={route} companyId={context.companyId} /> : <RecordsList route={route} />}
    </div>
  );
}

export function ArbitrationSidebarLink(_props: PluginSidebarProps) {
  const navigation = useHostNavigation();
  const location = useHostLocation();
  const context = useHostContext();
  const href = navigation.resolveHref(`/${PAGE_ROUTE}`);
  const active = location.pathname === href || location.pathname.startsWith(`${href}/`);
  if (!context.companyId) return null;
  return (
    <a
      {...navigation.linkProps(`/${PAGE_ROUTE}`)}
      aria-current={active ? "page" : undefined}
      className={[
        "flex items-center gap-2.5 px-3 py-2 text-sm font-medium transition-colors",
        active ? "bg-accent text-foreground" : "text-foreground/80 hover:bg-accent/50 hover:text-foreground",
      ].join(" ")}
    >
      <span className="flex-1 truncate">Arbitration</span>
    </a>
  );
}
