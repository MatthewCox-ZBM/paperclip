# Inbound script webhooks for the Event webhooks plugin

Date: 2026-12-08. Branch: `feature/inbound-script-webhooks` (from `feature/event-webhooks-plugin`).

## Goal

The Event webhooks plugin posts Paperclip events to outside endpoints. Add the opposite direction: an operator
creates an inbound webhook, gets a signed URL for it, and gives that URL to an outside integrator. A JSON POST to the
URL runs the webhook's inline bash or PowerShell script, with the request's query string and body available to the
script, as the same OS user as the Paperclip server, with environment variables the operator configured.

The settings page gets two tabs: **Outbound** (the existing settings) and **Inbound** (the new webhooks).

## Decisions

| Topic | Decision |
|---|---|
| Settings tabs | The plugin contributes its own `settingsPage` slot. The host adds a `PluginConfigForm` component to the plugin UI kit, so each tab shows the host's settings form for its own fields (with the secret picker, validation and save). |
| Caller response | The plugin checks the request and answers at once (202); the script runs after the answer. The caller does not get the script's output. |
| Request bodies | JSON only. The host route keeps the global JSON body parser. |
| Request signing | The signed URL always. Optional per webhook: a shared secret, with `X-Paperclip-Timestamp` and `X-Paperclip-Signature: sha256=<hex HMAC-SHA256 of "<timestamp>.<raw body>">`, which also stops replays. |
| Reachability | The operator exposes only `POST /api/plugins/paperclip.event-webhooks/webhooks/inbound` through a tunnel or a reverse proxy. |

## Host changes

1. **Query string to the plugin.** `PluginWebhookInput` gets `query` (as `PluginApiRequestInput` has). The route sends
   `req.query`. The delivery record does not store the query, because the signed URL's signature is in it.
2. **Plugin-chosen response.** `onWebhook` can return `{ status, body }`. The route answers with that status and body
   and records the delivery as `failed` for a 4xx or 5xx status. A thrown error still answers 502. Without a return
   value the route answers as before.
3. **`PluginConfigForm` in the plugin UI kit.** The host's settings form moves from `PluginSettings.tsx` to
   `ui/src/components/PluginConfigForm.tsx` with three new properties: `fields` (show and save only these top-level
   properties, and keep the others as saved), `prepareSave` (change the configuration before it is checked and saved)
   and `onSaved`. The plugin settings page uses it as before. The UI kit export reads the plugin and company from the
   plugin's bridge context, so a plugin can edit only its own settings.

## Plugin changes

- Manifest: capabilities `webhooks.receive` and `instance.settings.register`; `webhooks: [{ endpointKey: "inbound" }]`;
  a UI entry point and a `settingsPage` slot.
- Settings: `inboundBaseUrl` (the public origin of the tunnel or proxy) and `inboundWebhooks`, a list of
  `{ id, name, enabled, shell (bash | pwsh), script, timeoutSeconds, urlVersion, env[], requestSigningSecret }`.
  `id` is read-only in the form; the settings page fills in a random id when a new webhook is saved.
- Signed URL: `<inboundBaseUrl>/api/plugins/paperclip.event-webhooks/webhooks/inbound?hook=<id>&sig=<sig>`, where
  `sig` is base64url HMAC-SHA256 of `<companyId>:<id>:<urlVersion>` with a per-company signing key. The worker creates
  the key the first time it is needed and keeps it in company plugin state. Raising `urlVersion` changes one URL;
  replacing the key changes all of the company's URLs.
- Request check, in this order: JSON content type, a known enabled webhook, the URL signature (constant-time), then
  the request signature if the webhook has a secret. A failure answers 4xx and runs nothing.
- Script run: the script is written to a private temporary directory and run with `bash --noprofile --norc` or
  `pwsh -NoProfile -NonInteractive -File`, in its own process group, killed at its timeout. The raw body is on stdin
  and in `PC_BODY_FILE`. Request values are environment variables, never text put into the script:
  `PC_QUERY_<NAME>`, `PC_QUERY_JSON`, `PC_BODY_<KEY>` (top-level fields), `PC_WEBHOOK_ID`, `PC_WEBHOOK_NAME`,
  `PC_COMPANY_ID`, `PC_REQUEST_ID`. The base environment is `PATH`, `HOME`, `USER`, `LOGNAME`, `LANG` and `TZ`; the
  webhook's own variables (plain or secret) come next; names starting `PC_` are reserved.
- Limits: two runs at a time per webhook and eight per worker (429 above that); output kept to the last 4 KiB of
  stdout and stderr; the last ten runs per webhook kept in company state and shown on the Inbound tab.

## Deployment order

The plugin's settings page needs the host's `PluginConfigForm`. Update the Paperclip server first, then rebuild the
plugin. A plugin with the new settings page on an older server cannot show its settings.
