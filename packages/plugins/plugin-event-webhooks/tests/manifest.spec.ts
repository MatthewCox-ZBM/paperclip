import Ajv, { type ErrorObject } from "ajv";
import addFormats from "ajv-formats";
import { describe, expect, it } from "vitest";
import manifest from "../src/manifest.js";

/**
 * The host validates a settings save against instanceConfigSchema with this setup (server
 * plugin-config-validator.ts, validateInstanceConfig): Ajv with allErrors, ajv-formats, and a "secret-ref" format.
 * A schema it can't compile, such as one with an unknown format, fails every save with a 500. Before validating, the
 * host replaces each secret the form saved ({ type: "secret_ref", secretId }) with its id (secretRefsAsIds).
 */
function secretsAsIds(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(secretsAsIds);
  if (!value || typeof value !== "object") return value;
  const record = value as Record<string, unknown>;
  if (record.type === "secret_ref" && typeof record.secretId === "string") return record.secretId;
  return Object.fromEntries(Object.entries(record).map(([key, child]) => [key, secretsAsIds(child)]));
}

function hostValidator() {
  // CommonJS default exports, unwrapped as the host does.
  const AjvCtor = ((Ajv as unknown as { default?: typeof Ajv }).default ?? Ajv) as unknown as new (options: object) => InstanceType<typeof Ajv.default>;
  const applyFormats = ((addFormats as unknown as { default?: unknown }).default ?? addFormats) as (ajv: unknown) => void;
  const ajv = new AjvCtor({ allErrors: true });
  applyFormats(ajv);
  ajv.addFormat("secret-ref", { validate: () => true });
  const validate = ajv.compile(manifest.instanceConfigSchema!);
  const check = (config: unknown) => validate(secretsAsIds(config));
  return Object.defineProperty(check, "errors", { get: () => validate.errors }) as typeof check & { errors: typeof validate.errors };
}

const webhook = {
  name: "slack",
  enabled: true,
  url: "https://hooks.example.com/paperclip",
  events: ["issue.updated"],
  conditions: [{ path: "event.payload.changes.status.to", operator: "equals", value: "in_review" }],
  headers: [],
  bodyTemplate: '{ "text": "{{ event.eventType }}" }',
};

describe("settings schema", () => {
  it("compiles with the host's settings validator", () => {
    expect(hostValidator).not.toThrow();
  });

  it("accepts a webhook as the settings form sends it", () => {
    const validate = hostValidator();
    expect(validate({ webhooks: [webhook] }), JSON.stringify(validate.errors)).toBe(true);
  });

  it("refuses an event left blank, which the form sends as null", () => {
    const validate = hostValidator();
    expect(validate({ webhooks: [{ ...webhook, events: [null] }] })).toBe(false);
    expect(validate.errors?.map((e: ErrorObject) => e.instancePath)).toContain("/webhooks/0/events/0");
  });

  it("accepts an inbound webhook as the settings page saves it, and refuses one without an id", () => {
    const validate = hostValidator();
    const inbound = {
      id: "0123456789abcdef0123456789abcdef", name: "deploy", enabled: true, shell: "pwsh", script: "Write-Output hi",
      timeoutSeconds: 60, urlVersion: 1,
      env: [{ name: "REGION", value: "eu" }, { name: "TOKEN", secret: { type: "secret_ref", secretId: "11111111-1111-4111-8111-111111111111" } }],
    };
    expect(validate({ inboundBaseUrl: "https://hooks.example.com", inboundWebhooks: [inbound] }), JSON.stringify(validate.errors)).toBe(true);
    expect(validate({ inboundWebhooks: [{ ...inbound, id: "" }] })).toBe(false);
    expect(validate.errors?.map((e: ErrorObject) => e.instancePath)).toContain("/inboundWebhooks/0/id");
  });

  it("shows the inbound script as a multi-line box and its id read-only", () => {
    const items = (manifest.instanceConfigSchema as any).properties.inboundWebhooks.items;
    expect(items.properties.script.maxLength).toBeGreaterThan(200);
    expect(items.properties.id.readOnly).toBe(true);
  });

  it("shows the body template as a multi-line box", () => {
    // The settings form shows a string as multi-line when its maxLength is over 200 (JsonSchemaForm TEXTAREA_THRESHOLD).
    const items = (manifest.instanceConfigSchema as any).properties.webhooks.items;
    expect(items.properties.bodyTemplate.maxLength).toBeGreaterThan(200);
    expect(items.properties.bodyTemplate.format).toBeUndefined();
  });
});
