import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Issue, PluginAccessMember } from "@paperclipai/plugin-sdk";
import { createTestHarness, type TestHarness, type TestHarnessUserSecret } from "@paperclipai/plugin-sdk/testing";
import manifest from "../src/manifest.js";
import plugin, { retryDue } from "../src/worker.js";
import { pendingKey, personalLogKey, type DeliveryRecord, type PendingDelivery } from "../src/delivery.js";
import type { PersonalOverview, PersonalSaveResult, PersonalWebhookInput } from "../src/settings.js";

const COMPANY = "test-company";
const ALICE = "user-alice";
const BOB = "user-bob";

const openIssue = {
  id: "iss-open", companyId: COMPANY, identifier: "HLA-1", title: "Open task", status: "todo", priority: "medium",
  projectId: null, assigneeAgentId: null, assigneeUserId: ALICE, createdByUserId: BOB, responsibleUserId: BOB,
} as unknown as Issue;
const privateIssue = { ...openIssue, id: "iss-private", identifier: "HLA-2", title: "Alice's private task" } as unknown as Issue;

function member(userId: string, status: PluginAccessMember["status"] = "active"): PluginAccessMember {
  return {
    id: `m-${userId}`, companyId: COMPANY, principalType: "user", principalId: userId, status, membershipRole: "operator",
    grants: [], createdAt: "2026-12-13T00:00:00Z", updatedAt: "2026-12-13T00:00:00Z",
  };
}

function secret(userId: string, key: string, value: string, granted = true): TestHarnessUserSecret {
  return { companyId: COMPANY, userId, key, value, granted };
}

/** The same personal webhook for anyone: their Slack URL and token come from their own values of the same slots. */
function slackWebhook(overrides: Partial<PersonalWebhookInput> = {}): PersonalWebhookInput {
  return {
    name: "my slack",
    url: "{{ secrets.slack_webhook_url }}",
    events: ["issue.updated"],
    authToken: "{{ secrets.slack_token }}",
    bodyTemplate: JSON.stringify({ text: "{{ issue.identifier }} for {{ owner.userId }}" }),
    ...overrides,
  };
}

let harness: TestHarness;
let fetchMock: ReturnType<typeof vi.fn>;

const as = (userId: string) => ({ actor: { type: "user" as const, userId }, companyId: COMPANY });

async function save(userId: string, webhooks: PersonalWebhookInput[]): Promise<PersonalSaveResult> {
  return harness.performAction<PersonalSaveResult>("personal.save", { webhooks }, as(userId));
}

async function start() {
  harness = createTestHarness({ manifest, config: { webhooks: [] } });
  harness.seed({
    issues: [openIssue, privateIssue],
    accessMembers: [member(ALICE), member(BOB)],
    userSecrets: [
      secret(ALICE, "slack_webhook_url", "https://hooks.example.com/alice"),
      secret(ALICE, "slack_token", "alice-token"),
      secret(BOB, "slack_webhook_url", "https://hooks.example.com/bob"),
      secret(BOB, "slack_token", "bob-token"),
    ],
    // Bob can't see Alice's private task.
    issueAccess: [{ issueId: privateIssue.id, userId: BOB, canRead: false }],
  });
  await plugin.definition.onConfigChanged?.({}, { companyId: COMPANY } as never);
  await plugin.definition.setup(harness.ctx);
}

const sent = () => fetchMock.mock.calls.map(([url, init]) => ({
  url: url as string,
  authorization: ((init as RequestInit).headers as Record<string, string>).Authorization,
  body: JSON.parse((init as RequestInit).body as string),
}));
const log = (userId: string) => (harness.getState(personalLogKey(COMPANY, userId)) as DeliveryRecord[] | null) ?? [];
const pending = () => (harness.getState(pendingKey(COMPANY)) as PendingDelivery[] | null) ?? [];

beforeEach(async () => {
  fetchMock = vi.fn(async () => new Response("ok", { status: 200 }));
  vi.stubGlobal("fetch", fetchMock);
  await start();
});
afterEach(() => vi.unstubAllGlobals());

describe("personal webhooks", () => {
  it("fills each person's webhook in with their own value of the same slot", async () => {
    expect(await save(ALICE, [slackWebhook()])).toEqual({ saved: true, errors: [] });
    expect(await save(BOB, [slackWebhook()])).toEqual({ saved: true, errors: [] });

    await harness.emit("issue.updated", {}, { eventId: "evt-1", entityId: openIssue.id, entityType: "issue" });

    expect(sent()).toEqual(expect.arrayContaining([
      { url: "https://hooks.example.com/alice", authorization: "Bearer alice-token", body: { text: `HLA-1 for ${ALICE}` } },
      { url: "https://hooks.example.com/bob", authorization: "Bearer bob-token", body: { text: `HLA-1 for ${BOB}` } },
    ]));
    expect(sent()).toHaveLength(2);
    expect(log(ALICE)).toEqual([expect.objectContaining({ webhook: "my slack", eventId: "evt-1", ok: true })]);
    expect(log(BOB)).toEqual([expect.objectContaining({ webhook: "my slack", eventId: "evt-1", ok: true })]);
  });

  it("sends nothing about an issue its owner can't read", async () => {
    await save(ALICE, [slackWebhook()]);
    await save(BOB, [slackWebhook()]);

    await harness.emit("issue.updated", {}, { eventId: "evt-private", entityId: privateIssue.id, entityType: "issue" });

    expect(sent().map((request) => request.url)).toEqual(["https://hooks.example.com/alice"]);
    expect(log(BOB)).toEqual([]);
  });

  it("stops at once when a person revokes their grant, without queueing a retry", async () => {
    await save(ALICE, [slackWebhook()]);
    harness.seed({ userSecrets: [secret(ALICE, "slack_webhook_url", "https://hooks.example.com/alice", false)] });

    await harness.emit("issue.updated", {}, { eventId: "evt-revoked", entityId: openIssue.id, entityType: "issue" });

    expect(sent()).toEqual([]);
    expect(log(ALICE)[0]).toMatchObject({ ok: false, retryAt: null, error: expect.stringContaining('secret "slack_webhook_url"') });
    expect(pending()).toEqual([]);
  });

  it("reads the secrets again for a retry, and drops the retry once its owner leaves the company or revokes", async () => {
    await save(ALICE, [slackWebhook()]);
    fetchMock.mockResolvedValueOnce(new Response("down", { status: 503 }));
    await harness.emit("issue.updated", {}, { eventId: "evt-retry", entityId: openIssue.id, entityType: "issue" });
    const [queued] = pending();
    expect(queued).toMatchObject({ owner: ALICE, issueId: openIssue.id, webhook: "my slack", attempt: 1 });
    expect(JSON.stringify(queued)).not.toContain("alice-token");
    expect(JSON.stringify(queued)).not.toContain("hooks.example.com/alice");

    // Alice moved her Slack: the retry uses the value she has now.
    harness.seed({ userSecrets: [secret(ALICE, "slack_webhook_url", "https://hooks.example.com/alice-new")] });
    await retryDue(harness.ctx, new Date(Date.parse(queued!.nextAt) + 1000));
    expect(sent().map((request) => request.url)).toEqual(["https://hooks.example.com/alice", "https://hooks.example.com/alice-new"]);
    expect(pending()).toEqual([]);

    // A second failure, then Alice leaves the company: the retry is dropped unsent.
    fetchMock.mockResolvedValueOnce(new Response("down", { status: 503 }));
    await harness.emit("issue.updated", {}, { eventId: "evt-leave", entityId: openIssue.id, entityType: "issue" });
    const [again] = pending();
    harness.seed({ accessMembers: [member(ALICE, "suspended")] });
    await retryDue(harness.ctx, new Date(Date.parse(again!.nextAt) + 1000));
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(pending()).toEqual([]);

    // Back in the company, a failure, then she revokes the grant: the retry is refused unsent and not queued again.
    harness.seed({ accessMembers: [member(ALICE)] });
    fetchMock.mockResolvedValueOnce(new Response("down", { status: 503 }));
    await harness.emit("issue.updated", {}, { eventId: "evt-revoke-retry", entityId: openIssue.id, entityType: "issue" });
    const [third] = pending();
    harness.seed({ userSecrets: [secret(ALICE, "slack_token", "alice-token", false)] });
    await retryDue(harness.ctx, new Date(Date.parse(third!.nextAt) + 1000));
    expect(fetchMock).toHaveBeenCalledTimes(4);
    expect(pending()).toEqual([]);
    expect(log(ALICE)[0]).toMatchObject({ eventId: "evt-revoke-retry", attempt: 2, ok: false, retryAt: null });
  });

  it("refuses to save a body template that names a secret, and keeps what was saved", async () => {
    await save(ALICE, [slackWebhook()]);
    const result = await save(ALICE, [slackWebhook({ bodyTemplate: '{ "token": "{{ secrets.slack_token }}" }' })]);

    expect(result.saved).toBe(false);
    expect(result.errors).toEqual([expect.stringMatching(/template: .*secrets can't be used here/)]);
    const overview = await harness.getData<PersonalOverview>("personal.overview", {}, as(ALICE));
    expect(overview.webhooks).toEqual([slackWebhook()]);
  });

  it("filters on the person: assigned to me, and not my own action", async () => {
    const conditions = [
      { path: "issue.assigneeUserId", operator: "equals", value: "@owner.userId" },
      { path: "event.actorId", operator: "not_equals", value: "@owner.userId" },
    ];
    await save(ALICE, [slackWebhook({ conditions })]);
    await save(BOB, [slackWebhook({ conditions })]);

    await harness.emit("issue.updated", {}, { eventId: "evt-mine", entityId: openIssue.id, entityType: "issue", actorId: BOB });
    await harness.emit("issue.updated", {}, { eventId: "evt-own", entityId: openIssue.id, entityType: "issue", actorId: ALICE });

    // Only Alice holds the issue, and only Bob's change reaches her.
    expect(sent().map((request) => request.url)).toEqual(["https://hooks.example.com/alice"]);
    expect(log(ALICE).map((record) => record.eventId)).toEqual(["evt-mine"]);
  });

  it("shows and changes only the webhooks of the person the host names", async () => {
    await save(ALICE, [slackWebhook({ name: "alice's" })]);
    await save(BOB, [slackWebhook({ name: "bob's" })]);

    const alice = await harness.getData<PersonalOverview>("personal.overview", { userId: BOB }, as(ALICE));
    expect(alice.webhooks.map((webhook) => webhook.name)).toEqual(["alice's"]);
    expect(alice.events.every((type) => type.startsWith("issue."))).toBe(true);
    expect(alice.canManageCompanyWebhooks).toBe(false);
    // The host, not the page, says whether the person may change the plugin's settings, which shows the company webhooks.
    const admin = await harness.getData<PersonalOverview>("personal.overview", { canManagePluginSettings: false }, {
      actor: { type: "user", userId: ALICE, canManagePluginSettings: true }, companyId: COMPANY,
    });
    expect(admin.canManageCompanyWebhooks).toBe(true);
    expect(admin.webhooks.map((webhook) => webhook.name)).toEqual(["alice's"]);
    const spoofed = await harness.getData<PersonalOverview>("personal.overview", { canManagePluginSettings: true }, as(ALICE));
    expect(spoofed.canManageCompanyWebhooks).toBe(false);
    await expect(harness.getData("personal.overview", {}, { companyId: COMPANY })).rejects.toThrow(/signed-in person/);
    await expect(harness.performAction("personal.save", { webhooks: [] }, { actor: { type: "agent", agentId: "agent-1" }, companyId: COMPANY }))
      .rejects.toThrow(/signed-in person/);

    expect(await save(ALICE, [])).toEqual({ saved: true, errors: [] });
    await harness.emit("issue.updated", {}, { eventId: "evt-after", entityId: openIssue.id, entityType: "issue" });
    expect(sent().map((request) => request.url)).toEqual(["https://hooks.example.com/bob"]);
  });

  it("sends a test with the person's own secrets and records it without a retry", async () => {
    await save(ALICE, [slackWebhook()]);
    fetchMock.mockResolvedValueOnce(new Response("nope", { status: 500 }));

    const { record } = await harness.performAction<{ record: DeliveryRecord }>("personal.test", { name: "my slack" }, as(ALICE));

    expect(sent()[0]).toMatchObject({ url: "https://hooks.example.com/alice", authorization: "Bearer alice-token" });
    expect(record).toMatchObject({ ok: false, status: 500, retryAt: null });
    expect(pending()).toEqual([]);
  });
});
