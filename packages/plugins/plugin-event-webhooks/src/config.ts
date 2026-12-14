import { PLUGIN_EVENT_TYPES } from "@paperclipai/plugin-sdk";
import { parseCondition, type Condition } from "./conditions.js";
import { onlySecretKey, secretTextProblem } from "./secret-text.js";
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

/**
 * Where a webhook's bearer token or signing secret comes from: a company secret chosen with the settings page's secret
 * picker, or the owner's own value of one of the company's personal secret slots (a personal webhook's
 * `{{ secrets.<key> }}`).
 */
export type SecretSource = { kind: "company"; ref: SecretRef } | { kind: "personal"; key: string };

export interface Webhook {
  name: string;
  enabled: boolean;
  /** A personal webhook's URL may hold `{{ secrets.<key> }}`, filled in at each send. */
  url: string;
  /** Core event types (`issue.created`, `agent.run.finished`, ...). */
  events: string[];
  /** All must hold for an event to be posted; none means every listed event is. */
  conditions: Condition[];
  /** A personal webhook's header values may hold `{{ secrets.<key> }}`. */
  headers: WebhookHeader[];
  /** Sent as `Authorization: Bearer <secret>`. */
  authToken: SecretSource | null;
  /** Signs the body: `X-Paperclip-Signature: sha256=<hex HMAC-SHA256 of the body>`. */
  signingSecret: SecretSource | null;
  bodyTemplate: string;
  template: CompiledTemplate;
  /**
   * The user id of the person a personal webhook belongs to: their secrets fill it in, and it receives an issue's
   * events only while they can read the issue. Null for a company webhook.
   */
  owner: string | null;
}

export interface ReadWebhooks {
  /** The webhooks that passed every check; enabled or not. */
  webhooks: Webhook[];
  /** One message per problem, naming the webhook. */
  errors: string[];
}

/** The most personal webhooks one person can have in one company. */
export const PERSONAL_WEBHOOK_LIMIT = 10;
/** The events a personal webhook can receive: issue events, each sent only when its owner can read the issue. */
export const PERSONAL_EVENT_TYPES: readonly string[] = PLUGIN_EVENT_TYPES.filter((type) => type.startsWith("issue."));

const CORE_EVENTS = new Set<string>(PLUGIN_EVENT_TYPES);
const PERSONAL_EVENTS = new Set<string>(PERSONAL_EVENT_TYPES);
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

/** A URL setting's problem, or null: http or https only. */
function urlProblem(url: string): string | null {
  try {
    const parsed = new URL(url);
    return parsed.protocol === "https:" || parsed.protocol === "http:" ? null : `url must be http or https, not ${parsed.protocol}`;
  } catch {
    return url ? `url "${url}" isn't a URL` : "needs a url";
  }
}

/**
 * A personal webhook's URL: a URL, one `{{ secrets.<key> }}` holding the whole URL, or an http(s) URL with secrets in
 * it (`https://ntfy.sh/{{ secrets.ntfy_topic }}`). A URL holding a secret is checked again once it is filled in.
 */
function personalUrlProblem(url: string): string | null {
  const placeholders = secretTextProblem(url);
  if (placeholders) return `url ${placeholders}`;
  if (!url.includes("{{")) return urlProblem(url);
  if (onlySecretKey(url) || /^https?:\/\//i.test(url)) return null;
  return "url must start with http:// or https://, or be a single {{ secrets.<key> }}";
}

/** A personal bearer token or signing secret: empty, or exactly one `{{ secrets.<key> }}`, never plain text. */
function personalSecret(value: unknown, field: string, problems: string[]): SecretSource | null {
  const text = typeof value === "string" ? value.trim() : "";
  if (!text) return null;
  const key = onlySecretKey(text);
  if (key) return { kind: "personal", key };
  problems.push(`${field} must be a single {{ secrets.<key> }}: a token typed in would be stored unencrypted`);
  return null;
}

/** A company webhook's bearer token or signing secret: a secret chosen with the picker. */
function companySecret(value: unknown, field: string, problems: string[]): SecretSource | null {
  const ref = asSecretRef(value);
  if (ref === "invalid") {
    problems.push(`${field} must be a secret chosen with the secret picker`);
    return null;
  }
  return ref ? { kind: "company", ref } : null;
}

/**
 * Check one configured webhook. Problems are added to `problems`; the webhook is returned only when there are none.
 * `owner` is set for a personal webhook, whose events, secrets and URL follow the personal rules.
 */
function checkWebhook(item: Record<string, unknown>, names: Set<string>, owner: string | null, problems: string[]): Webhook | null {
  const before = problems.length;
  const name = typeof item.name === "string" ? item.name.trim() : "";
  if (!name) problems.push("needs a name");
  else if (names.has(name)) problems.push("has the same name as another webhook");
  names.add(name);

  const url = typeof item.url === "string" ? item.url.trim() : "";
  const badUrl = owner ? personalUrlProblem(url) : urlProblem(url);
  if (badUrl) problems.push(badUrl);

  const events = Array.isArray(item.events) ? item.events.filter((e): e is string => typeof e === "string") : [];
  if (events.length === 0) problems.push("needs at least one event");
  for (const event of events) {
    if (!CORE_EVENTS.has(event)) problems.push(`"${event}" isn't a Paperclip event type`);
    else if (owner && !PERSONAL_EVENTS.has(event)) problems.push(`"${event}" isn't an issue event; a personal webhook receives issue events only`);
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
    const value = typeof h.value === "string" ? h.value : String(h.value ?? "");
    const badValue = owner ? secretTextProblem(value) : null;
    if (!HEADER_NAME.test(headerName)) problems.push(`header name "${headerName}" isn't valid`);
    else if (RESERVED_HEADERS.has(headerName.toLowerCase())) problems.push(`header ${headerName} is set by the plugin itself`);
    else if (badValue) problems.push(`header ${headerName} ${badValue}`);
    else headers.push({ name: headerName, value });
  }

  const readSecret = owner ? personalSecret : companySecret;
  const authToken = readSecret(item.authToken, "authToken", problems);
  if (authToken && headers.some((h) => h.name.toLowerCase() === "authorization")) problems.push("has both an authToken and an Authorization header");
  const signingSecret = readSecret(item.signingSecret, "signingSecret", problems);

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

  if (problems.length > before) return null;
  return {
    name, enabled: item.enabled !== false, url, events, conditions, headers, authToken, signingSecret,
    bodyTemplate, template: template!, owner,
  };
}

/** Check a list of webhooks: each with problems is left out, its problems listed under its name. */
function checkWebhooks(raw: unknown, owner: string | null, listName: string): ReadWebhooks {
  const errors: string[] = [];
  const webhooks: Webhook[] = [];
  if (raw === undefined || raw === null) return { webhooks, errors };
  if (!Array.isArray(raw)) return { webhooks, errors: [`${listName} must be a list`] };
  const names = new Set<string>();
  raw.forEach((entry, index) => {
    const label = `webhook ${index + 1}`;
    if (!entry || typeof entry !== "object") {
      errors.push(`${label}: not an object`);
      return;
    }
    const item = entry as Record<string, unknown>;
    const name = typeof item.name === "string" ? item.name.trim() : "";
    const problems: string[] = [];
    const webhook = checkWebhook(item, names, owner, problems);
    if (webhook) webhooks.push(webhook);
    else errors.push(...problems.map((p) => `${name ? `webhook "${name}"` : label} ${p}`));
  });
  return { webhooks, errors };
}

/** Read and check `config.webhooks`, the company webhooks. A webhook with any problem is left out and its problems listed. */
export function readWebhooks(config: Record<string, unknown>): ReadWebhooks {
  return checkWebhooks(config.webhooks ?? [], null, "webhooks");
}

/**
 * Read and check one person's personal webhooks. Each receives issue events only; its URL, header values, bearer token
 * and signing secret may name the owner's personal secrets as `{{ secrets.<key> }}`; its body never can. More than
 * PERSONAL_WEBHOOK_LIMIT is a problem, and only the first PERSONAL_WEBHOOK_LIMIT are read.
 */
export function readPersonalWebhooks(raw: unknown, owner: string): ReadWebhooks {
  const result = checkWebhooks(Array.isArray(raw) ? raw.slice(0, PERSONAL_WEBHOOK_LIMIT) : raw, owner, "personal webhooks");
  if (Array.isArray(raw) && raw.length > PERSONAL_WEBHOOK_LIMIT) {
    result.errors.push(`a person can have at most ${PERSONAL_WEBHOOK_LIMIT} webhooks; remove ${raw.length - PERSONAL_WEBHOOK_LIMIT}`);
  }
  return result;
}
