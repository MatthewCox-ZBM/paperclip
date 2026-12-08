/**
 * Settings facts shared by the worker and the settings page. No runtime imports: the settings page's browser bundle
 * includes this file.
 */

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
