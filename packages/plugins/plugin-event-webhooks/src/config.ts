import { PLUGIN_EVENT_TYPES } from "@paperclipai/plugin-sdk";
import { parseCondition, type Condition } from "./conditions.js";
import { compileTemplate, TemplateError, type CompiledTemplate } from "./template.js";

/** A Paperclip secret chosen with the settings page's secret picker. */
export interface SecretRef {
  type: "secret_ref";
  secretId: string;
  version?: number | "latest";
}

export interface WebhookHeader {
  name: string;
  value: string;
}

export interface Webhook {
  name: string;
  enabled: boolean;
  url: string;
  /** Core event types (`issue.created`, `agent.run.finished`, ...). */
  events: string[];
  /** All must hold for an event to be posted; none means every listed event is. */
  conditions: Condition[];
  headers: WebhookHeader[];
  /** Sent as `Authorization: Bearer <secret>`. */
  authToken: SecretRef | null;
  /** Signs the body: `X-Paperclip-Signature: sha256=<hex HMAC-SHA256 of the body>`. */
  signingSecret: SecretRef | null;
  bodyTemplate: string;
  template: CompiledTemplate;
}

export interface ReadWebhooks {
  /** The webhooks that passed every check; enabled or not. */
  webhooks: Webhook[];
  /** One message per problem, naming the webhook. */
  errors: string[];
}

const CORE_EVENTS = new Set<string>(PLUGIN_EVENT_TYPES);
const HEADER_NAME = /^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/;
/** Headers the plugin sets itself, which a webhook's own headers can't replace. */
const RESERVED_HEADERS = new Set(["content-type", "content-length", "host", "x-paperclip-event-id", "x-paperclip-event-type", "x-paperclip-signature"]);

/** A secret-ref setting: the ref, null when unset, or "invalid" for any other value. */
export function asSecretRef(value: unknown): SecretRef | null | "invalid" {
  if (value === undefined || value === null || value === "") return null;
  if (typeof value === "object" && (value as Record<string, unknown>).type === "secret_ref"
      && typeof (value as Record<string, unknown>).secretId === "string") {
    return value as SecretRef;
  }
  return "invalid";
}

/** Read and check `config.webhooks`. A webhook with any problem is left out and its problems listed. */
export function readWebhooks(config: Record<string, unknown>): ReadWebhooks {
  const errors: string[] = [];
  const webhooks: Webhook[] = [];
  const raw = config.webhooks ?? [];
  if (!Array.isArray(raw)) return { webhooks, errors: ["webhooks must be a list"] };
  const names = new Set<string>();
  raw.forEach((entry, index) => {
    const label = `webhook ${index + 1}`;
    if (!entry || typeof entry !== "object") {
      errors.push(`${label}: not an object`);
      return;
    }
    const item = entry as Record<string, unknown>;
    const problems: string[] = [];
    const name = typeof item.name === "string" ? item.name.trim() : "";
    const who = name ? `webhook "${name}"` : label;
    if (!name) problems.push("needs a name");
    else if (names.has(name)) problems.push("has the same name as another webhook");
    names.add(name);

    const url = typeof item.url === "string" ? item.url.trim() : "";
    try {
      const parsed = new URL(url);
      if (parsed.protocol !== "https:" && parsed.protocol !== "http:") problems.push(`url must be http or https, not ${parsed.protocol}`);
    } catch {
      problems.push(url ? `url "${url}" isn't a URL` : "needs a url");
    }

    const events = Array.isArray(item.events) ? item.events.filter((e): e is string => typeof e === "string") : [];
    if (events.length === 0) problems.push("needs at least one event");
    for (const event of events) {
      if (!CORE_EVENTS.has(event)) problems.push(`"${event}" isn't a Paperclip event type`);
    }

    const conditions: Condition[] = [];
    (Array.isArray(item.conditions) ? item.conditions : []).forEach((raw, i) => {
      try {
        conditions.push(parseCondition(raw, `condition ${i + 1}`));
      } catch (error) {
        problems.push((error as Error).message);
      }
    });

    const headers: WebhookHeader[] = [];
    for (const header of Array.isArray(item.headers) ? item.headers : []) {
      const h = (header ?? {}) as Record<string, unknown>;
      const headerName = typeof h.name === "string" ? h.name.trim() : "";
      if (!HEADER_NAME.test(headerName)) problems.push(`header name "${headerName}" isn't valid`);
      else if (RESERVED_HEADERS.has(headerName.toLowerCase())) problems.push(`header ${headerName} is set by the plugin itself`);
      else headers.push({ name: headerName, value: typeof h.value === "string" ? h.value : String(h.value ?? "") });
    }

    const authToken = asSecretRef(item.authToken);
    if (authToken === "invalid") problems.push("authToken must be a secret chosen with the secret picker");
    if (authToken && headers.some((h) => h.name.toLowerCase() === "authorization")) problems.push("has both an authToken and an Authorization header");
    const signingSecret = asSecretRef(item.signingSecret);
    if (signingSecret === "invalid") problems.push("signingSecret must be a secret chosen with the secret picker");

    const bodyTemplate = typeof item.bodyTemplate === "string" ? item.bodyTemplate : "";
    let template: CompiledTemplate | null = null;
    if (!bodyTemplate.trim()) problems.push("needs a body template");
    else {
      try {
        template = compileTemplate(bodyTemplate);
      } catch (error) {
        problems.push(error instanceof TemplateError ? `template: ${error.message}` : `template: ${String(error)}`);
      }
    }

    if (problems.length) {
      errors.push(...problems.map((p) => `${who} ${p}`));
      return;
    }
    webhooks.push({
      name, enabled: item.enabled !== false, url, events, conditions, headers,
      authToken: authToken as SecretRef | null, signingSecret: signingSecret as SecretRef | null,
      bodyTemplate, template: template!,
    });
  });
  return { webhooks, errors };
}
