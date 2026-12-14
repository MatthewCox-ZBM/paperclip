import { createHmac } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Issue, IssueWorkProduct } from "@paperclipai/plugin-sdk";
import { createTestHarness, type TestHarness } from "@paperclipai/plugin-sdk/testing";
import manifest, { RETRY_JOB_KEY } from "../src/manifest.js";
import plugin, { retryDue } from "../src/worker.js";
import { logKey, pendingKey, REQUEST_TIMEOUT_MS, type DeliveryRecord, type PendingDelivery } from "../src/delivery.js";

const COMPANY = "test-company";
const PR_URL = "https://bitbucket.org/zimbio/emrintegrationservice/pull-requests/829";

const issue = {
  id: "iss-1", companyId: COMPANY, identifier: "HLA-1077", title: "qa-76 delivery Open button", status: "in_review",
  priority: "medium", projectId: null, assigneeAgentId: null,
} as unknown as Issue;

const pullRequest = {
  id: "wp-1", companyId: COMPANY, issueId: "iss-1", type: "pull_request", provider: "bitbucket",
  externalId: "emrintegrationservice#829", title: "PR #829", url: PR_URL, status: "ready_for_review", reviewState: "none",
  isPrimary: true, healthStatus: "unknown", createdAt: new Date("2026-12-07T20:00:00Z"), updatedAt: new Date("2026-12-07T20:00:00Z"),
} as unknown as IssueWorkProduct;

const TEMPLATE = JSON.stringify({
  text: "{{ event.eventType }}: {{ issue.identifier }} {{ issue.title }}",
  pullRequest: '{{ pr.url ?? "" }}',
  issue: "{{ issue }}",
});

function webhook(overrides: Record<string, unknown> = {}) {
  return { name: "teams", url: "https://hooks.example.com/paperclip", events: ["issue.updated", "agent.run.finished"], bodyTemplate: TEMPLATE, ...overrides };
}

let harness: TestHarness;
let fetchMock: ReturnType<typeof vi.fn>;

async function start(hooks: Record<string, unknown>[]) {
  harness = createTestHarness({ manifest, config: { webhooks: hooks } });
  harness.seed({ issues: [issue, { ...issue, id: "iss-2", identifier: "HLA-2" } as Issue], issueWorkProducts: [pullRequest] });
  await plugin.definition.onConfigChanged?.({}, { companyId: COMPANY } as never);
  await plugin.definition.setup(harness.ctx);
}

const sent = () => fetchMock.mock.calls.map(([url, init]) => ({
  url: url as string,
  headers: (init as RequestInit).headers as Record<string, string>,
  body: JSON.parse((init as RequestInit).body as string),
  rawBody: (init as RequestInit).body as string,
}));

beforeEach(() => {
  fetchMock = vi.fn(async () => new Response("ok", { status: 200 }));
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => vi.unstubAllGlobals());

describe("event webhooks", () => {
  it("posts a subscribed issue event with the issue and its Bitbucket pull request mapped into the body", async () => {
    await start([webhook()]);
    await harness.emit("issue.updated", { changes: ["status"] }, { eventId: "evt-1", entityId: "iss-1", entityType: "issue" });

    const [request] = sent();
    expect(sent()).toHaveLength(1);
    expect(request!.url).toBe("https://hooks.example.com/paperclip");
    expect(request!.headers).toMatchObject({
      "Content-Type": "application/json", "X-Paperclip-Event-Id": "evt-1", "X-Paperclip-Event-Type": "issue.updated",
    });
    expect(request!.body).toEqual({
      text: "issue.updated: HLA-1077 qa-76 delivery Open button",
      pullRequest: PR_URL,
      issue: {
        id: "iss-1", identifier: "HLA-1077", title: "qa-76 delivery Open button", status: "in_review", priority: "medium",
        projectId: null, assigneeAgentId: null, assigneeUserId: null, createdByUserId: null, responsibleUserId: null,
        labels: [], kvLabels: {},
      },
    });
    const log = harness.getState(logKey(COMPANY)) as DeliveryRecord[];
    expect(log[0]).toMatchObject({ webhook: "teams", eventId: "evt-1", ok: true, status: 200, attempt: 1, retryAt: null });
  });

  it("gives the host the request timeout, which a signal alone can't carry to it", async () => {
    await start([webhook()]);
    const fetchSpy = vi.spyOn(harness.ctx.http, "fetch");
    await harness.emit("issue.updated", {}, { eventId: "evt-timeout", entityId: "iss-1", entityType: "issue" });
    expect(fetchSpy).toHaveBeenCalledWith("https://hooks.example.com/paperclip", expect.objectContaining({ signal: expect.any(AbortSignal) }),
      { companyId: COMPANY, timeoutMs: REQUEST_TIMEOUT_MS });
  });

  it("finds a run event's issue through its payload", async () => {
    await start([webhook()]);
    await harness.emit("agent.run.finished", { runId: "run-1", issueId: "iss-1" }, { eventId: "evt-2", entityId: "run-1", entityType: "heartbeat_run" });
    expect(sent()[0]!.body.pullRequest).toBe(PR_URL);
  });

  it("leaves pr empty for an event with no issue, and skips events the webhook doesn't list", async () => {
    await start([webhook({ events: ["agent.run.finished"] })]);
    await harness.emit("issue.updated", {}, { entityId: "iss-1", entityType: "issue" });
    await harness.emit("agent.run.finished", { runId: "run-9" }, { eventId: "evt-3", entityId: "run-9", entityType: "heartbeat_run" });
    expect(sent()).toHaveLength(1);
    expect(sent()[0]!.body).toMatchObject({ pullRequest: "", issue: null, text: "agent.run.finished:  " });
  });

  it("sends a redelivered event once", async () => {
    await start([webhook()]);
    await harness.emit("issue.updated", {}, { eventId: "evt-4", entityId: "iss-1", entityType: "issue" });
    await harness.emit("issue.updated", {}, { eventId: "evt-4", entityId: "iss-1", entityType: "issue" });
    expect(sent()).toHaveLength(1);
  });

  it("skips a disabled webhook and adds the bearer token, extra headers and the body's signature", async () => {
    const authToken = { type: "secret_ref", secretId: "sec-token" };
    const signingSecret = { type: "secret_ref", secretId: "sec-sign" };
    await start([
      webhook({ name: "off", enabled: false }),
      webhook({ name: "signed", authToken, signingSecret, headers: [{ name: "X-Team", value: "hl7" }] }),
    ]);
    await harness.emit("issue.updated", {}, { eventId: "evt-5", entityId: "iss-1", entityType: "issue" });

    expect(sent()).toHaveLength(1);
    const [request] = sent();
    // The test harness resolves a secret ref to "resolved:<ref>".
    const secret = `resolved:${String(signingSecret)}`;
    expect(request!.headers.Authorization).toBe(`Bearer resolved:${String(authToken)}`);
    expect(request!.headers["X-Team"]).toBe("hl7");
    expect(request!.headers["X-Paperclip-Signature"]).toBe(`sha256=${createHmac("sha256", secret).update(request!.rawBody).digest("hex")}`);
  });

  it("queues a failed delivery and sends the same body again once it is due", async () => {
    fetchMock.mockResolvedValueOnce(new Response("down", { status: 503 }));
    await start([webhook()]);
    await harness.emit("issue.updated", {}, { eventId: "evt-6", entityId: "iss-1", entityType: "issue" });

    const log = harness.getState(logKey(COMPANY)) as DeliveryRecord[];
    expect(log[0]).toMatchObject({ ok: false, status: 503, error: "HTTP 503: down", attempt: 1 });
    expect(log[0]!.retryAt).not.toBeNull();
    const pending = harness.getState(pendingKey(COMPANY)) as PendingDelivery[];
    expect(pending).toHaveLength(1);

    await harness.runJob(RETRY_JOB_KEY);
    expect(sent()).toHaveLength(1);

    await retryDue(harness.ctx, new Date(Date.parse(pending[0]!.nextAt) + 1000));
    expect(sent()).toHaveLength(2);
    expect(sent()[1]!.rawBody).toBe(sent()[0]!.rawBody);
    expect(harness.getState(pendingKey(COMPANY))).toEqual([]);
    expect((harness.getState(logKey(COMPANY)) as DeliveryRecord[])[0]).toMatchObject({ ok: true, attempt: 2 });
  });

  it("retries only for companies whose settings the host sent, not every company an event arrives for", async () => {
    await start([webhook()]);
    await harness.emit("issue.updated", {}, { eventId: "evt-7", companyId: "co-unconfigured", entityId: "iss-1", entityType: "issue" });
    const stateGet = vi.spyOn(harness.ctx.state, "get");

    await harness.runJob(RETRY_JOB_KEY);
    const scopes = stateGet.mock.calls.map(([key]) => key.scopeId);
    expect(scopes).toContain(COMPANY);
    expect(scopes).not.toContain("co-unconfigured");
  });

  it("posts a PR handed to the reviewer only when the issue's status changes to in_review", async () => {
    await start([webhook({
      name: "handed-to-reviewer", events: ["issue.updated"],
      conditions: [{ path: "event.payload.changes.status.to", operator: "equals", value: "in_review" }],
    })]);
    await harness.emit("issue.updated", { labelIds: ["x"], changes: { labelIds: { from: [], to: ["x"] } } }, { entityId: "iss-1", entityType: "issue" });
    await harness.emit("issue.updated", { status: "in_review" }, { entityId: "iss-1", entityType: "issue" });
    expect(sent()).toHaveLength(0);

    await harness.emit("issue.updated", { status: "in_review", changes: { status: { from: "in_progress", to: "in_review" } } },
      { eventId: "evt-handoff", entityId: "iss-1", entityType: "issue" });
    expect(sent()).toHaveLength(1);
    expect(sent()[0]!.body.pullRequest).toBe(PR_URL);
  });

  it("posts a reviewer's approval once, by the name of the label it adds, whichever agent adds it", async () => {
    const labels = [
      { id: "lbl-open", name: "pr-open" }, { id: "lbl-ci", name: "ci-green" }, { id: "lbl-approved", name: "agent-approved" },
    ];
    await start([webhook({
      name: "approved", events: ["issue.updated"],
      conditions: [{ path: "change.labelsAdded", operator: "includes", value: "agent-approved" }],
      bodyTemplate: JSON.stringify({ added: "{{ change.labelsAdded }}", labels: "{{ issue.labels }}", pr: "{{ pr.url }}" }),
    })]);
    harness.seed({ issues: [{ ...issue, status: "done", labelIds: labels.map((l) => l.id), labels } as unknown as Issue] });
    const update = (from: string[], to: string[]) => ({ status: "done", labelIds: to, changes: { labelIds: { from, to } } });

    // The gate adding ci-green, and a later update of an issue that already has agent-approved: no post.
    await harness.emit("issue.updated", update(["lbl-open"], ["lbl-ci", "lbl-open"]), { entityId: "iss-1", entityType: "issue" });
    await harness.emit("issue.updated", { status: "done" }, { entityId: "iss-1", entityType: "issue", actorId: "reviewer-2" });
    expect(sent()).toHaveLength(0);

    await harness.emit("issue.updated", update(["lbl-ci", "lbl-open"], ["lbl-approved", "lbl-ci", "lbl-open"]),
      { eventId: "evt-approved", entityId: "iss-1", entityType: "issue", actorType: "agent", actorId: "reviewer-2" });
    expect(sent()).toHaveLength(1);
    expect(sent()[0]!.body).toEqual({ added: ["agent-approved"], labels: ["pr-open", "ci-green", "agent-approved"], pr: PR_URL });
  });

  it("maps the issue's key-value labels, such as its Jira key and link, with a fallback when one is missing", async () => {
    await start([webhook({
      name: "jira", events: ["issue.updated"],
      conditions: [{ path: "issue.kvLabels.jira_ticket", operator: "not_equals", value: "NOJIRA" }],
      bodyTemplate: JSON.stringify({ jira: "{{ issue.kvLabels.jira_ticket ?? \"\" }}", link: "{{ issue.kvLabels.jira_url ?? \"\" }}" }),
    })]);
    const url = "https://respondwell.atlassian.net/browse/MM-43675";
    harness.seed({ issues: [
      { ...issue, kvLabels: { jira_ticket: "MM-43675", jira_url: url } } as unknown as Issue,
      { ...issue, id: "iss-2", identifier: "HLA-2", kvLabels: { jira_ticket: "NOJIRA" } } as unknown as Issue,
      { ...issue, id: "iss-3", identifier: "HLA-3" } as unknown as Issue,
    ] });

    await harness.emit("issue.updated", {}, { eventId: "evt-jira", entityId: "iss-1", entityType: "issue" });
    await harness.emit("issue.updated", {}, { eventId: "evt-nojira", entityId: "iss-2", entityType: "issue" });
    await harness.emit("issue.updated", {}, { eventId: "evt-none", entityId: "iss-3", entityType: "issue" });
    expect(sent().map((s) => s.body)).toEqual([{ jira: "MM-43675", link: url }, { jira: "", link: "" }]);
  });

  it("posts a builder's ready comment only, and can require the issue to have a pull request", async () => {
    await start([webhook({
      name: "builder-ready", events: ["issue.comment.created"],
      conditions: [
        { path: "event.payload.bodySnippet", operator: "starts_with", value: "Ready for review: PR #" },
        { path: "pr.url", operator: "exists" },
      ],
    })]);
    await harness.emit("issue.comment.created", { issueId: "iss-1", bodySnippet: "Progress: tests pass" }, { entityId: "c-1", entityType: "comment" });
    await harness.emit("issue.comment.created", { issueId: "iss-2", bodySnippet: "Ready for review: PR #900 https://x at abc" }, { entityId: "c-2", entityType: "comment" });
    expect(sent()).toHaveLength(0);

    await harness.emit("issue.comment.created", { issueId: "iss-1", bodySnippet: `Ready for review: PR #829 ${PR_URL} at 554ec699` },
      { eventId: "evt-ready", entityId: "c-3", entityType: "comment" });
    expect(sent()).toHaveLength(1);
    expect(sent()[0]!.body.pullRequest).toBe(PR_URL);
  });

  it("reports template and setting problems when the settings are checked", async () => {
    const result = await plugin.definition.onValidateConfig!({
      webhooks: [webhook({ bodyTemplate: '{ "a": {{ event.eventType }} }' }), webhook({ name: "plain", url: "http://hooks.example.com/x" })],
    });
    expect(result.ok).toBe(false);
    expect(result.errors?.[0]).toMatch(/^webhook "teams" template: the template isn't valid JSON/);
    expect(result.warnings).toEqual(['Webhook "plain" posts over plain http.']);
  });
});
