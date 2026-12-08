import { asSecretRef, type SecretRef } from "./config.js";
import { INBOUND_ID_PATTERN } from "./settings.js";

export const INBOUND_SHELLS = ["bash", "pwsh"] as const;
export type InboundShell = (typeof INBOUND_SHELLS)[number];
export const DEFAULT_TIMEOUT_SECONDS = 60;
export const MAX_TIMEOUT_SECONDS = 900;
/** Variables the plugin sets for every run start with this; a webhook's own variables can't. */
export const RESERVED_ENV_PREFIX = "PC_";

const ID = new RegExp(INBOUND_ID_PATTERN);
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

export interface InboundEnvVar {
  name: string;
  /** A plain value; null when the variable takes its value from `secret`. */
  value: string | null;
  secret: SecretRef | null;
  /** Where the secret sits in the settings (e.g. `inboundWebhooks.0.env.1.secret`), for resolving it. */
  secretPath: string;
}

export interface InboundWebhook {
  id: string;
  name: string;
  enabled: boolean;
  shell: InboundShell;
  script: string;
  timeoutSeconds: number;
  /** Part of the URL signature: raising it replaces the webhook's signed URL. */
  urlVersion: number;
  env: InboundEnvVar[];
  /** When set, each request must carry X-Paperclip-Timestamp and X-Paperclip-Signature made with this secret. */
  requestSigningSecret: SecretRef | null;
  requestSigningSecretPath: string;
}

export interface ReadInbound {
  /** The public origin signed URLs start with, without a trailing slash; null when unset or invalid. */
  baseUrl: string | null;
  /** The webhooks that passed every check; enabled or not. */
  webhooks: InboundWebhook[];
  /** One message per problem, naming the webhook. */
  errors: string[];
}

function integer(value: unknown, fallback: number): number | null {
  if (value === undefined || value === null || value === "") return fallback;
  return typeof value === "number" && Number.isInteger(value) ? value : null;
}

/** Read and check `config.inboundBaseUrl` and `config.inboundWebhooks`. A webhook with any problem is left out. */
export function readInbound(config: Record<string, unknown>): ReadInbound {
  const errors: string[] = [];
  const webhooks: InboundWebhook[] = [];

  let baseUrl: string | null = null;
  const rawBase = typeof config.inboundBaseUrl === "string" ? config.inboundBaseUrl.trim() : "";
  if (rawBase) {
    try {
      const parsed = new URL(rawBase);
      if (parsed.protocol !== "https:" && parsed.protocol !== "http:") errors.push(`inboundBaseUrl must be http or https, not ${parsed.protocol}`);
      else if (parsed.search || parsed.hash) errors.push("inboundBaseUrl can't have a query string or fragment");
      else baseUrl = rawBase.replace(/\/+$/, "");
    } catch {
      errors.push(`inboundBaseUrl "${rawBase}" isn't a URL`);
    }
  }

  const raw = config.inboundWebhooks ?? [];
  if (!Array.isArray(raw)) return { baseUrl, webhooks, errors: [...errors, "inboundWebhooks must be a list"] };
  const ids = new Set<string>();
  const names = new Set<string>();
  raw.forEach((entry, index) => {
    const label = `inbound webhook ${index + 1}`;
    if (!entry || typeof entry !== "object") {
      errors.push(`${label}: not an object`);
      return;
    }
    const item = entry as Record<string, unknown>;
    const problems: string[] = [];
    const name = typeof item.name === "string" ? item.name.trim() : "";
    const who = name ? `inbound webhook "${name}"` : label;
    if (!name) problems.push("needs a name");
    else if (names.has(name)) problems.push("has the same name as another inbound webhook");
    names.add(name);

    const id = typeof item.id === "string" ? item.id : "";
    if (!ID.test(id)) problems.push("has no id: save it from the plugin's settings page, which fills one in");
    else if (ids.has(id)) problems.push("has the same id as another inbound webhook");
    ids.add(id);

    const shell = item.shell ?? "bash";
    if (!INBOUND_SHELLS.includes(shell as InboundShell)) problems.push(`shell must be one of ${INBOUND_SHELLS.join(", ")}`);
    const script = typeof item.script === "string" ? item.script : "";
    if (!script.trim()) problems.push("needs a script");

    const timeoutSeconds = integer(item.timeoutSeconds, DEFAULT_TIMEOUT_SECONDS);
    if (timeoutSeconds === null || timeoutSeconds < 1 || timeoutSeconds > MAX_TIMEOUT_SECONDS) {
      problems.push(`timeoutSeconds must be a whole number from 1 to ${MAX_TIMEOUT_SECONDS}`);
    }
    const urlVersion = integer(item.urlVersion, 1);
    if (urlVersion === null || urlVersion < 1) problems.push("urlVersion must be a whole number of 1 or more");

    const env: InboundEnvVar[] = [];
    const envNames = new Set<string>();
    (Array.isArray(item.env) ? item.env : []).forEach((rawVar, varIndex) => {
      const v = (rawVar ?? {}) as Record<string, unknown>;
      const varName = typeof v.name === "string" ? v.name.trim() : "";
      if (!ENV_NAME.test(varName)) {
        problems.push(`environment variable name "${varName}" isn't valid (letters, digits and _, not starting with a digit)`);
        return;
      }
      if (varName.toUpperCase().startsWith(RESERVED_ENV_PREFIX)) {
        problems.push(`environment variable ${varName}: names starting ${RESERVED_ENV_PREFIX} are set by the plugin`);
        return;
      }
      if (envNames.has(varName)) {
        problems.push(`environment variable ${varName} is listed twice`);
        return;
      }
      envNames.add(varName);
      const secret = asSecretRef(v.secret);
      const value = typeof v.value === "string" ? v.value : v.value === undefined || v.value === null ? "" : String(v.value);
      if (secret === "invalid") problems.push(`environment variable ${varName}: the secret must be chosen with the secret picker`);
      else if (secret && value) problems.push(`environment variable ${varName} has both a value and a secret`);
      else env.push({ name: varName, value: secret ? null : value, secret, secretPath: `inboundWebhooks.${index}.env.${varIndex}.secret` });
    });

    const requestSigningSecret = asSecretRef(item.requestSigningSecret);
    if (requestSigningSecret === "invalid") problems.push("requestSigningSecret must be a secret chosen with the secret picker");

    if (problems.length) {
      errors.push(...problems.map((p) => `${who} ${p}`));
      return;
    }
    webhooks.push({
      id, name, enabled: item.enabled !== false, shell: shell as InboundShell, script,
      timeoutSeconds: timeoutSeconds!, urlVersion: urlVersion!, env,
      requestSigningSecret: requestSigningSecret as SecretRef | null,
      requestSigningSecretPath: `inboundWebhooks.${index}.requestSigningSecret`,
    });
  });
  return { baseUrl, webhooks, errors };
}
