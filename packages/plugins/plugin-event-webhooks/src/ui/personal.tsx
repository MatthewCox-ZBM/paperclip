import { useEffect, useState, type CSSProperties } from "react";
import {
  useHostNavigation,
  usePluginAction,
  usePluginData,
  usePluginUserSecretGrants,
  type PluginPageProps,
  type PluginSidebarProps,
} from "@paperclipai/plugin-sdk/ui";
import { secretKeysIn } from "../secret-text.js";
import { CompanyWebhooks } from "./company.js";
import {
  PERSONAL_PAGE_ROUTE,
  type DeliveryRecord,
  type PersonalOverview,
  type PersonalSaveResult,
  type PersonalTestResult,
  type PersonalWebhookInput,
} from "../settings.js";

const stack: CSSProperties = { display: "grid", gap: "12px" };
const row: CSSProperties = { display: "flex", gap: "8px", alignItems: "center", flexWrap: "wrap" };
const muted: CSSProperties = { fontSize: "13px", color: "var(--muted-foreground)", margin: 0 };
const errorText: CSSProperties = { fontSize: "13px", color: "var(--destructive)", margin: 0 };
const card: CSSProperties = { ...stack, border: "1px solid var(--border)", borderRadius: "var(--radius)", padding: "12px" };
const label: CSSProperties = { display: "grid", gap: "4px", fontSize: "13px" };
const input: CSSProperties = {
  fontSize: "13px",
  padding: "4px 8px",
  border: "1px solid var(--input)",
  borderRadius: "var(--radius)",
  background: "var(--background)",
  color: "var(--foreground)",
};
const mono: CSSProperties = { ...input, fontFamily: "monospace", fontSize: "12px" };
const button: CSSProperties = {
  padding: "4px 10px",
  fontSize: "13px",
  border: "1px solid var(--border)",
  borderRadius: "var(--radius)",
  background: "var(--background)",
  color: "var(--foreground)",
  cursor: "pointer",
};
const primary: CSSProperties = { ...button, background: "var(--primary)", color: "var(--primary-foreground)" };

const EXAMPLE_TEMPLATE = `{
  "text": "{{ event.eventType }}: {{ issue.identifier ?? \\"\\" }} {{ issue.title ?? \\"\\" }}"
}`;

function newWebhook(events: string[]): PersonalWebhookInput {
  return {
    name: "",
    enabled: true,
    url: "",
    events: events.includes("issue.updated") ? ["issue.updated"] : events.slice(0, 1),
    conditions: [],
    headers: [],
    authToken: "",
    signingSecret: "",
    bodyTemplate: EXAMPLE_TEMPLATE,
  };
}

/** A sidebar link to the signed-in member's My webhooks page in the active company. */
export function MyWebhooksSidebarLink(_props: PluginSidebarProps) {
  const navigation = useHostNavigation();
  const href = navigation.resolveHref(`/${PERSONAL_PAGE_ROUTE}`);
  const active = typeof window !== "undefined" && window.location.pathname === href;
  return (
    <a
      {...navigation.linkProps(`/${PERSONAL_PAGE_ROUTE}`)}
      aria-current={active ? "page" : undefined}
      className={[
        "flex items-center gap-2.5 px-3 py-2 text-[13px] font-medium transition-colors",
        active ? "bg-accent text-foreground" : "text-foreground/80 hover:bg-accent/50 hover:text-foreground",
      ].join(" ")}
    >
      <svg viewBox="0 0 24 24" className="h-4 w-4 shrink-0" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M18 16.98h-5.99c-1.1 0-1.95.94-2.48 1.9A4 4 0 0 1 2 17c.01-.7.2-1.4.57-2" />
        <path d="m6 17 3.13-5.78c.53-.97.1-2.18-.5-3.1a4 4 0 1 1 6.89-4.06" />
        <path d="m12 6 3.13 5.73C15.66 12.7 16.9 13 18 13a4 4 0 0 1 0 8" />
      </svg>
      <span className="flex-1 truncate">My webhooks</span>
    </a>
  );
}

/**
 * The signed-in member's own webhooks in the active company: the secrets they grant the plugin, their webhooks and
 * their delivery log. The host names the member to the worker; nothing here can reach another person's webhooks.
 * A person the host lets change this plugin's settings also gets the company webhooks' editors, below their own.
 */
export function MyWebhooksPage(_props: PluginPageProps) {
  const overview = usePluginData<PersonalOverview>("personal.overview");
  const save = usePluginAction("personal.save");
  const [draft, setDraft] = useState<PersonalWebhookInput[] | null>(null);
  const [errors, setErrors] = useState<string[]>([]);
  const [message, setMessage] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (overview.data && draft === null) setDraft(overview.data.webhooks.map((webhook) => ({ ...webhook })));
  }, [overview.data, draft]);

  async function onSave() {
    if (!draft) return;
    setSaving(true);
    setMessage(null);
    try {
      const result = (await save({ webhooks: draft })) as PersonalSaveResult;
      setErrors(result.errors);
      if (result.saved) {
        setMessage("Saved.");
        overview.refresh();
      }
    } catch (error) {
      setErrors([(error as Error).message]);
    } finally {
      setSaving(false);
    }
  }

  const data = overview.data;
  const update = (index: number, webhook: PersonalWebhookInput) =>
    setDraft((current) => current?.map((item, i) => (i === index ? webhook : item)) ?? current);
  const remove = (index: number) => setDraft((current) => current?.filter((_, i) => i !== index) ?? current);

  return (
    <div style={{ ...stack, maxWidth: "960px", padding: "16px" }}>
      <h1 style={{ fontSize: "20px", fontWeight: 600, margin: 0 }}>My webhooks</h1>
      <p style={muted}>
        Your own webhooks in this organization. They receive the issue events you choose, only for issues you can see, and
        only you can see or change them. Put a secret in the URL, a header, the bearer token or the signing secret as
        {" "}<code>{"{{ secrets.<key> }}"}</code>; each send uses your own value. A secret can't go in the body.
      </p>
      {overview.error ? <p style={errorText}>{overview.error.message}</p> : null}
      {!data && overview.loading ? <p style={muted}>Loading...</p> : null}
      <SecretSlots draft={draft ?? []} />
      {data && draft ? (
        <section style={card}>
          <strong>Webhooks ({draft.length} of {data.limit})</strong>
          {data.errors.length > 0 ? data.errors.map((error) => <p key={error} style={errorText}>{error}</p>) : null}
          {draft.length === 0 ? <p style={muted}>No webhooks yet.</p> : null}
          {draft.map((webhook, index) => (
            <WebhookEditor
              key={index}
              webhook={webhook}
              events={data.events}
              operators={data.operators}
              saved={data.webhooks.some((w) => w.name === webhook.name)}
              onChange={(next) => update(index, next)}
              onRemove={() => remove(index)}
              onTested={() => overview.refresh()}
            />
          ))}
          <div style={row}>
            <button
              type="button"
              style={button}
              disabled={draft.length >= data.limit}
              onClick={() => setDraft([...draft, newWebhook(data.events)])}
            >
              Add webhook
            </button>
            <button type="button" style={primary} disabled={saving} onClick={onSave}>{saving ? "Saving..." : "Save"}</button>
          </div>
          {errors.map((error) => <p key={error} style={errorText}>{error}</p>)}
          {message ? <p style={muted}>{message}</p> : null}
        </section>
      ) : null}
      {data ? <DeliveryLog log={data.log} /> : null}
      {data?.canManageCompanyWebhooks ? (
        <section style={stack} aria-labelledby="event-webhooks-company-heading">
          <h2 id="event-webhooks-company-heading" style={{ fontSize: "16px", fontWeight: 600, margin: 0 }}>Company webhooks</h2>
          <p style={muted}>
            These apply to everyone in this organization: each receives every matching event, whoever it concerns. You see
            them because you may change this plugin's settings; they are the same settings as the plugin's settings page.
          </p>
          <CompanyWebhooks />
        </section>
      ) : null}
    </div>
  );
}

/** The company's personal secret slots: whether the member stored a value, and their grant of it to this plugin. */
function SecretSlots({ draft }: { draft: PersonalWebhookInput[] }) {
  const slots = usePluginUserSecretGrants();
  const [problem, setProblem] = useState<string | null>(null);
  const used = new Set(draft.flatMap((webhook) => [
    webhook.url, webhook.authToken ?? "", webhook.signingSecret ?? "", ...(webhook.headers ?? []).map((h) => h.value),
  ].flatMap(secretKeysIn)));

  async function toggle(key: string, granted: boolean) {
    setProblem(null);
    try {
      await (granted ? slots.revoke(key) : slots.grant(key));
    } catch (error) {
      setProblem((error as Error).message);
    }
  }

  return (
    <section style={card}>
      <strong>Your secrets</strong>
      <p style={muted}>
        The organization defines these slots, and you store your own value for each under Company settings, Secrets,
        on the personal tab. Event webhooks reads a value only while you grant it; revoking stops every send and retry
        that uses it.
      </p>
      {slots.error ? <p style={errorText}>{slots.error.message}</p> : null}
      {slots.data && slots.data.length === 0 ? <p style={muted}>This organization has no personal secret slots yet.</p> : null}
      {slots.data?.map((slot) => (
        <div key={slot.key} style={row}>
          <code style={{ fontSize: "12px" }}>{`{{ secrets.${slot.key} }}`}</code>
          <span style={muted}>
            {slot.name}
            {" · "}{slot.hasValue ? "value stored" : "no value stored"}
            {" · "}{slot.granted ? "granted" : "not granted"}
            {used.has(slot.key) && !(slot.hasValue && slot.granted) ? " · used by a webhook below" : ""}
          </span>
          <button type="button" style={button} onClick={() => toggle(slot.key, slot.granted)}>
            {slot.granted ? "Revoke" : "Grant"}
          </button>
        </div>
      ))}
      {[...used].filter((key) => slots.data && !slots.data.some((slot) => slot.key === key)).map((key) => (
        <p key={key} style={errorText}>{`{{ secrets.${key} }}`} isn't a personal secret slot of this organization.</p>
      ))}
      {problem ? <p style={errorText}>{problem}</p> : null}
    </section>
  );
}

function WebhookEditor({ webhook, events, operators, saved, onChange, onRemove, onTested }: {
  webhook: PersonalWebhookInput;
  events: string[];
  operators: string[];
  saved: boolean;
  onChange(next: PersonalWebhookInput): void;
  onRemove(): void;
  onTested(): void;
}) {
  const test = usePluginAction("personal.test");
  const [testResult, setTestResult] = useState<string | null>(null);
  const set = <K extends keyof PersonalWebhookInput>(key: K, value: PersonalWebhookInput[K]) => onChange({ ...webhook, [key]: value });
  const conditions = webhook.conditions ?? [];
  const headers = webhook.headers ?? [];

  async function onTest() {
    setTestResult("Sending...");
    try {
      const { record } = (await test({ name: webhook.name })) as PersonalTestResult;
      setTestResult(record.ok ? `Sent: HTTP ${record.status}` : `Failed: ${record.error}`);
      onTested();
    } catch (error) {
      setTestResult(`Not sent: ${(error as Error).message}`);
    }
  }

  return (
    <div style={{ ...card, background: "var(--muted)" }}>
      <div style={row}>
        <label style={{ ...label, flex: 1 }}>
          Name
          <input style={input} value={webhook.name} onChange={(e) => set("name", e.target.value)} />
        </label>
        <label style={{ ...row, fontSize: "13px" }}>
          <input type="checkbox" checked={webhook.enabled !== false} onChange={(e) => set("enabled", e.target.checked)} />
          Enabled
        </label>
      </div>
      <label style={label}>
        Endpoint URL
        <input style={mono} value={webhook.url} placeholder="{{ secrets.slack_webhook_url }}" onChange={(e) => set("url", e.target.value)} />
      </label>
      <fieldset style={{ ...label, border: "none", padding: 0, margin: 0 }}>
        <legend style={{ fontSize: "13px" }}>Events</legend>
        <div style={row}>
          {events.map((event) => (
            <label key={event} style={{ ...row, fontSize: "12px" }}>
              <input
                type="checkbox"
                checked={webhook.events.includes(event)}
                onChange={(e) => set("events", e.target.checked ? [...webhook.events, event] : webhook.events.filter((x) => x !== event))}
              />
              {event}
            </label>
          ))}
        </div>
      </fieldset>
      <div style={label}>
        Conditions (all must hold; a value @owner.userId means you, e.g. issue.assigneeUserId equals @owner.userId)
        {conditions.map((condition, index) => (
          <div key={index} style={row}>
            <input
              style={{ ...mono, flex: 2 }}
              aria-label="Path"
              placeholder="issue.assigneeUserId"
              value={condition.path}
              onChange={(e) => set("conditions", conditions.map((c, i) => (i === index ? { ...c, path: e.target.value } : c)))}
            />
            <select
              style={input}
              aria-label="Operator"
              value={condition.operator}
              onChange={(e) => set("conditions", conditions.map((c, i) => (i === index ? { ...c, operator: e.target.value } : c)))}
            >
              {operators.map((operator) => <option key={operator} value={operator}>{operator}</option>)}
            </select>
            <input
              style={{ ...mono, flex: 2 }}
              aria-label="Value"
              placeholder="@owner.userId"
              value={condition.value ?? ""}
              onChange={(e) => set("conditions", conditions.map((c, i) => (i === index ? { ...c, value: e.target.value } : c)))}
            />
            <button type="button" style={button} onClick={() => set("conditions", conditions.filter((_, i) => i !== index))}>Remove</button>
          </div>
        ))}
        <div>
          <button type="button" style={button} onClick={() => set("conditions", [...conditions, { path: "", operator: "equals", value: "" }])}>
            Add condition
          </button>
        </div>
      </div>
      <div style={label}>
        Extra headers
        {headers.map((header, index) => (
          <div key={index} style={row}>
            <input
              style={{ ...mono, flex: 1 }}
              aria-label="Header"
              value={header.name}
              onChange={(e) => set("headers", headers.map((h, i) => (i === index ? { ...h, name: e.target.value } : h)))}
            />
            <input
              style={{ ...mono, flex: 2 }}
              aria-label="Header value"
              value={header.value}
              onChange={(e) => set("headers", headers.map((h, i) => (i === index ? { ...h, value: e.target.value } : h)))}
            />
            <button type="button" style={button} onClick={() => set("headers", headers.filter((_, i) => i !== index))}>Remove</button>
          </div>
        ))}
        <div>
          <button type="button" style={button} onClick={() => set("headers", [...headers, { name: "", value: "" }])}>Add header</button>
        </div>
      </div>
      <div style={row}>
        <label style={{ ...label, flex: 1 }}>
          Bearer token (optional)
          <input style={mono} placeholder="{{ secrets.my_token }}" value={webhook.authToken ?? ""} onChange={(e) => set("authToken", e.target.value)} />
        </label>
        <label style={{ ...label, flex: 1 }}>
          Signing secret (optional)
          <input style={mono} placeholder="{{ secrets.my_signing_key }}" value={webhook.signingSecret ?? ""} onChange={(e) => set("signingSecret", e.target.value)} />
        </label>
      </div>
      <label style={label}>
        Body template (JSON; the same paths as company webhooks, plus owner.userId)
        <textarea style={{ ...mono, minHeight: "120px" }} value={webhook.bodyTemplate} onChange={(e) => set("bodyTemplate", e.target.value)} />
      </label>
      <div style={row}>
        <button type="button" style={button} disabled={!saved} title={saved ? undefined : "Save first"} onClick={onTest}>Send test</button>
        <button type="button" style={button} onClick={onRemove}>Remove webhook</button>
        {testResult ? <span style={muted}>{testResult}</span> : null}
      </div>
    </div>
  );
}

function DeliveryLog({ log }: { log: DeliveryRecord[] }) {
  return (
    <section style={card}>
      <strong>Recent deliveries</strong>
      {log.length === 0 ? <p style={muted}>None yet.</p> : null}
      {log.slice(0, 50).map((record) => (
        <span key={`${record.at}-${record.webhook}-${record.eventId}-${record.attempt}`} style={record.ok ? muted : errorText}>
          {new Date(record.at).toLocaleString()} · {record.webhook} · {record.eventType} · attempt {record.attempt} ·{" "}
          {record.ok ? `HTTP ${record.status}` : record.error}
          {record.retryAt ? ` · retry at ${new Date(record.retryAt).toLocaleTimeString()}` : ""}
        </span>
      ))}
    </section>
  );
}
