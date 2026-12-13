import { describe, expect, it } from "vitest";
import { allHold, holds, parseCondition } from "../src/conditions.js";
import { readWebhooks } from "../src/config.js";

const context = {
  event: {
    eventType: "issue.updated",
    payload: { status: "in_review", changes: { status: { from: "in_progress", to: "in_review" } }, count: 2, bodySnippet: "Ready for review: PR #829 https://x at abc" },
  },
  change: { labelsAdded: ["agent-approved"] },
  issue: { identifier: "HLA-1", labels: ["pr-open", "ci-green", "agent-approved"] },
  pr: null,
  webhook: { name: "reviews" },
};
const cond = (path: string, operator: string, value?: unknown) => parseCondition({ path, operator, value }, "condition");

describe("conditions", () => {
  it("compares values as text with each operator", () => {
    expect(holds(cond("event.payload.changes.status.to", "equals", "in_review"), context)).toBe(true);
    expect(holds(cond("event.payload.changes.status.to", "not_equals", "in_review"), context)).toBe(false);
    expect(holds(cond("event.payload.count", "equals", "2"), context)).toBe(true);
    expect(holds(cond("event.payload.bodySnippet", "starts_with", "Ready for review: PR #"), context)).toBe(true);
    expect(holds(cond("event.payload.changes", "contains", '"to":"in_review"'), context)).toBe(true);
    expect(holds(cond("issue.identifier", "exists"), context)).toBe(true);
    expect(holds(cond("pr.url", "not_exists"), context)).toBe(true);
    expect(holds(cond("pr.url", "exists"), context)).toBe(false);
  });

  it("tests a list's items with includes, matching a whole item only", () => {
    expect(holds(cond("change.labelsAdded", "includes", "agent-approved"), context)).toBe(true);
    expect(holds(cond("issue.labels", "includes", "ci-green"), context)).toBe(true);
    expect(holds(cond("issue.labels", "includes", "approved"), context)).toBe(false);
    expect(holds(cond("issue.identifier", "includes", "HLA-1"), context)).toBe(false);
    expect(holds(cond("pr.labels", "includes", "x"), context)).toBe(false);
  });

  it("reads a missing value as empty text", () => {
    expect(holds(cond("event.payload.changes.priority.to", "equals", ""), context)).toBe(true);
    expect(holds(cond("event.payload.changes.priority.to", "not_equals", "high"), context)).toBe(true);
  });

  it("holds when every condition does, and with none", () => {
    expect(allHold([], context)).toBe(true);
    expect(allHold([cond("event.eventType", "equals", "issue.updated"), cond("webhook.name", "equals", "reviews")], context)).toBe(true);
    expect(allHold([cond("event.eventType", "equals", "issue.updated"), cond("webhook.name", "equals", "other")], context)).toBe(false);
  });

  it("refuses a bad path, an unknown operator and a starts_with or contains without a value", () => {
    expect(() => cond("agent.x", "equals", "y")).toThrow(/starts with event, change, issue, pr, webhook, owner/);
    expect(() => cond("secrets.x", "equals", "y")).toThrow(/secrets can't be used here/);
    expect(() => cond("event.eventType", "matches", "y")).toThrow(/operator must be one of/);
    expect(() => cond("event.eventType", "starts_with", "")).toThrow(/needs a value for starts_with/);
    expect(() => cond("change.labelsAdded", "includes", "")).toThrow(/needs a value for includes/);
    expect(() => parseCondition({ operator: "exists" }, "condition 2")).toThrow(/condition 2 needs a path/);
  });

  it("lists a webhook's condition problems with the webhook's name", () => {
    const { webhooks, errors } = readWebhooks({ webhooks: [{
      name: "reviews", url: "https://example.com/h", events: ["issue.updated"], bodyTemplate: "{}",
      conditions: [{ path: "event.payload.changes.status.to", operator: "equals", value: "in_review" }, { path: "event.x", operator: "nope" }],
    }] });
    expect(webhooks).toEqual([]);
    expect(errors).toEqual(['webhook "reviews" condition 2 operator must be one of equals, not_equals, starts_with, contains, includes, exists, not_exists']);
  });
});

describe("conditions naming a path with @", () => {
  const mine = { ...context, issue: { ...context.issue, assigneeUserId: "user-a" }, owner: { userId: "user-a" } };
  const theirs = { ...mine, owner: { userId: "user-b" } };
  const companyWide = { ...mine, owner: null };

  it("compares with the value at the path: assigned to me", () => {
    const assignedToMe = cond("issue.assigneeUserId", "equals", "@owner.userId");
    expect(assignedToMe.valuePath).toEqual(["owner", "userId"]);
    expect(holds(assignedToMe, mine)).toBe(true);
    expect(holds(assignedToMe, theirs)).toBe(false);
  });

  it("matches nothing when the path is missing, so a company webhook's @owner never matches", () => {
    expect(holds(cond("issue.assigneeUserId", "equals", "@owner.userId"), companyWide)).toBe(false);
    expect(holds(cond("issue.assigneeUserId", "contains", "@owner.userId"), companyWide)).toBe(false);
    expect(holds(cond("event.actorId", "not_equals", "@owner.userId"), companyWide)).toBe(true);
  });

  it("keeps any other value starting with @ as text, and refuses @secrets", () => {
    expect(cond("event.payload.bodySnippet", "contains", "@channel").valuePath).toBeNull();
    expect(() => cond("event.actorId", "equals", "@secrets.token")).toThrow(/secrets can't be used here/);
  });
});
