import { PLUGIN_EVENT_TYPES, type PaperclipPluginManifestV1 } from "@paperclipai/plugin-sdk";
import { CONDITION_OPERATORS } from "./conditions.js";
import { DEFAULT_TIMEOUT_SECONDS, INBOUND_SHELLS, MAX_TIMEOUT_SECONDS } from "./inbound-config.js";
import { INBOUND_ID_PATTERN, PERSONAL_PAGE_ROUTE } from "./settings.js";

export const PLUGIN_ID = "paperclip.event-webhooks";
export const RETRY_JOB_KEY = "retry-deliveries";
/** The host route for inbound requests: POST /api/plugins/paperclip.event-webhooks/webhooks/inbound. */
export const INBOUND_ENDPOINT_KEY = "inbound";
/** The longest inline script the settings accept. */
export const SCRIPT_MAX_LENGTH = 20_000;
/** The longest body template the settings accept. */
export const BODY_TEMPLATE_MAX_LENGTH = 20_000;

const EXAMPLE_TEMPLATE = `{
  "text": "{{ event.eventType }}: {{ issue.identifier }} {{ issue.title }}",
  "issue": "{{ issue }}",
  "pullRequest": "{{ pr.url ?? \\"\\" }}",
  "occurredAt": "{{ event.occurredAt }}"
}`;

const EXAMPLE_SCRIPT = `# The request's query values are in PC_QUERY_<NAME>, its top-level JSON fields in PC_BODY_<KEY>,
# and the whole body in the file named by PC_BODY_FILE (and on stdin). Quote them; never eval them.
echo "webhook $PC_WEBHOOK_NAME received request $PC_REQUEST_ID"
`;

/**
 * Posts Paperclip events to webhook endpoints, and runs a script when an outside system posts to a signed inbound URL.
 * Each company configures its own webhooks on the plugin's settings page: Outbound (the endpoint, the events it
 * receives, and a JSON body template filled from the event, its issue and the issue's pull request) and Inbound (the
 * script, its shell and environment variables). Each signed-in member also sets up their own webhooks on the My
 * webhooks page: issue events they can read, filled in with their own personal secrets.
 */
const manifest: PaperclipPluginManifestV1 = {
  id: PLUGIN_ID,
  apiVersion: 1,
  version: "0.4.0",
  displayName: "Event webhooks",
  description: "Posts the Paperclip events you choose to your own webhook endpoints, with a JSON body you map from the event, its issue and the issue's pull request; lets each member set up their own webhooks for the issues they can read, filled in with their own secrets; and runs your bash or PowerShell script when an outside system posts to a signed inbound URL.",
  author: "Paperclip contributors",
  categories: ["automation", "connector"],
  capabilities: [
    "events.subscribe",
    "http.outbound",
    "secrets.read-ref",
    "secrets.read-user-ref",
    "issues.read",
    "issues.read-access",
    "plugin.state.read",
    "plugin.state.write",
    "jobs.schedule",
    "webhooks.receive",
    "instance.settings.register",
    "ui.page.register",
    "ui.sidebar.register",
  ],
  entrypoints: {
    worker: "./dist/worker.js",
    ui: "./dist/ui",
  },
  webhooks: [
    {
      endpointKey: INBOUND_ENDPOINT_KEY,
      displayName: "Inbound webhooks",
      description: "Runs the script of the inbound webhook named by the signed URL's hook and sig parameters.",
    },
  ],
  ui: {
    slots: [
      { type: "settingsPage", id: "settings", displayName: "Event webhooks", exportName: "SettingsPage" },
      { type: "page", id: "my-webhooks", displayName: "My webhooks", exportName: "MyWebhooksPage", routePath: PERSONAL_PAGE_ROUTE },
      { type: "sidebar", id: "my-webhooks-link", displayName: "My webhooks", exportName: "MyWebhooksSidebarLink" },
    ],
  },
  instanceConfigSchema: {
    type: "object",
    properties: {
      webhooks: {
        type: "array",
        title: "Webhooks",
        description: "Each webhook posts the events it lists to its URL. Only public http(s) addresses are reachable: the host refuses private and loopback ones.",
        items: {
          type: "object",
          required: ["name", "url", "events", "bodyTemplate"],
          properties: {
            name: { type: "string", title: "Name", description: "Unique within this company; shown in the delivery log." },
            enabled: { type: "boolean", title: "Enabled", default: true },
            url: { type: "string", title: "Endpoint URL", description: "Receives a POST with Content-Type: application/json." },
            events: {
              type: "array",
              title: "Events",
              description: "The events this webhook receives.",
              items: { type: "string", enum: [...PLUGIN_EVENT_TYPES] },
            },
            conditions: {
              type: "array",
              title: "Conditions (optional)",
              description:
                "Post an event only when every condition holds. Paths are the template's (event, change, issue, pr, webhook); " +
                "a value written @<path> compares with that path's value instead of fixed text; " +
                "values compare as text, and includes tests a list's items. A label added: event issue.updated with " +
                "change.labelsAdded includes the label's name (an HL7 reviewer's approval: agent-approved). A PR handed to the " +
                "reviewer: event issue.updated with event.payload.changes.status.to equals in_review.",
              items: {
                type: "object",
                required: ["path", "operator"],
                properties: {
                  path: { type: "string", title: "Path", description: "e.g. event.payload.changes.status.to" },
                  operator: { type: "string", title: "Operator", enum: [...CONDITION_OPERATORS], default: "equals" },
                  value: { type: "string", title: "Value", description: "Ignored by exists and not_exists; for includes, one item of the list, e.g. agent-approved." },
                },
              },
            },
            headers: {
              type: "array",
              title: "Extra headers",
              description: "Sent with every request. Content-Type and the X-Paperclip-* headers are set by the plugin.",
              items: {
                type: "object",
                properties: {
                  name: { type: "string", title: "Header" },
                  value: { type: "string", title: "Value" },
                },
              },
            },
            authToken: {
              type: "string",
              format: "secret-ref",
              title: "Bearer token (optional)",
              description: "Sent as Authorization: Bearer <token>.",
            },
            signingSecret: {
              type: "string",
              format: "secret-ref",
              title: "Signing secret (optional)",
              description: "Adds X-Paperclip-Signature: sha256=<hex HMAC-SHA256 of the body>.",
            },
            bodyTemplate: {
              type: "string",
              // Over 200 characters, so the settings form shows a multi-line box. Not format "textarea": the form reads
              // it, but the host's settings validator (Ajv) refuses an unknown format and the save fails with a 500.
              maxLength: BODY_TEMPLATE_MAX_LENGTH,
              title: "Body template",
              description:
                "JSON. A value that is only {{ path }} becomes that value with its type kept; {{ path }} inside text is inserted as text; " +
                "{{ path ?? \"fallback\" }} gives a fallback. Paths start at event (eventId, eventType, occurredAt, actorId, actorType, " +
                "entityId, entityType, companyId, payload), change (labelsAdded: the names of the labels the update added), issue (id, " +
                "identifier, title, status, priority, projectId, assigneeAgentId, assigneeUserId, createdByUserId, responsibleUserId, " +
                "labels: its label names, kvLabels: its key-value " +
                "labels, e.g. kvLabels.jira_ticket, jira_url, jira_title and jira_fix_versions, which HL7 records), " +
                "pr (url, id, title, status, reviewState, provider) or webhook (name). issue and pr are null when the event has no issue " +
                "or the issue has no pull request. owner (a personal webhook's person) is null here, and secrets can't be used in a body.",
              default: EXAMPLE_TEMPLATE,
            },
          },
        },
        default: [],
      },
      inboundBaseUrl: {
        type: "string",
        title: "Public base URL",
        description:
          "The address your tunnel or reverse proxy gives this Paperclip server, e.g. https://hooks.example.com. Signed URLs start " +
          `with it. Forward only POST /api/plugins/${PLUGIN_ID}/webhooks/${INBOUND_ENDPOINT_KEY} to Paperclip, nothing else.`,
      },
      inboundWebhooks: {
        type: "array",
        title: "Inbound webhooks",
        description:
          "Each one has a signed URL, shown above once you save. A JSON POST to the URL runs the script as the Paperclip server's " +
          "OS user and answers 202 at once; the script runs on after the answer.",
        items: {
          type: "object",
          required: ["id", "name", "shell", "script"],
          properties: {
            id: {
              type: "string",
              title: "ID",
              readOnly: true,
              pattern: INBOUND_ID_PATTERN,
              description: "Filled in when you save. Part of the signed URL.",
            },
            name: { type: "string", title: "Name", description: "Unique within this company; shown in the run history and logs." },
            enabled: { type: "boolean", title: "Enabled", default: true },
            shell: { type: "string", title: "Shell", enum: [...INBOUND_SHELLS], default: "bash", description: "bash, or pwsh (PowerShell 7)." },
            script: {
              type: "string",
              // Over 200 characters, so the settings form shows a multi-line box (see bodyTemplate).
              maxLength: SCRIPT_MAX_LENGTH,
              title: "Script",
              description:
                "Runs with PC_QUERY_<NAME> for each query value (the first, for a repeated name) and PC_QUERY_JSON for all of them; " +
                "PC_BODY_<KEY> for each top-level JSON field (text as is, other values as JSON; up to 32 KiB each); PC_BODY_FILE, a " +
                "file holding the raw body, which is also on stdin; PC_WEBHOOK_ID, PC_WEBHOOK_NAME, PC_COMPANY_ID and PC_REQUEST_ID. " +
                "Names are upper-cased with other characters as _. The request's values are data: quote them and never eval them. " +
                "bash: \"$PC_QUERY_BRANCH\". PowerShell: $env:PC_QUERY_BRANCH, Get-Content $env:PC_BODY_FILE -Raw | ConvertFrom-Json.",
              default: EXAMPLE_SCRIPT,
            },
            timeoutSeconds: {
              type: "integer",
              title: "Timeout (seconds)",
              minimum: 1,
              maximum: MAX_TIMEOUT_SECONDS,
              default: DEFAULT_TIMEOUT_SECONDS,
              description: "The script and everything it started are stopped after this.",
            },
            urlVersion: {
              type: "integer",
              title: "URL version",
              minimum: 1,
              default: 1,
              description: "Raise it to replace this webhook's signed URL; the old URL stops working.",
            },
            env: {
              type: "array",
              title: "Environment variables",
              description:
                "Set for every run, after PATH, HOME, USER, LOGNAME, LANG and TZ. Give each a value or a secret, not both. Names " +
                "starting PC_ are the plugin's.",
              items: {
                type: "object",
                required: ["name"],
                properties: {
                  name: { type: "string", title: "Name" },
                  value: { type: "string", title: "Value" },
                  secret: { type: "string", format: "secret-ref", title: "Secret value" },
                },
              },
            },
            requestSigningSecret: {
              type: "string",
              format: "secret-ref",
              title: "Request signing secret (optional)",
              description:
                "When set, each request must also carry X-Paperclip-Timestamp (unix seconds, within 5 minutes) and " +
                "X-Paperclip-Signature: sha256=<hex HMAC-SHA256 of \"<timestamp>.<raw body>\"> made with this secret. A signed " +
                "request runs once.",
            },
          },
        },
        default: [],
      },
    },
  },
  jobs: [
    {
      jobKey: RETRY_JOB_KEY,
      displayName: "Retry failed webhook deliveries",
      description: "Sends failed deliveries again: up to 5 attempts, 1, 2, 4 and 8 minutes apart.",
      schedule: "* * * * *",
    },
  ],
};

export default manifest;
