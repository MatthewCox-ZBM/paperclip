# Event webhooks

Posts the Paperclip events you choose to your own webhook endpoints. Each webhook has a URL, the events it receives,
and a JSON body template filled from the event, its issue and the issue's pull request.

## Settings

Each company configures its own webhooks on the plugin's settings page (the host renders the form from the
manifest's `instanceConfigSchema`):

| Field | Meaning |
|---|---|
| Name | Unique within the company; shown in the delivery log and used to find the webhook on retry. |
| Enabled | Off: the webhook is skipped, and queued retries for it are dropped. |
| Endpoint URL | Receives `POST` with `Content-Type: application/json`. Only public http(s) addresses: the host's outbound HTTP refuses private, loopback and link-local ones. |
| Events | Any of the core event types (`issue.created`, `issue.updated`, `issue.comment.created`, `agent.run.finished`, `approval.decided`, `cost_event.created`, ...). |
| Conditions | Optional; every one must hold for an event to be posted (below). |
| Extra headers | Name and value pairs sent with every request. |
| Bearer token | A Paperclip secret, sent as `Authorization: Bearer <token>`. |
| Signing secret | A Paperclip secret; adds `X-Paperclip-Signature: sha256=<hex HMAC-SHA256 of the body>`. |
| Body template | The mapping, below. |

"Test Connection" on the settings page runs `onValidateConfig`, which compiles every template and checks every field.

## Conditions

A condition tests the value at a path (the same paths as templates) with an operator: `equals`, `not_equals`,
`starts_with`, `contains` (all comparing the value as text: numbers and booleans as written, objects as JSON, missing
or null as the empty string), `includes` (the value is a list and one of its items, as text, equals the condition's
value), `exists` or `not_exists`. A webhook posts an event only when all its conditions hold.
Conditions on `event` alone are tested first, so a busy event such as `issue.updated` costs no issue or pull request
lookup for the webhooks it doesn't match.

An `issue.updated` event's payload holds the update's fields, `changes` (each changed field as `{ from, to }`) and
`_previous`; an `issue.comment.created` event's holds `bodySnippet`, the comment's first 120 characters.

| To post when | Event | Condition |
|---|---|---|
| A label is added, e.g. an HL7 reviewer approves the pull request (any reviewer agent; it approves only after the pipeline passed) | `issue.updated` | `change.labelsAdded` includes `agent-approved` |
| A pull request is handed to the reviewer (the HL7 gate: pipeline passed, review bot done) | `issue.updated` | `event.payload.changes.status.to` equals `in_review` |
| A builder marks its round ready (`handoff.py ready`) | `issue.comment.created` | `event.payload.bodySnippet` starts_with `Ready for review: PR #` |
| Only issues that have a pull request | any | `pr.url` exists |

## Body templates

A template is JSON. Its string values may hold `{{ path }}` placeholders:

- A value that is **only** a placeholder becomes the value at the path with its type kept: `"issue": "{{ issue }}"`
  puts the issue object in the body, `"count": "{{ event.payload.count }}"` a number.
- A placeholder **inside text** is inserted as text: strings as they are, numbers and booleans as written, objects and
  arrays as JSON, null or missing values as the empty string.
- `{{ path ?? <JSON literal> }}` gives a fallback for a missing or null value: `{{ pr.url ?? "none" }}`, `{{ event.payload.count ?? 0 }}`.
- Paths use `.name` and `[index]` steps. Object keys are copied as written; placeholders belong in values only.

The template is filled in as a JSON tree, never as text, so the body is always valid JSON and nothing needs escaping.

```json
{
  "text": "{{ event.eventType }}: {{ issue.identifier }} {{ issue.title }}",
  "issue": "{{ issue }}",
  "pullRequest": "{{ pr.url ?? \"\" }}",
  "occurredAt": "{{ event.occurredAt }}"
}
```

### What a path can read

| Root | Fields |
|---|---|
| `event` | `eventId`, `eventType`, `occurredAt`, `actorId`, `actorType`, `entityId`, `entityType`, `companyId`, `payload` (the event's own fields) |
| `change` | `labelsAdded`: the names of the labels an `issue.updated` event's update added (from `payload.changes.labelIds`), `[]` for other events. A name comes from the issue's labels; a label removed again before the event is handled shows as its id. Removed labels aren't offered: the plugin can't name a label the issue no longer has |
| `issue` | `id`, `identifier`, `title`, `status`, `priority`, `projectId`, `assigneeAgentId`, `labels` (the names of its labels), `kvLabels` (its key-value labels; an HL7 item's issue has `kvLabels.jira_ticket`, its Jira key or `NOJIRA`, and, for a real key, `kvLabels.jira_url`, `kvLabels.jira_title` and `kvLabels.jira_fix_versions` (comma-separated); a label the issue lacks reads as missing, so use `{{ issue.kvLabels.jira_url ?? "" }}`); `null` when the event has no issue |
| `pr` | `url`, `id`, `title`, `status`, `reviewState`, `provider`; `null` when the issue has no pull request |
| `webhook` | `name` |

An event's issue is its own entity for issue events and `payload.issueId` for others (a run's events carry the run's
issue there). `pr` is the issue's first `pull_request` work product, primary first: whatever records the issue's pull
request as a work product (`POST /api/issues/{id}/work-products`, type `pull_request`) makes its URL available here,
such as a Bitbucket pull request's page. `issue` and `pr` are looked up only when a template reads them.

## Delivery

- Headers: `Content-Type`, `X-Paperclip-Event-Id`, `X-Paperclip-Event-Type`, then the webhook's own, its bearer token
  and its signature.
- Paperclip delivers events at least once. The plugin skips an event a webhook has already received, and receivers
  can use `X-Paperclip-Event-Id` to do the same.
- A request times out after 10 seconds. A failure (no answer, or a status outside 2xx) is retried by the
  `retry-deliveries` job with the same body: 5 attempts in all, 1, 2, 4 and 8 minutes apart. Failed deliveries wait
  in each company's plugin state (`pending-deliveries`). The job retries them for each company whose settings the host
  sends the worker (at start, and on each save), naming that company on every call: a job runs outside any host
  invocation, and the host admits such a call only for a company with saved settings.
- Each company's last 100 attempts are kept in plugin state (`delivery-log`), with status, error and next retry.

To verify a signature, compute `HMAC-SHA256(secret, raw request body)` as hex and compare it with the header after
`sha256=`.

## Limits

- Core events only; plugin events (`plugin.<id>.<name>`) aren't offered yet.
- Public endpoints only (see Endpoint URL).
