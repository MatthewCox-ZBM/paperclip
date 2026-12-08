import { PLUGIN_EVENT_TYPES, type PaperclipPluginManifestV1 } from "@paperclipai/plugin-sdk";
import { CONDITION_OPERATORS } from "./conditions.js";

export const PLUGIN_ID = "paperclip.event-webhooks";
export const RETRY_JOB_KEY = "retry-deliveries";
/** The longest body template the settings accept. */
export const BODY_TEMPLATE_MAX_LENGTH = 20_000;

const EXAMPLE_TEMPLATE = `{
  "text": "{{ event.eventType }}: {{ issue.identifier }} {{ issue.title }}",
  "issue": "{{ issue }}",
  "pullRequest": "{{ pr.url ?? \\"\\" }}",
  "occurredAt": "{{ event.occurredAt }}"
}`;

/**
 * Posts Paperclip events to webhook endpoints. Each company configures its own webhooks on the plugin's settings
 * page: the endpoint, the events it receives, and a JSON body template filled from the event, its issue and the
 * issue's pull request.
 */
const manifest: PaperclipPluginManifestV1 = {
  id: PLUGIN_ID,
  apiVersion: 1,
  version: "0.1.0",
  displayName: "Event webhooks",
  description: "Posts the Paperclip events you choose to your own webhook endpoints, with a JSON body you map from the event, its issue and the issue's pull request.",
  author: "Paperclip contributors",
  categories: ["automation", "connector"],
  capabilities: [
    "events.subscribe",
    "http.outbound",
    "secrets.read-ref",
    "issues.read",
    "plugin.state.read",
    "plugin.state.write",
    "jobs.schedule",
  ],
  entrypoints: {
    worker: "./dist/worker.js",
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
                "identifier, title, status, priority, projectId, assigneeAgentId, labels: its label names, kvLabels: its key-value " +
                "labels, e.g. kvLabels.jira_ticket, jira_url, jira_title and jira_fix_versions, which HL7 records), " +
                "pr (url, id, title, status, reviewState, provider) or webhook (name). issue and pr are null when the event has no issue " +
                "or the issue has no pull request.",
              default: EXAMPLE_TEMPLATE,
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
