import { describe, expect, it } from "vitest";
import { compileTemplate, parsePlaceholder, renderTemplate, TemplateError, valueAt } from "../src/template.js";

const context = {
  event: {
    eventId: "evt-1",
    eventType: "issue.updated",
    occurredAt: "2026-12-07T22:00:00.000Z",
    actorId: null,
    payload: { issueId: "iss-1", labels: ["a", "b"], count: 3, ready: true, nested: { deep: "x" } },
  },
  issue: { id: "iss-1", identifier: "HLA-1", title: 'Say "hi"', status: "in_review" },
  pr: { url: "https://bitbucket.org/zimbio/repo/pull-requests/829", id: "repo#829", status: "ready_for_review" },
  webhook: { name: "teams" },
};

const render = (template: string) => renderTemplate(compileTemplate(template), context);

describe("placeholders", () => {
  it("parses a path with dots and indexes, and a JSON fallback", () => {
    expect(parsePlaceholder(" event.payload.labels[1] ")).toMatchObject({ path: ["event", "payload", "labels", 1], hasFallback: false });
    expect(parsePlaceholder(' pr.url ?? "none" ')).toMatchObject({ path: ["pr", "url"], hasFallback: true, fallback: "none" });
    expect(parsePlaceholder("event.payload.count ?? 0")).toMatchObject({ fallback: 0 });
    expect(parsePlaceholder("issue ?? null")).toMatchObject({ hasFallback: true, fallback: null });
  });

  it("refuses a path outside the roots, a malformed path and a fallback that isn't JSON", () => {
    expect(() => parsePlaceholder("agent.token")).toThrow(/starts with event, change, issue, pr, webhook, owner/);
    expect(() => parsePlaceholder("event..payload")).toThrow(TemplateError);
    expect(() => parsePlaceholder("event.payload['x']")).toThrow(TemplateError);
    expect(() => parsePlaceholder("pr.url ?? none")).toThrow(/must be a JSON value/);
  });

  it("walks objects and arrays and stops at a missing step", () => {
    expect(valueAt(context, ["event", "payload", "nested", "deep"])).toBe("x");
    expect(valueAt(context, ["event", "payload", "labels", 0])).toBe("a");
    expect(valueAt(context, ["event", "payload", "missing", "x"])).toBeUndefined();
    expect(valueAt(context, ["event", "payload", "labels", "length"])).toBeUndefined();
  });
});

describe("compileTemplate", () => {
  it("refuses a template that isn't JSON, naming the problem", () => {
    expect(() => compileTemplate('{ "a": {{ event.eventType }} }')).toThrow(/isn't valid JSON/);
  });

  it("refuses a placeholder in an object key", () => {
    expect(() => compileTemplate('{ "{{ event.eventType }}": 1 }')).toThrow(/placeholders belong in values only/);
  });

  it("lists the roots a template reads", () => {
    const compiled = compileTemplate('{ "a": "{{ pr.url }}", "b": ["{{ event.eventId }}"] }');
    expect([...compiled.roots].sort()).toEqual(["event", "pr"]);
    expect(compiled.placeholders).toHaveLength(2);
  });
});

describe("renderTemplate", () => {
  it("keeps the type of a value that is only a placeholder", () => {
    expect(render(`{
      "issue": "{{ issue }}",
      "labels": "{{ event.payload.labels }}",
      "count": "{{ event.payload.count }}",
      "ready": "{{ event.payload.ready }}",
      "actor": "{{ event.actorId }}",
      "missing": "{{ event.payload.nope }}"
    }`)).toEqual({
      issue: context.issue,
      labels: ["a", "b"],
      count: 3,
      ready: true,
      actor: null,
      missing: null,
    });
  });

  it("inserts values into text, objects as JSON and missing values as empty", () => {
    expect(render(`{
      "text": "{{ event.eventType }} on {{ issue.identifier }} ({{ event.payload.count }}): {{ pr.url }}",
      "json": "labels={{ event.payload.labels }}",
      "empty": "[{{ event.payload.nope }}]"
    }`)).toEqual({
      text: "issue.updated on HLA-1 (3): https://bitbucket.org/zimbio/repo/pull-requests/829",
      json: 'labels=["a","b"]',
      empty: "[]",
    });
  });

  it("uses the fallback for a missing or null value, as a value or as text", () => {
    expect(render(`{
      "who": "{{ event.actorId ?? \\"system\\" }}",
      "n": "{{ event.payload.nope ?? 0 }}",
      "text": "by {{ event.actorId ?? \\"system\\" }}",
      "kept": "{{ issue.status ?? \\"unknown\\" }}"
    }`)).toEqual({ who: "system", n: 0, text: "by system", kept: "in_review" });
  });

  it("gives a null issue or pull request a null value and empty text", () => {
    const compiled = compileTemplate('{ "pr": "{{ pr }}", "url": "{{ pr.url }}", "line": "PR: {{ pr.url ?? \\"none\\" }}" }');
    expect(renderTemplate(compiled, { ...context, pr: null })).toEqual({ pr: null, url: null, line: "PR: none" });
  });

  it("produces valid JSON whatever the values hold", () => {
    const body = JSON.stringify(render('{ "title": "Title: {{ issue.title }}", "raw": "{{ issue.title }}" }'));
    expect(JSON.parse(body)).toEqual({ title: 'Title: Say "hi"', raw: 'Say "hi"' });
  });

  it("copies keys and non-string values as written", () => {
    expect(render('{ "static": 1, "flag": false, "list": [1, "{{ webhook.name }}"], "obj": { "k": null } }'))
      .toEqual({ static: 1, flag: false, list: [1, "teams"], obj: { k: null } });
  });
});

describe("secrets in a body", () => {
  it("refuses secrets.* anywhere in a body template, a slot key with a dash included", () => {
    expect(() => compileTemplate('{ "token": "{{ secrets.slack_token }}" }')).toThrow(/secrets can't be used here/);
    expect(() => compileTemplate('{ "text": "key {{ secrets.ntfy-token }}" }')).toThrow(/secrets can't be used here/);
    expect(() => compileTemplate('{ "who": "{{ owner.userId }}" }')).not.toThrow();
  });
});
