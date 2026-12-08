import { describe, expect, it } from "vitest";
import { readWebhooks } from "../src/config.js";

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
      expect.stringMatching(/^webhook "bad-template" template: .*starts with event, change, issue, pr, webhook/),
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
    expect(webhooks[0]).toMatchObject({ enabled: false, headers: [{ name: "X-Team", value: "hl7" }], signingSecret: { secretId: "sec-2" } });
  });
});
