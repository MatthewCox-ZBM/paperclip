import { useState, type CSSProperties } from "react";
import { PluginConfigForm, copyTextToClipboard, usePluginAction, usePluginData } from "@paperclipai/plugin-sdk/ui";
import { INBOUND_FIELDS, OUTBOUND_FIELDS, withInboundIds, type InboundOverview, type InboundRun } from "../settings.js";

type Tab = "outbound" | "inbound";
const TABS: Array<{ id: Tab; label: string }> = [
  { id: "outbound", label: "Outbound" },
  { id: "inbound", label: "Inbound" },
];

const stack: CSSProperties = { display: "grid", gap: "12px" };
const muted: CSSProperties = { fontSize: "13px", color: "var(--muted-foreground)", margin: 0 };
const errorText: CSSProperties = { fontSize: "13px", color: "var(--destructive)", margin: 0 };
const card: CSSProperties = { ...stack, border: "1px solid var(--border)", borderRadius: "var(--radius)", padding: "12px" };
const tabList: CSSProperties = { display: "flex", gap: "4px", borderBottom: "1px solid var(--border)" };
const tabButton = (active: boolean): CSSProperties => ({
  padding: "6px 12px",
  fontSize: "14px",
  background: "transparent",
  border: "none",
  borderBottom: `2px solid ${active ? "var(--foreground)" : "transparent"}`,
  color: active ? "var(--foreground)" : "var(--muted-foreground)",
  fontWeight: active ? 600 : 400,
  cursor: "pointer",
});
const button: CSSProperties = {
  padding: "4px 10px",
  fontSize: "13px",
  border: "1px solid var(--border)",
  borderRadius: "var(--radius)",
  background: "var(--background)",
  color: "var(--foreground)",
  cursor: "pointer",
};
const urlBox: CSSProperties = {
  flex: 1,
  minWidth: 0,
  fontFamily: "monospace",
  fontSize: "12px",
  padding: "4px 8px",
  border: "1px solid var(--input)",
  borderRadius: "var(--radius)",
  background: "var(--muted)",
  color: "var(--foreground)",
};
const output: CSSProperties = { fontSize: "12px", whiteSpace: "pre-wrap", margin: 0, padding: "6px", background: "var(--muted)", borderRadius: "var(--radius)" };

/**
 * The company webhooks' editors: Outbound (the event webhooks) and Inbound (the signed URLs and their scripts), each
 * the host's settings form for its own fields. The settings page shows them, and My webhooks shows them to a person the
 * host lets change this plugin's settings; both edit the same company settings.
 */
export function CompanyWebhooks() {
  const [tab, setTab] = useState<Tab>("outbound");
  return (
    <div style={stack}>
      <div role="tablist" aria-label="Webhook direction" style={tabList}>
        {TABS.map(({ id, label }) => (
          <button
            key={id}
            type="button"
            role="tab"
            id={`event-webhooks-tab-${id}`}
            aria-selected={tab === id}
            aria-controls={`event-webhooks-panel-${id}`}
            style={tabButton(tab === id)}
            onClick={() => setTab(id)}
          >
            {label}
          </button>
        ))}
      </div>
      {/* Both panels stay mounted, so switching tabs keeps unsaved edits. */}
      <div role="tabpanel" id="event-webhooks-panel-outbound" aria-labelledby="event-webhooks-tab-outbound" hidden={tab !== "outbound"}>
        <PluginConfigForm fields={OUTBOUND_FIELDS} />
      </div>
      <div role="tabpanel" id="event-webhooks-panel-inbound" aria-labelledby="event-webhooks-tab-inbound" hidden={tab !== "inbound"}>
        <InboundTab />
      </div>
    </div>
  );
}

function InboundTab() {
  const overview = usePluginData<InboundOverview>("inbound.webhooks");
  const replaceKey = usePluginAction("inbound.replace-signing-key");
  const [message, setMessage] = useState<string | null>(null);

  async function onReplaceKey() {
    if (!window.confirm("Replace the signing key? Every inbound URL of this organization changes, and the old URLs stop working.")) return;
    try {
      await replaceKey();
      overview.refresh();
      setMessage("Signing key replaced. Give each integrator its new URL.");
    } catch (error) {
      setMessage(`The signing key wasn't replaced: ${(error as Error).message}`);
    }
  }

  return (
    <div style={stack}>
      <section style={card}>
        <strong>Signed URLs</strong>
        <p style={muted}>
          Give each URL only to the integrator that calls it: anyone with the URL can run its script. Requests are POST with
          Content-Type: application/json, and get 202 once the script starts.
        </p>
        {overview.error ? <p style={errorText}>{overview.error.message}</p> : null}
        {!overview.data && overview.loading ? <p style={muted}>Loading...</p> : null}
        {overview.data ? <WebhookList overview={overview.data} /> : null}
        <div>
          <button type="button" style={button} onClick={onReplaceKey}>Replace signing key</button>
        </div>
        {message ? <p style={muted}>{message}</p> : null}
      </section>
      <PluginConfigForm fields={INBOUND_FIELDS} prepareSave={withInboundIds} onSaved={() => overview.refresh()} />
    </div>
  );
}

function WebhookList({ overview }: { overview: InboundOverview }) {
  const [copied, setCopied] = useState<string | null>(null);
  async function copy(id: string, url: string) {
    await copyTextToClipboard(url);
    setCopied(id);
  }
  return (
    <div style={stack}>
      {overview.errors.map((error) => <p key={error} style={errorText}>{error}</p>)}
      {overview.webhooks.length === 0 ? <p style={muted}>No inbound webhooks yet. Add one below and save it; its URL shows here.</p> : null}
      {overview.webhooks.map((webhook) => (
        <div key={webhook.id} style={stack}>
          <div>
            <strong>{webhook.name}</strong>
            <span style={muted}>
              {" "}· {webhook.shell === "pwsh" ? "PowerShell" : "bash"}
              {webhook.enabled ? "" : " · disabled"}
              {webhook.requestSigned ? " · requests must be signed" : ""}
            </span>
          </div>
          {webhook.url ? (
            <div style={{ display: "flex", gap: "8px", alignItems: "center" }}>
              <input readOnly aria-label={`Signed URL for ${webhook.name}`} value={webhook.url} style={urlBox} onFocus={(e) => e.currentTarget.select()} />
              <button type="button" style={button} onClick={() => copy(webhook.id, webhook.url!)}>
                {copied === webhook.id ? "Copied" : "Copy"}
              </button>
            </div>
          ) : (
            <p style={muted}>Set the public base URL below to see this webhook's URL.</p>
          )}
          <Runs runs={webhook.runs} />
        </div>
      ))}
    </div>
  );
}

function outcome(run: InboundRun): string {
  if (run.error) return `couldn't start: ${run.error}`;
  if (run.timedOut) return "timed out";
  return run.exitCode === null ? `stopped by ${run.signal}` : `exit ${run.exitCode}`;
}

function Runs({ runs }: { runs: InboundRun[] }) {
  if (runs.length === 0) return <p style={muted}>No runs yet.</p>;
  return (
    <details>
      <summary style={muted}>Recent runs ({runs.length})</summary>
      <div style={{ ...stack, marginTop: "8px" }}>
        {runs.map((run) => (
          <div key={`${run.requestId}-${run.startedAt}`} style={stack}>
            <span style={muted}>
              {new Date(run.startedAt).toLocaleString()} · {outcome(run)} · {run.durationMs} ms · request {run.requestId}
            </span>
            {run.stdout ? <pre style={output}>{run.stdout}</pre> : null}
            {run.stderr ? <pre style={{ ...output, color: "var(--destructive)" }}>{run.stderr}</pre> : null}
          </div>
        ))}
      </div>
    </details>
  );
}
