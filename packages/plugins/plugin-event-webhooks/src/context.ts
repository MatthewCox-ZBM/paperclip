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
  };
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
