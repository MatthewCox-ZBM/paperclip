# Event webhooks

Posts the Paperclip events you choose to your own webhook endpoints (**outbound**). Each webhook has a URL, the events
it receives, and a JSON body template filled from the event, its issue and the issue's pull request.

Lets each signed-in member set up their own webhooks for the issues they can read, filled in with their own Paperclip
secrets (**personal**). See [Personal webhooks](#personal-webhooks).

Runs your bash or PowerShell script when an outside system posts JSON to a signed URL (**inbound**). See
[Inbound webhooks](#inbound-webhooks).

## Settings

Each company configures its own webhooks on the plugin's settings page, which has two tabs: **Outbound** and
**Inbound**. Each tab shows the host's settings form for its own fields (`PluginConfigForm` from the plugin UI kit), so
a save on one tab keeps the other tab's settings. The server must have that component: a server older than it can't
show this plugin's settings.

These company webhooks apply to everyone in the company: each receives every matching event, whoever it concerns. The
same two tabs also show on the **My webhooks** page, below the person's own webhooks, to whoever the host lets change
this plugin's settings (an instance admin, while the operator hasn't hidden plugin management): the host says so on
each page call (`actor.canManagePluginSettings`). Both places edit the same settings, and the host checks every save.
Other members see only their own webhooks there, and the plugin refuses them the Inbound tab's data and its **Replace
signing key** action. A server older than that flag sends none, so there only the settings page's Outbound tab works.

The Outbound tab:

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
Conditions on `event`, `webhook` and `owner` alone are tested first, so a busy event such as `issue.updated` costs no
issue or pull request lookup for the webhooks it doesn't match.

A value written `@<path>`, such as `@owner.userId`, compares with the value at that path instead of fixed text. When
that path is missing or null, `equals`, `starts_with`, `contains` and `includes` don't hold and `not_equals` does, so
`@owner.userId` never matches on a company webhook, whose `owner` is null. Any other value starting with `@` is text.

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
| `owner` | `userId`: the person a personal webhook belongs to; `null` on a company webhook |

`issue` also has `assigneeUserId`, `createdByUserId` and `responsibleUserId`: the people the issue names.

`secrets.*` can't be used in a body template or a condition: a failed delivery's body is kept as rendered in plugin
state for its retries, so a secret in it would be stored as plain text. Saving one is refused.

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

## Personal webhooks

Each signed-in member has a **My webhooks** page in each company they belong to (a link in the sidebar, at
`/<company>/my-webhooks`). There they set up their own webhooks with the company webhooks' fields. Only they can see or
change them: the page's data and actions act for the member the host names, never for one the page names. A person who
may change the plugin's settings also gets the company webhooks there, below their own (see [Settings](#settings)).

- **Events:** issue events only (`issue.*`). Before each send, and again before each retry, the plugin asks the host
  whether the member can read the issue (`ctx.issues.canUserRead`, capability `issues.read-access`), by the rules the
  host applies when they open it: active membership, private tasks, projects and channels. If they can't, or have left
  the company, nothing is sent and the retry is dropped.
- **Secrets:** the URL, header values, bearer token and signing secret may hold `{{ secrets.<key> }}`, the key of one
  of the company's personal secret slots (Company settings, Secrets). Each send reads the owner's own value
  (`ctx.secrets.resolveUserSecret`, capability `secrets.read-user-ref`), so two members using the same slot each send
  with their own value. The value is read at each attempt and never stored. The bearer token and signing secret must
  each be exactly one `{{ secrets.<key> }}`; typed-in text is refused, since plugin state isn't encrypted.
- **Grants:** the host gives the plugin a member's value only while that member grants it, slot by slot. The "Your
  secrets" section of the page shows each slot, whether the member stored a value, and a Grant or Revoke button. Only
  the member can grant or revoke (`/api/companies/:companyId/plugins/:pluginId/me/secret-grants`), and each change is
  in the activity log. A revoked grant stops every send and retry that uses it; such a failure isn't retried.
- **The body** never holds a secret (see Body templates).
- **Conditions about the person:** "assigned to me" is `issue.assigneeUserId` equals `@owner.userId`; "not my own
  action" is `event.actorId` not_equals `@owner.userId`.
- **Test:** "Send test" posts one sample event (no real issue, `payload: { "test": true }`) to a saved webhook with the
  member's own secrets, and records it in their log without a retry.
- **Storage:** company-scoped plugin state, keyed by member: `personal-webhooks:<userId>`, `personal-log:<userId>` (last
  100 attempts) and `personal-webhook-owners`; failed deliveries wait in the company's `pending-deliveries` with their
  owner and issue.

A private issue's events reach a member who can read it, but `issue` in their template is `null`: the plugin itself
isn't a member, and the host doesn't let it read private issues. Use `event.payload` for such events.

## Limits

- Core events only; plugin events (`plugin.<id>.<name>`) aren't offered yet.
- Public endpoints only (see Endpoint URL).
- At most 10 personal webhooks per member and company.
- Personal webhooks' retries, like company webhooks', run only in a company whose plugin settings have been saved once:
  the retry job can act only for such a company. An instance admin saves the settings page once for a new company.
- A member's personal secret reads are limited to 30 a minute per company: a send reads each slot it names once.

## Inbound webhooks

An inbound webhook has a signed URL. A JSON `POST` to the URL runs the webhook's inline script as the Paperclip
server's OS user, with the environment variables you configure. Anyone with the URL can run the script, with request
values they choose: give each URL only to the integrator that calls it, and write scripts that treat request values as
data.

### Reaching the server

Paperclip listens on `127.0.0.1` by default, so an outside system reaches it through your tunnel or reverse proxy.
Forward **only** `POST /api/plugins/paperclip.event-webhooks/webhooks/inbound`. In `local_trusted` mode every request
that reaches the server acts as the board, so forwarding anything more would give callers full board access. The host
records every inbound request's body and headers (`plugin_webhook_deliveries`), including refused ones, and doesn't
limit their rate: put a rate limit in the proxy.

### The Inbound tab

| Field | Meaning |
|---|---|
| Public base URL | The origin your tunnel or proxy gives the server, e.g. `https://hooks.example.com`. Signed URLs start with it. |
| ID | Read-only. Filled in with 128 random bits when you save a new webhook; part of the signed URL. |
| Name | Unique within the company; shown in the run history and the plugin's logs. |
| Enabled | Off: requests get 403 and nothing runs. |
| Shell | `bash` (`bash --noprofile --norc`) or `pwsh` (PowerShell 7: `pwsh -NoProfile -NonInteractive -File`). |
| Script | The inline script, up to 20,000 characters. |
| Timeout | 1 to 900 seconds (default 60). The script's process group gets SIGTERM, then SIGKILL 5 seconds later. |
| URL version | Raise it to replace this webhook's signed URL; the old URL stops working. |
| Environment variables | Each has a name and either a value or a Paperclip secret, resolved for each run and never stored by the plugin. Names starting `PC_` are the plugin's. |
| Request signing secret | Optional. See [Request signatures](#request-signatures). |

Above the form, each saved webhook shows its signed URL with a **Copy** button and its last 10 runs (outcome, time,
and the last 4,096 characters of stdout and stderr). **Replace signing key** gives every webhook of the company a new
URL at once.

### Signed URLs

`<public base URL>/api/plugins/paperclip.event-webhooks/webhooks/inbound?hook=<id>&sig=<sig>`, where `sig` is the
base64url HMAC-SHA256 of `<companyId>:<id>:<URL version>` with the company's signing key. The plugin creates the key
(32 random bytes) the first time it shows a URL and keeps it in company plugin state (`inbound-signing-key`); the
settings page never receives it. The host keeps the query string out of its request log and delivery records.

### What the script gets

The request's values are environment variables and files, never text put into the script:

| Variable | Value |
|---|---|
| `PC_QUERY_<NAME>` | Each query value (the first, for a repeated name), without `hook` and `sig`. |
| `PC_QUERY_JSON` | All query values as JSON (a repeated name as a list), without `hook` and `sig`. |
| `PC_BODY_<KEY>` | Each top-level field of a JSON object body: text as it is, other values as JSON. A field over 32 KiB is left out, and so is a field that would take these variables past 256 KiB in all. |
| `PC_BODY_FILE` | A file holding the raw body. The raw body is also on stdin. |
| `PC_WEBHOOK_ID`, `PC_WEBHOOK_NAME`, `PC_COMPANY_ID`, `PC_REQUEST_ID` | The webhook, its company and the host's id for the request. |

Names are upper-cased, with each character other than a letter, digit or `_` as `_` (`order-id` → `PC_QUERY_ORDER_ID`);
the first key to claim a name keeps it. The script also gets `PATH` and `TZ` from the worker and `HOME`, `USER`,
`LOGNAME` and `LANG` for the server's OS user, then the webhook's own variables. The server's other environment
(`DATABASE_URL` and the like) never reaches the worker, so never reaches a script.

```bash
# bash
echo "branch: $PC_QUERY_BRANCH"
ref=$(jq -r '.ref' "$PC_BODY_FILE")   # if jq is installed
```

```powershell
# PowerShell
$body = Get-Content $env:PC_BODY_FILE -Raw | ConvertFrom-Json
Write-Output "branch: $env:PC_QUERY_BRANCH, ref: $($body.ref)"
```

### Answers

| Status | When |
|---|---|
| 202 `{ status: "accepted", requestId }` | The checks passed and the script started. It runs on after the answer; its output goes to the run history, not the caller. |
| 401 | The URL's `hook` or `sig` is missing or wrong, or the request signature is missing, stale, wrong or replayed. |
| 403 | The webhook is disabled. |
| 415 | The body isn't JSON (`Content-Type: application/json`). |
| 429 | The webhook has 2 runs in progress, or the worker 8. |
| 500 | A secret of the webhook couldn't be read. |

### Request signatures

With a request signing secret, each request must also carry `X-Paperclip-Timestamp` (unix seconds, within 5 minutes of
the server's clock) and `X-Paperclip-Signature: sha256=<hex HMAC-SHA256 of "<timestamp>.<raw body>">`. The worker runs
a signed request once: the same signature again within 10 minutes gets 401.

```bash
ts=$(date +%s)
body='{"ref":"refs/heads/main"}'
sig=$(printf '%s.%s' "$ts" "$body" | openssl dgst -sha256 -hmac "$SECRET" -hex | sed 's/^.* //')
curl -X POST "$SIGNED_URL" -H 'Content-Type: application/json' \
  -H "X-Paperclip-Timestamp: $ts" -H "X-Paperclip-Signature: sha256=$sig" -d "$body"
```

### Limits

- JSON bodies only.
- Linux and macOS servers (scripts run in their own process group).
- The signatures already received are kept in the worker's memory: after a worker restart, a signed request still
  within its 5 minutes could run again. A worker shutdown stops the scripts running.
