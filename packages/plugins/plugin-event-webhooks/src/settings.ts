/**
 * Settings facts shared by the worker and the settings page. No runtime imports: the settings page's browser bundle
 * includes this file.
 */

/** One send of one event to one webhook, as a delivery log keeps it (the company's, or one person's). */
export interface DeliveryRecord {
  at: string;
  webhook: string;
  eventType: string;
  eventId: string;
  attempt: number;
  ok: boolean;
  status: number | null;
  error: string | null;
  /** Set when a failed attempt will be retried. */
  retryAt: string | null;
}

/** A personal webhook as its owner edits it: the company webhook's fields, with `{{ secrets.<key> }}` for secrets. */
export interface PersonalWebhookInput {
  name: string;
  enabled?: boolean;
  url: string;
  events: string[];
  conditions?: Array<{ path: string; operator: string; value?: string }>;
  headers?: Array<{ name: string; value: string }>;
  /** Empty, or one `{{ secrets.<key> }}`. */
  authToken?: string;
  /** Empty, or one `{{ secrets.<key> }}`. */
  signingSecret?: string;
  bodyTemplate: string;
}

/** The My webhooks page's data for the signed-in person in one company (data key `personal.overview`). */
export interface PersonalOverview {
  webhooks: PersonalWebhookInput[];
  /** Problems with the stored webhooks; empty unless the rules changed since they were saved. */
  errors: string[];
  log: DeliveryRecord[];
  limit: number;
  /** The events a personal webhook can receive. */
  events: string[];
  /** The condition operators. */
  operators: string[];
  /**
   * Whether the host lets the signed-in person change this plugin's settings (an instance admin), so the page shows
   * the company webhooks' editors too. The host still checks each settings save itself.
   */
  canManageCompanyWebhooks: boolean;
}

/** The answer to a save of personal webhooks (action `personal.save`). Nothing is saved when `errors` isn't empty. */
export interface PersonalSaveResult {
  saved: boolean;
  errors: string[];
}

/** The answer to a test send (action `personal.test`). */
export interface PersonalTestResult {
  record: DeliveryRecord;
}

/** One finished run of an inbound webhook's script, as the settings page shows it. */
export interface InboundRun {
  requestId: string;
  startedAt: string;
  exitCode: number | null;
  signal: string | null;
  timedOut: boolean;
  /** Set when the script couldn't start, e.g. the shell isn't installed. */
  error: string | null;
  stdout: string;
  stderr: string;
  durationMs: number;
}

/** The Inbound tab's data for one company (data key `inbound.webhooks`). */
export interface InboundOverview {
  baseUrl: string | null;
  errors: string[];
  webhooks: Array<{
    id: string;
    name: string;
    enabled: boolean;
    shell: "bash" | "pwsh";
    /** The signed URL; null until the public base URL is set. */
    url: string | null;
    requestSigned: boolean;
    runs: InboundRun[];
  }>;
}

/** The My webhooks page's route in each company: /<company>/my-webhooks. */
export const PERSONAL_PAGE_ROUTE = "my-webhooks";

/** The settings each tab of the settings page shows and saves. */
export const OUTBOUND_FIELDS = ["webhooks"] as const;
export const INBOUND_FIELDS = ["inboundBaseUrl", "inboundWebhooks"] as const;

/** The id the settings page gives a new inbound webhook: 128 random bits as hex. */
export const INBOUND_ID_PATTERN = "^[a-f0-9]{32}$";
const ID = new RegExp(INBOUND_ID_PATTERN);

export function newInboundId(): string {
  const bytes = new Uint8Array(16);
  globalThis.crypto.getRandomValues(bytes);
  return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** The settings with an id filled in for each inbound webhook that has none (the settings form's prepareSave). */
export function withInboundIds(config: Record<string, unknown>): Record<string, unknown> {
  const webhooks = config.inboundWebhooks;
  if (!Array.isArray(webhooks)) return config;
  return {
    ...config,
    inboundWebhooks: webhooks.map((webhook) =>
      webhook && typeof webhook === "object" && !ID.test(String((webhook as Record<string, unknown>).id ?? ""))
        ? { ...webhook, id: newInboundId() }
        : webhook),
  };
}
