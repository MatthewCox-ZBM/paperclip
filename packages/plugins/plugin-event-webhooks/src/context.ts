import type { Issue, IssueWorkProduct, PluginEvent } from "@paperclipai/plugin-sdk";

/** `issue` in a template: the event's issue, or null when the event has none. */
export interface IssueSummary {
  id: string;
  identifier: string | null;
  title: string;
  status: string;
  priority: string;
  projectId: string | null;
  assigneeAgentId: string | null;
  /** The person the issue is assigned to, when a person holds it. */
  assigneeUserId: string | null;
  /** The person who created the issue, when a person did. */
  createdByUserId: string | null;
  /** The person responsible for the issue: whoever started its work, passed down to its subtasks. */
  responsibleUserId: string | null;
  /** The names of the issue's labels now, e.g. ["pr-open", "ci-green"]. */
  labels: string[];
  /**
   * The issue's key-value labels, e.g. { "jira_ticket": "MM-43675", "jira_url": "https://<site>/browse/MM-43675" }: what a
   * team records on its issues, read as `issue.kvLabels.<key>`. A key the issue lacks reads as missing (use `??`).
   */
  kvLabels: Record<string, string>;
}

/**
 * `change` in a template: what the event's update changed, in names a person configures. Read from an issue.updated
 * event's `changes`; empty for any other event.
 */
export interface ChangeSummary {
  /**
   * The names of the labels this update added, e.g. ["agent-approved"]. A name comes from the issue's labels when
   * the event is handled, so a label removed again since then is given by its id. Removed labels aren't offered: the
   * plugin can't name a label the issue no longer has.
   */
  labelsAdded: string[];
}

/** `pr` in a template: the issue's pull request, from its work products, or null when it has none. */
export interface PullRequestSummary {
  /** The pull request's page, e.g. https://bitbucket.org/<workspace>/<repo>/pull-requests/<id>. */
  url: string | null;
  /** The provider's identifier for it, as recorded (e.g. `emrintegrationservice#829`). */
  id: string | null;
  title: string;
  status: string;
  reviewState: string;
  provider: string;
}

/**
 * The issue an event concerns: the event's own entity for issue events, else the payload's `issueId` (run events
 * carry the run's issue there; comment and document events carry their issue the same way).
 */
export function issueIdOf(event: PluginEvent): string | null {
  if (event.entityType === "issue" && event.entityId) return event.entityId;
  const payload = event.payload;
  if (payload && typeof payload === "object") {
    const record = payload as Record<string, unknown>;
    if (typeof record.issueId === "string" && record.issueId) return record.issueId;
    const issue = record.issue;
    if (issue && typeof issue === "object" && typeof (issue as Record<string, unknown>).id === "string") {
      return (issue as Record<string, string>).id;
    }
  }
  return null;
}

export function summarizeIssue(issue: Issue | null): IssueSummary | null {
  if (!issue) return null;
  return {
    id: issue.id,
    identifier: issue.identifier ?? null,
    title: issue.title,
    status: issue.status,
    priority: issue.priority,
    projectId: issue.projectId ?? null,
    assigneeAgentId: issue.assigneeAgentId ?? null,
    assigneeUserId: issue.assigneeUserId ?? null,
    createdByUserId: issue.createdByUserId ?? null,
    responsibleUserId: issue.responsibleUserId ?? null,
    labels: (issue.labels ?? []).map((label) => label.name),
    kvLabels: { ...(issue.kvLabels ?? {}) },
  };
}

function stringList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

/** What an issue.updated event's update changed: `payload.changes.labelIds` is `{ from, to }` when labels changed. */
export function changeOf(event: PluginEvent, issue: Issue | null): ChangeSummary {
  const payload = (event.payload ?? {}) as Record<string, unknown>;
  const changes = (payload.changes ?? {}) as Record<string, unknown>;
  const labelIds = (changes.labelIds ?? {}) as Record<string, unknown>;
  const before = new Set(stringList(labelIds.from));
  const names = new Map((issue?.labels ?? []).map((label) => [label.id, label.name] as const));
  const labelsAdded = stringList(labelIds.to).filter((id) => !before.has(id)).map((id) => names.get(id) ?? id);
  return { labelsAdded };
}

/** The issue's pull request: the first `pull_request` work product, which the host lists primary first. */
export function pullRequestOf(products: IssueWorkProduct[]): PullRequestSummary | null {
  const product = products.find((p) => p.type === "pull_request");
  if (!product) return null;
  return {
    url: product.url ?? null,
    id: product.externalId ?? null,
    title: product.title,
    status: product.status,
    reviewState: product.reviewState,
    provider: product.provider,
  };
}
