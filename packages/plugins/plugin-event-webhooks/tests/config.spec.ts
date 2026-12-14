import { describe, expect, it } from "vitest";
import { PERSONAL_EVENT_TYPES, PERSONAL_WEBHOOK_LIMIT, readPersonalWebhooks, readWebhooks } from "../src/config.js";

const valid = {
  name: "teams",
  url: "https://example.com/hook",
  events: ["issue.created", "agent.run.finished"],
  bodyTemplate: '{ "text": "{{ event.eventType }}" }',
};

describe("readWebhooks", () => {
  it("reads a valid webhook, enabled by default, with its template compiled", () => {
    const { webhooks, errors } = readWebhooks({ webhooks: [valid] });
    expect(errors).toEqual([]);
    expect(webhooks).toHaveLength(1);
    expect(webhooks[0]).toMatchObject({ name: "teams", enabled: true, headers: [], authToken: null, signingSecret: null });
    expect(webhooks[0]!.template.roots.has("event")).toBe(true);
  });

  it("treats a missing webhooks list as none", () => {
    expect(readWebhooks({})).toEqual({ webhooks: [], errors: [] });
  });

  it("leaves out a webhook with problems and names each problem", () => {
    const { webhooks, errors } = readWebhooks({
      webhooks: [
        valid,
        { ...valid, url: "ftp://example.com" },
        { ...valid, name: "teams" },
        { ...valid, name: "bad-events", events: ["issue.created", "nope.event"] },
        { ...valid, name: "bad-template", bodyTemplate: '{ "a": "{{ secrets.x }}" }' },
        { ...valid, name: "no-events", events: [] },
      ],
    });
    expect(webhooks.map((w) => w.name)).toEqual(["teams"]);
    expect(errors).toEqual(expect.arrayContaining([
      'webhook "teams" url must be http or https, not ftp:',
      'webhook "teams" has the same name as another webhook',
      'webhook "bad-events" "nope.event" isn\'t a Paperclip event type',
      expect.stringMatching(/^webhook "bad-template" template: .*secrets can't be used here/),
      'webhook "no-events" needs at least one event',
    ]));
  });

  it("keeps the plugin's own headers its own and accepts secrets only as secret refs", () => {
    const { errors } = readWebhooks({
      webhooks: [{
        ...valid,
        headers: [{ name: "X-Paperclip-Signature", value: "x" }, { name: "Authorization", value: "Basic y" }, { name: "bad name", value: "z" }],
        authToken: { type: "secret_ref", secretId: "sec-1" },
        signingSecret: "plain-text-secret",
      }],
    });
    expect(errors).toEqual(expect.arrayContaining([
      'webhook "teams" header X-Paperclip-Signature is set by the plugin itself',
      'webhook "teams" header name "bad name" isn\'t valid',
      'webhook "teams" has both an authToken and an Authorization header',
      'webhook "teams" signingSecret must be a secret chosen with the secret picker',
    ]));
  });

  it("reads custom headers and secret refs", () => {
    const { webhooks, errors } = readWebhooks({
      webhooks: [{ ...valid, enabled: false, headers: [{ name: "X-Team", value: "hl7" }], signingSecret: { type: "secret_ref", secretId: "sec-2" } }],
    });
    expect(errors).toEqual([]);
    expect(webhooks[0]).toMatchObject({
      enabled: false, headers: [{ name: "X-Team", value: "hl7" }], signingSecret: { kind: "company", ref: { secretId: "sec-2" } }, owner: null,
    });
  });
});

describe("readPersonalWebhooks", () => {
  const personal = (overrides: Record<string, unknown> = {}) => ({
    name: "mine", url: "{{ secrets.slack_webhook_url }}", events: ["issue.updated"], bodyTemplate: '{ "text": "{{ issue.title }}" }',
    ...overrides,
  });

  it("reads a personal webhook whose URL, header, bearer token and signing secret name the owner's secrets", () => {
    const { webhooks, errors } = readPersonalWebhooks([personal({
      headers: [{ name: "X-Topic", value: "topic-{{ secrets.ntfy-topic }}" }],
      authToken: "{{ secrets.ntfy_token }}",
      signingSecret: " {{ secrets.signing.key }} ",
    })], "user-a");
    expect(errors).toEqual([]);
    expect(webhooks[0]).toMatchObject({
      owner: "user-a", url: "{{ secrets.slack_webhook_url }}",
      authToken: { kind: "personal", key: "ntfy_token" }, signingSecret: { kind: "personal", key: "signing.key" },
    });
  });

  it("refuses a secret in the body, a plain-text token, a non-issue event and a stray placeholder", () => {
    const { webhooks, errors } = readPersonalWebhooks([
      personal({ name: "body", bodyTemplate: '{ "token": "{{ secrets.slack_webhook_url }}" }' }),
      personal({ name: "token", authToken: "xoxb-typed-in" }),
      personal({ name: "events", events: ["issue.updated", "agent.run.finished"] }),
      personal({ name: "url", url: "https://hooks.example.com/{{ issue.id }}" }),
      personal({ name: "plain", url: "hooks.example.com/{{ secrets.path }}" }),
    ], "user-a");
    expect(webhooks).toEqual([]);
    expect(errors).toEqual([
      expect.stringMatching(/^webhook "body" template: .*secrets can't be used here/),
      'webhook "token" authToken must be a single {{ secrets.<key> }}: a token typed in would be stored unencrypted',
      'webhook "events" "agent.run.finished" isn\'t an issue event; a personal webhook receives issue events only',
      'webhook "url" url can hold only {{ secrets.<key> }} placeholders',
      'webhook "plain" url must start with http:// or https://, or be a single {{ secrets.<key> }}',
    ]);
  });

  it("accepts issue events only, and at most the limit", () => {
    expect(PERSONAL_EVENT_TYPES.length).toBeGreaterThan(0);
    expect(PERSONAL_EVENT_TYPES.every((type) => type.startsWith("issue."))).toBe(true);
    const many = Array.from({ length: PERSONAL_WEBHOOK_LIMIT + 1 }, (_, i) => personal({ name: `hook-${i}` }));
    const { webhooks, errors } = readPersonalWebhooks(many, "user-a");
    expect(webhooks).toHaveLength(PERSONAL_WEBHOOK_LIMIT);
    expect(errors).toEqual([`a person can have at most ${PERSONAL_WEBHOOK_LIMIT} webhooks; remove 1`]);
  });

  it("keeps company webhooks to company secrets: a typed-in token is refused there too", () => {
    const { errors } = readWebhooks({ webhooks: [{ ...personal(), url: "https://hooks.example.com/x", authToken: "{{ secrets.ntfy_token }}" }] });
    expect(errors).toEqual(['webhook "mine" authToken must be a secret chosen with the secret picker']);
  });
});
