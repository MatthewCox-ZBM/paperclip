import Ajv, { type ErrorObject } from "ajv";
import addFormats from "ajv-formats";
import { describe, expect, it } from "vitest";
import manifest from "../src/manifest.js";

/**
 * The host validates a settings save against instanceConfigSchema with this setup (server
 * plugin-config-validator.ts, validateInstanceConfig): Ajv with allErrors, ajv-formats, and a "secret-ref" format.
 * A schema it can't compile, such as one with an unknown format, fails every save with a 500.
 */
function hostValidator() {
  // CommonJS default exports, unwrapped as the host does.
  const AjvCtor = ((Ajv as unknown as { default?: typeof Ajv }).default ?? Ajv) as unknown as new (options: object) => InstanceType<typeof Ajv.default>;
  const applyFormats = ((addFormats as unknown as { default?: unknown }).default ?? addFormats) as (ajv: unknown) => void;
  const ajv = new AjvCtor({ allErrors: true });
  applyFormats(ajv);
  ajv.addFormat("secret-ref", { validate: () => true });
  return ajv.compile(manifest.instanceConfigSchema!);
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

  it("shows the body template as a multi-line box", () => {
    // The settings form shows a string as multi-line when its maxLength is over 200 (JsonSchemaForm TEXTAREA_THRESHOLD).
    const items = (manifest.instanceConfigSchema as any).properties.webhooks.items;
    expect(items.properties.bodyTemplate.maxLength).toBeGreaterThan(200);
    expect(items.properties.bodyTemplate.format).toBeUndefined();
  });
});
