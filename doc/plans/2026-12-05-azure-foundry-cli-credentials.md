# Claude on Azure Foundry through the operator's Azure CLI login

Status: phase 1 built, 2026-12-05. Decided: no instance switch or admin gate; Claude only.
Behaviour as built is in [AI-CONNECTIONS.md](../connections/AI-CONNECTIONS.md#azure-ai-foundry-through-the-hosts-azure-cli-sign-in-2026-12-05).

Changed from the proposal below while building:

- The proxy token is stable for the run's connection selection, not run-scoped or
  expiring: a warm harness session resumed by a later run keeps its environment
  (the cloud-trial proxy is stable for the same reason). Instead of revocation on
  run end, every request re-runs `aiConnectionService.select` with the run's own
  inputs (cached 30 s) and requires the same connection and grant. The run ID is
  therefore not needed.
- Phase 0 item 1: Claude Code called only `POST /v1/messages?beta=true`, streamed,
  with `anthropic-version`, `anthropic-beta` and `x-stainless-*` headers; the proxy
  forwards the first two.
- Phase 0 item 3: non-local environments are refused (`executionDriver` passed to
  `prepareManagedAiRuntime`); sandbox and SSH reach was not investigated.
- Phase 0 item 5: `az` through `execFile`, no new dependency.

## Goal

The operator runs `az login` once on the machine that runs the Paperclip server.
After that, agents on that Paperclip can call Claude deployed on Azure Foundry.

No agent ever receives:

- the operator's Azure CLI login, `~/.azure`, or `AZURE_CONFIG_DIR`,
- any credential that lets it run `az` or call Azure Resource Manager,
- a long-lived Azure credential of any kind.

## Decision (proposed)

Add an **Azure Foundry inference proxy** to the Paperclip server, built on the
same pattern as the cloud-trial proxy
([cloud-trial-proxy.ts](../../server/src/services/cloud-trial-proxy.ts),
mounted at `/api/internal/cloud-inference` in [app.ts](../../server/src/app.ts)).

The proxy works like this:

- **Only the server touches the CLI login.** The server process runs as the
  operator, so it is the only process that uses the Azure CLI login.
- **It holds the Entra token.** It mints an Entra ID token for Foundry from that
  login, caches it, and renews it before it expires.
- **It authenticates every forwarded request.** It adds the token to each
  request it forwards to the Foundry resource.

A run receives only two things:

- the proxy URL,
- a Paperclip-signed run token that the proxy accepts and Foundry does not.

Both reach Claude Code through the variables Paperclip already uses for a Messages
API gateway: `ANTHROPIC_BASE_URL` and `ANTHROPIC_AUTH_TOKEN`
([ai-provider-routing.ts](../../server/src/services/ai-provider-routing.ts),
`claude_local` branch). Every execution lane already allows both variables, so
this needs no allowlist change. Expired tokens are handled entirely in the
proxy, so no run can fail mid-way when one expires.

## What was verified

### Live tests

These were run 2026-12-05 against one Azure AI Services resource with Claude
deployments, using Claude Code 2.1.337 and Azure CLI 2.86.0. Each run used an
empty throwaway `HOME` and `CLAUDE_CONFIG_DIR`, as Paperclip's managed runs do.

| # | Claude Code setup | Result |
|---|---|---|
| A | `CLAUDE_CODE_USE_FOUNDRY=1`, no credential, no `AZURE_CONFIG_DIR` | Failed: Azure credential chain found nothing |
| B | Same as A, plus `AZURE_CONFIG_DIR=~/.azure` | Worked: Claude Code used the operator's `az` login itself |
| C | Foundry mode, `ANTHROPIC_FOUNDRY_AUTH_TOKEN` = Entra token | Worked |
| D | Foundry mode, only `apiKeyHelper` | Failed: Foundry mode ignores `apiKeyHelper` |
| E | `ANTHROPIC_BASE_URL=https://<resource>.services.ai.azure.com/anthropic`, `ANTHROPIC_AUTH_TOKEN` = Entra token | Worked: this is the env Paperclip's gateway route produces |
| F | Same URL, `apiKeyHelper` returning the Entra token | Worked |

Foundry facts established earlier with direct HTTP calls:

- **Where the API lives.** Model APIs answer only at the resource root
  (`https://<resource>.services.ai.azure.com`). A project URL (`…/api/projects/<p>`)
  rejects model tokens.
- **Token scope.** `https://cognitiveservices.azure.com/.default` tokens are
  accepted on `/anthropic/v1/messages`.
- **Role.** The caller needs the **Cognitive Services User** (or Foundry User)
  role on the resource.

### Code facts

- **Managed runs.** `prepareManagedAiRuntime` (`ai-connection-runtime.ts:230`):
  - it blanks inherited auth and endpoint variables,
  - it builds a throwaway home under `os.tmpdir()` (`managed-ai-runtime-env.ts:3-13`),
  - it rejects `CLAUDE_CODE_USE_FOUNDRY` in an agent's own env (`:249-261`).
- **Execution lanes.** Claude runs through the ACP lane (the default) or the CLI
  lane. It can run on local, ssh, sandbox or plugin targets.
  - **ACP lane:** inherits only an allowlist of host keys. It allows
    `ANTHROPIC_*` and drops any `AZURE_*` (`acpx-engine/execute.ts:605-660`).
  - **Runner:** the runner's Claude allowlist includes `ANTHROPIC_AUTH_TOKEN` and
    `ANTHROPIC_BASE_URL` (`paperclip-runner/src/drivers/acpx/environment.ts:17,23`).
  - **Plugin-runner Claude:** refuses any routing
    (`native-runtime/plugin-runner-credentials.ts:67-73`).
- **No mid-run refresh.** No credential passed to a Claude harness is renewed
  during a run today. The `claude-env` credential is static.
- **The cloud-trial proxy.** It is the closest existing pattern
  (`cloud-trial-proxy.ts`):
  - an HMAC-SHA256 run token checked with `timingSafeEqual`, with claims
    `{c: companyId, a: agentId, m: allowedModel}`;
  - per-run records and agent revocation in memory;
  - the proxy URL `${PAPERCLIP_API_URL || http://127.0.0.1:3100}/api/internal/cloud-inference/v1`;
  - an upstream `authorization: Bearer` added by the server;
  - the response streamed through `pipelineToResponse`.
  Today it is wired only to OpenCode.
- **The AWS MCP minter.** It caches minted credentials and re-mints them 5 minutes
  before expiry (`connectors/aws/mcp-credentials.ts`). That is a token-cache
  pattern to reuse.
- **Routing storage.** Routing lives in JSONB at `tool_connections.config.ai.routing`.
  There is no DB enum, so adding a kind needs no migration.
- **No Azure code yet.** Paperclip has no Azure CLI or Entra token code today.
  `workload-identity.ts` plans Azure federation later, for control-plane use only.

## Options considered

| Option | How the agent gets access | Verdict |
|---|---|---|
| 1. Pass `AZURE_CONFIG_DIR` to runs (test B) | Claude Code runs `az` with the operator's login | **Rejected.** The agent gets the operator's whole Azure identity and could run any `az` command. |
| 2. Mint a token at run start into `ANTHROPIC_AUTH_TOKEN` (tests C, E) | The agent holds a real Entra token | **Rejected as the main design**, though it could be a stopgap. `az` returns cached tokens that may have only about 5 minutes left. Nothing renews them during a run, so long runs fail with 401. The token also works against every Cognitive Services resource the operator can reach until it expires. |
| 3. `apiKeyHelper` that asks Paperclip for the token (test F) | The agent fetches a real Entra token every 5 minutes | **Rejected.** It solves renewal, but the agent still holds real Entra tokens. It also adds a helper script to the managed Claude settings, and nobody has checked that the ACP lane honours it. |
| 4. Server proxy (this plan) | The agent holds only a Paperclip run token | **Chosen.** No Azure token reaches the agent, renewal is central, and it reuses the existing gateway env and the cloud-trial proxy pattern. |
| 5. Native Foundry mode plus a proxy (`CLAUDE_CODE_USE_FOUNDRY=1`, `CLAUDE_CODE_SKIP_FOUNDRY_AUTH=1`) | Same as 4 | **Not needed.** It would add Foundry keys to three allowlists and the strip lists for no gain. The custom-endpoint mode (test E) already works. |

## Design

### Connection model

Add a routing kind `azure_foundry` in
[ai-provider-routing.ts](../../packages/shared/src/ai-provider-routing.ts).

The connection stores:

- `kind: "azure_foundry"`, `protocol: "messages"`;
- `auth: "azure_cli"`, a new auth value meaning "the Paperclip host's Azure CLI
  login". No secret is stored, the same as `auth: "none"` today;
- `baseUrl`: the resource endpoint
  `https://<resource>.services.ai.azure.com`;
- `tenantId` (optional): the Entra tenant to mint tokens from, for hosts signed
  in to several;
- `models`: the Foundry deployment names the agents may use. Foundry routes
  requests on these.

Validation rules:

- The URL must be https and the resource root. Reject `/api/projects/` paths with
  a clear message, because that URL rejects model tokens.
- The tenant must be a tenant ID or domain.
- At least one model must be listed.

The provider is `anthropic` and the method is `api_key`. These satisfy the
existing provider and endpoint matching rules (`ai-connections.ts:256-263`).

Wiring into the shared layer:

- `isAiRoutingCompatible` accepts `azure_foundry` with `claude_local` only in
  phase 1.
- Add a catalog entry `app-definitions/azure-foundry.json` ("Azure AI Foundry
  (Claude)") with no credential field.
- Map `aiConnectionCatalogSlug` to `azure-foundry`.

### Credential source: the server's Azure CLI login

Add a new service, `server/src/services/azure-cli-credential.ts`. It:

- gets a token for `https://cognitiveservices.azure.com/.default` by running
  `az account get-access-token --scope … --output json [--tenant …]`
  - with `execFile` and no shell, and a timeout,
  - or through `@azure/identity`'s `AzureCliCredential` (decide in phase 0);
- caches tokens per tenant, renews them 5 minutes before `expires_on`, and lets
  concurrent requests share one fetch (the AWS MCP minter does this);
- gives each failure a fixed message:
  - `az` missing,
  - not signed in,
  - timeout,
  - no usable token.

  `az` output never reaches logs or responses;
- runs only on the server host. It is never exported to run environments.

### The proxy

Add a new route, mounted at `/api/internal/foundry-inference` in `app.ts`. It is
modelled on `cloud-inference`.

**Inbound:**

- `POST /v1/messages`.
- `POST /v1/messages/count_tokens`, only if phase 0 shows Claude Code calls it and
  Foundry serves it.
- Everything else returns 404.

**Run token:**

- HMAC-signed, as the cloud-trial token is, but with more claims:
  `{c: companyId, a: agentId, r: runId, n: connectionId, exp}`.
- It is revoked when the run ends (in-memory record and cleanup, like
  `activeRunTokens`).
- `exp` covers the run's longest allowed duration, so a server restart does not
  strand a live run.

**Checks before forwarding:**

1. the signature is valid and the token has not expired or been revoked;
2. the connection still exists, is still `azure_foundry`, and is still granted
   to the agent;
3. the request's `model` is in the connection's `models` (the cloud-trial
   `allowedModel` check);
4. the body fits a size limit.

**Upstream:**

- Send to `{baseUrl}/anthropic/v1/messages` with
  `Authorization: Bearer <cached Entra token>`.
- Pass through `anthropic-version` and `anthropic-beta`.
- Drop every inbound credential header and refuse redirects.
- Stream the response through `pipelineToResponse`, with an abort on client
  disconnect and a request timeout.

**Expired or revoked token:**

- On HTTP 401 from Foundry, drop the cached token, mint a new one, and retry once.
- This is possible because the request body is buffered, within the size limit.

**429:**

- Pass `retry-after` through. Claude Code's own retry handles it.

**Redaction:**

- Register the run token and the Entra token as secret values, as
  `secretValues` does in the cloud-trial proxy.
- Log status codes, never bodies.

### Run wiring

**`prepareManagedAiRuntime`:**

- For `auth: "azure_cli"` there is no credential reference. This is the
  `noAuth` path today (`:296`).
- Instead, ask the proxy service for a run token, and register cleanup to revoke
  it.
- This needs the run ID, and the function's input has none today. Phase 0 must
  confirm the call site (`heartbeat/execution-configuration.ts:245`) can pass it.

**`managedProviderRouting`**, for `azure_foundry` with `claude_local`, sets:

- `ANTHROPIC_BASE_URL` to the proxy URL reachable from the run's execution target;
- `ANTHROPIC_AUTH_TOKEN` to the run token;
- `ANTHROPIC_MODEL` and the default-model variables to the chosen deployment;
- `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1`.

This is the same shape as test E, with Paperclip in the middle.

**Session identity:** fold in the connection ID, never the token.

**Billing and quota in `claude_local`:**

- `execute.ts:168-178`, `acp-billing.ts:12`, `quota.ts:550` and
  `adapter-utils/billing.ts:38` must treat `azure_foundry` as metered
  gateway usage.
- They must skip the Anthropic OAuth usage call.

### Where the proxy must be reachable

**Local target:** `PAPERCLIP_API_URL || http://127.0.0.1:3100`, as the cloud-trial
proxy uses.

**SSH and sandbox targets** need the server URL reachable from the remote side:

- Sandboxes already reach the Paperclip API through the HTTP bridge
  (`claude-local/src/server/execute.ts:771-784`).
- It is not yet known whether that bridge forwards `/api/internal/*` and
  streamed responses (phase 0).
- Until confirmed, phase 1 refuses `azure_foundry` for non-local targets with a
  clear configuration error.

**Plugin-runner Claude** refuses routing today, so this is out of scope for
phase 1.

### Access control

An Azure CLI login belongs to the host. Every company on the instance would
otherwise share the operator's Azure identity. So:

- Creating or editing an `azure_foundry` connection needs an instance-level
  switch, `PAPERCLIP_AZURE_CLI_CREDENTIALS=enabled`, off by default.
- It also needs instance-admin rights. How Paperclip models instance admins is
  not yet known (phase 0).
- The connection detail and test views show which Azure account and tenant the
  host is signed in to, and whether its login works. They never show the token.

## Changes by phase

### Phase 0: confirm the open points (spike, no merge)

1. **Claude Code's calls to a custom base URL.** Run a throwaway local proxy
   that logs request paths in front of Foundry. Find out:
   - which endpoints Claude Code calls (`/v1/messages`, `count_tokens`,
     `/v1/models`?);
   - whether it streams SSE;
   - which headers it sends.
   Repeat on both the CLI and ACP lanes.
2. **Run ID at the call site.** Confirm `heartbeat/execution-configuration.ts`
   can pass the run ID into `prepareManagedAiRuntime`.
3. **Sandbox and SSH reach.** Check whether those targets can reach
   `/api/internal/foundry-inference` with streaming, through the HTTP bridge or
   `PAPERCLIP_API_URL`.
4. **Instance-admin model.** Find out how Paperclip models instance admins for
   the access check.
5. **Token source.** Choose between `az` through `execFile` and
   `@azure/identity`. Compare the dependency weight against free
   managed-identity support later.

### Phase 1: shared schema and catalog

- `packages/shared/src/ai-provider-routing.ts`:
  - kind `azure_foundry`, auth `azure_cli`, field `tenantId`;
  - the validation rules above;
  - `isAiRoutingCompatible`, `aiConnectionCatalogSlug` and
    `aiProviderSetupPreset`.
- `packages/shared/src/ai-connections.ts:257-263`: matching rules, and treat
  `azure_cli` like `none` for credential requirements.
- `packages/shared/src/app-definitions/azure-foundry.json`, and its entry in
  `app-definitions.ts`.
- Telemetry `routing_kind`: falls back to `"other"`
  (`posthog-direct/enum-fallbacks.generated.ts`). The generator's input is not in
  this repo.

### Phase 2: server credential service

- `server/src/services/azure-cli-credential.ts`, as described above.
- A "Test connection" path, like `ai-api-key-test.ts`. It mints a token and sends
  a one-token `POST /anthropic/v1/messages` to the first deployment.

### Phase 3: the proxy

- `server/src/services/foundry-inference-proxy.ts` and its route, mounted in
  `server/src/app.ts`.
- Run-token signing and verification, sharing or extracting the cloud-trial HMAC
  helpers rather than copying them.

### Phase 4: run wiring

- `server/src/services/ai-connection-runtime.ts`: the `azure_cli` branch, run
  token, and cleanup.
- `server/src/services/ai-provider-routing.ts`: the `azure_foundry` projection.
- `server/src/services/ai-connections.ts` (`:216, 565, 666, 807, 868, 989`):
  - the credential is `""` for `azure_cli`;
  - no secret is stored;
  - selection carries the routing.
- `server/src/routes/ai-connections.ts:347-355`: save with no key, and do the
  access check.
- Strip lists: `ai-connection-runtime.ts:53-106`,
  `agent-ai-connection-default.ts:16`, `adapters/registry.ts:161`.
- Billing and quota in `packages/adapters/claude-local`.
- Refuse non-local targets and plugin-runner until phase 0 item 3 is resolved.

### Phase 5: UI and API

- `ui/src/components/ai-connections/AiProviderSetup.tsx`: an "Azure AI Foundry
  (Claude)" option with:
  - resource URL, tenant and deployments;
  - no key field;
  - the role and `az login` guidance;
  - a Test button.
- `ManagedAiConnectionDetails.tsx`, `ui/src/lib/utils.ts:148`,
  `AgentBulkSettingsSheet.tsx:50` and `useConnectionModels.ts`: models come from
  the stored deployments, not `/v1/models`.
- `FastResponseSettings.tsx` and `fast-response-provider.ts`: decide whether fast
  responses may use `azure_foundry`. Excluded in phase 1.
- OpenAPI reuses the zod schemas (`routes/openapi.ts`), so check that it
  regenerates.

### Phase 6: tests and docs

**Unit tests:**

- Schema validation, including resource-root and tenant rules.
- `managedProviderRouting` projection.
- The credential cache, with a fake `az` on `PATH`:
  - renewal near expiry;
  - one shared fetch for concurrent requests;
  - fixed failure messages that never contain `az` output.

**Proxy tests:** against a stub upstream, covering:

- auth, tampered, expired and revoked tokens;
- path and model allowlists;
- streaming passthrough;
- refresh and retry on 401;
- `retry-after`;
- no token in logs.

**Integration:**

- `claude_local` CLI and ACP lanes against a stub upstream.

**Live (opt-in):**

- One real run against a Foundry resource, with `az login` on the host.

**Docs:**

- Operator setup: `az login`, the role, enabling the switch, creating the
  connection.

## Later

- **Other harnesses.**
  - `codex_local` through Foundry's OpenAI v1 (`/openai/v1` responses), via the
    same proxy and token cache.
  - `opencode_local` and `pi_local`.
- **Hosted Paperclip.** Replace the Azure CLI source with managed identity, or
  with workload identity federation through `workload-identity.ts` once Azure is
  wired there. The proxy and run wiring stay the same; only the token source
  changes.
- **Plugin-runner support.**

## Grounding ledger

| Claim | Status |
|---|---|
| Live test results A–F | Observed 2026-12-05 |
| Code references in "What was verified" | Observed (file and line read) |
| Claude Code docs: Foundry variables, `apiKeyHelper` sent as both `Authorization` and `x-api-key`, 5-minute helper cache | Observed in code.claude.com docs |
| Whether Claude Code re-reads `ANTHROPIC_AUTH_TOKEN` mid-session | Unknown (not needed: the run token does not expire mid-run) |
| Endpoints and headers Claude Code uses on a custom base URL | Unknown (phase 0 item 1) |
| Whether the run ID is available to `prepareManagedAiRuntime` | Unknown (phase 0 item 2) |
| Whether sandbox and SSH targets can reach the proxy with streaming | Unknown (phase 0 item 3) |
| Paperclip's instance-admin model | Unknown (phase 0 item 4) |
| Whether Foundry serves `count_tokens` and `/v1/models` | Unknown (phase 0 item 1) |
