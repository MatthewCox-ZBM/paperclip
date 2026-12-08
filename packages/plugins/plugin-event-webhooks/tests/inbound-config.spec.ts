import { describe, expect, it } from "vitest";
import { readInbound } from "../src/inbound-config.js";
import { INBOUND_ID_PATTERN, newInboundId, withInboundIds } from "../src/settings.js";

const ID = "0123456789abcdef0123456789abcdef";
const secret = (secretId: string) => ({ type: "secret_ref", secretId });

function hook(overrides: Record<string, unknown> = {}) {
  return { id: ID, name: "deploy", shell: "bash", script: "echo hi", ...overrides };
}

describe("readInbound", () => {
  it("reads a webhook with defaults, its variables and where its secrets sit in the settings", () => {
    const { baseUrl, webhooks, errors } = readInbound({
      inboundBaseUrl: "https://hooks.example.com/",
      inboundWebhooks: [hook({ env: [{ name: "REGION", value: "eu" }, { name: "TOKEN", secret: secret("s1") }], requestSigningSecret: secret("s2") })],
    });
    expect(errors).toEqual([]);
    expect(baseUrl).toBe("https://hooks.example.com");
    expect(webhooks).toEqual([{
      id: ID, name: "deploy", enabled: true, shell: "bash", script: "echo hi", timeoutSeconds: 60, urlVersion: 1,
      env: [
        { name: "REGION", value: "eu", secret: null, secretPath: "inboundWebhooks.0.env.0.secret" },
        { name: "TOKEN", value: null, secret: secret("s1"), secretPath: "inboundWebhooks.0.env.1.secret" },
      ],
      requestSigningSecret: secret("s2"),
      requestSigningSecretPath: "inboundWebhooks.0.requestSigningSecret",
    }]);
  });

  it("leaves out a webhook with problems and names each problem", () => {
    const { webhooks, errors } = readInbound({
      inboundBaseUrl: "ftp://hooks.example.com",
      inboundWebhooks: [
        hook({ env: [{ name: "PC_HOOK", value: "x" }, { name: "A", value: "1", secret: secret("s") }, { name: "9X", value: "" }] }),
        hook({ name: "two", shell: "zsh", script: " ", timeoutSeconds: 901, urlVersion: 0 }),
        hook({ name: "three", id: "" }),
      ],
    });
    expect(webhooks).toEqual([]);
    expect(errors).toEqual([
      "inboundBaseUrl must be http or https, not ftp:",
      'inbound webhook "deploy" environment variable PC_HOOK: names starting PC_ are set by the plugin',
      'inbound webhook "deploy" environment variable A has both a value and a secret',
      'inbound webhook "deploy" environment variable name "9X" isn\'t valid (letters, digits and _, not starting with a digit)',
      'inbound webhook "two" has the same id as another inbound webhook',
      'inbound webhook "two" shell must be one of bash, pwsh',
      'inbound webhook "two" needs a script',
      'inbound webhook "two" timeoutSeconds must be a whole number from 1 to 900',
      'inbound webhook "two" urlVersion must be a whole number of 1 or more',
      'inbound webhook "three" has no id: save it from the plugin\'s settings page, which fills one in',
    ]);
  });

  it("has no base URL when none is set, and no webhooks without settings", () => {
    expect(readInbound({})).toEqual({ baseUrl: null, webhooks: [], errors: [] });
  });
});

describe("withInboundIds", () => {
  it("gives each inbound webhook without a valid id a new random one and keeps the rest of the settings", () => {
    const config = withInboundIds({ webhooks: [{ name: "out" }], inboundWebhooks: [hook(), hook({ id: "" }), hook({ id: undefined })] });
    const [kept, filled, added] = config.inboundWebhooks as Array<{ id: string }>;
    expect(config.webhooks).toEqual([{ name: "out" }]);
    expect(kept.id).toBe(ID);
    expect(filled.id).toMatch(new RegExp(INBOUND_ID_PATTERN));
    expect(added.id).toMatch(new RegExp(INBOUND_ID_PATTERN));
    expect(filled.id).not.toBe(added.id);
  });

  it("makes 128-bit hex ids", () => {
    expect(newInboundId()).toMatch(/^[a-f0-9]{32}$/);
  });
});
