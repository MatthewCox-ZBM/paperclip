# Azure AI Foundry support in this fork: handoff notes

Status (2026-12-06): built on branch `feature/azure-foundry-cli-credentials`, 56 commits on upstream `master`
`fef137913`. Fork `master` was fast-forwarded to `1e447a7cc`, and the branch was kept. The operator's local Paperclip
runs that build: a git-ref managed install of `1e447a7ccb34` that reports version `0.3.1`. The seven later commits
(these notes, then the cost of tools' Foundry calls, plan `doc/plans/2026-12-06-foundry-tool-cost-metering.md`) are
local: not pushed, not on `master`, not installed.

Read this before changing anything Foundry-related. Upstream calls nothing here a "plugin". The work is built-in
Foundry support across `shared`, `server`, `ui` and `cli`, plus one plugin package: the connection pool router.

## 1. What it gives operators

| Capability | Where | Verified |
|---|---|---|
| Claude agents (legacy `claude_local` and New Runner ACPX Claude) run on Foundry deployments through Paperclip's proxy, using the host's `az login`. No stored key; agents never receive the sign-in. Local environments only. | Agent → AI connection | Live |
| A connection's deployments are the agent's model choices; tasks can override with another deployment | Agent model, task override | Live |
| Host sign-in health: connection flagged `azure_cli_unavailable` when `az` can't issue a token; account panel shows the Azure user and tenant; **Check again** | Connection → Account | Live |
| Runs billed to biller `azure_foundry` and priced at Anthropic list prices | Costs | Live |
| Per-deployment tokens- and requests-per-minute limits, projected as a refilling bucket | Costs → Providers → Anthropic → Quota; **Check usage** | Live, plus measured |
| Fast responses and responsibility summaries on a Foundry Claude deployment | Fast responses settings | Live |
| Decisions on a Foundry decision deployment, such as Microsoft-Decision-1 | Decision model settings | Live (only the setup test calls decisions in this release) |
| Prompt injection checks on a Foundry Claude deployment | Prompt injection settings | Live |
| Foundry connections as connection pool members; usage-aware pools skip busy deployments, with skip reasons recorded | Connectors → AI connection pool | Live (experimental) |
| Import Azure's daily charges for the whole Foundry resource as provider-reported costs | Costs → Finance → **Import Azure costs** | Live |
| Foundry calls made by tools inside a run (browser-testing's typing and judgments) go through Paperclip and are recorded as costs on the run, naming the tool | Run environment; Costs and the agent's cost panel ("via <tool>") | Tests only; the npm-distros side is not built |

## 2. Architecture

### Connection model (`packages/shared/src/ai-provider-routing.ts`)
- Routing kind `azure_foundry`. It must use `protocol: "messages"` and `auth: "azure_cli"`, and stores no credential
  (`aiRoutingStoresCredential` is false for `azure_cli`).
- Fields:
  - `baseUrl`: the resource root, `https://<resource>.services.ai.azure.com`, path `/`. Project URLs are rejected.
  - `tenantId`: optional Entra tenant ID or domain.
  - `decisionDeployment`: optional; must not also be listed in `models`.
  - `models`: the Claude deployment names; at least one is required.
- `aiRoutingBiller(routing)` returns `"azure_foundry"`. `AZURE_FOUNDRY_QUOTA_SOURCE = "azure-foundry-rate-limits"`.
- Catalog entry: `packages/shared/src/app-definitions/azure-foundry.json` (slug `azure-foundry`, keyless).
- Connections are per company. A connection is the only way Paperclip knows which Azure resource a company uses.

### Azure CLI tokens (`server/src/services/azure-cli-token.ts`)
- `createAzureCliTokenSource({ scope })` runs `az account get-access-token --scope <scope> [--tenant <t>]`. It caches
  each tenant's token until it has 5 minutes left, shares concurrent fetches, and repeats a failure for 30 s unless
  `recheck`. Failure codes: `azure_cli_missing`, `azure_cli_signed_out`, `azure_cli_timeout`,
  `azure_cli_invalid_response`. `signInState()` reports the last attempt without starting `az`.
- `FOUNDRY_TOKEN_SCOPE = https://cognitiveservices.azure.com/.default`. `getDefaultAzureCliTokenSource()` serves
  inference and drives connection health.
- `AZURE_MANAGEMENT_TOKEN_SCOPE = https://management.azure.com/.default`. `getAzureManagementTokenSource()` serves the
  cost import only. It is kept separate so a billing permission failure never marks connections unhealthy.

### Agent runs
- `server/src/services/ai-connection-runtime.ts` (`prepareManagedAiRuntime`):
  - Refuses non-local execution drivers.
  - Requires the agent's model to be one of the connection's deployments; it defaults to the first.
  - Checks the host sign-in first.
  - Projects `ANTHROPIC_BASE_URL`, the proxy, and `ANTHROPIC_AUTH_TOKEN`, a Paperclip-signed per-run token from
    `issueFoundryProxyAccess`.
- `assertManagedAiProjectAuth` refuses an agent whose own `adapterConfig.env` sets a provider route
  (`ai_connection_incompatible`). The list is `ANTHROPIC_BASE_URL`, `OPENAI_BASE_URL`, `XAI_BASE_URL`,
  `CLAUDE_CODE_USE_BEDROCK`/`VERTEX`/`FOUNDRY`, `PAPERCLIP_*_PROVIDERS`, `OPENCODE_CONFIG*`,
  `GOOGLE_GEMINI_BASE_URL` and `ANTHROPIC_BEDROCK_BASE_URL`. It runs at **Test connection** and at run start, not on
  save. Converting an env-configured agent means deleting `CLAUDE_CODE_USE_FOUNDRY` (and the now-useless
  `ANTHROPIC_FOUNDRY_BASE_URL`) from its env.
- Proxy: `server/src/services/foundry-inference-proxy.ts` and `server/src/routes/foundry-inference.ts`.
  - Mounted in `server/src/app.ts` at `FOUNDRY_INFERENCE_PROXY_PATH = /api/internal/foundry-inference`, before
    `actorMiddleware`, because the run token isn't an agent key.
  - Each request re-admits the run's connection selection against the database and only allows that connection's
    deployments.
  - Forwards to `<resource>/anthropic/v1/...` with an Entra token, renewing once on a 401.
  - Forwards only `content-type` and `retry-after` response headers.
  - Calls `recordFoundryRateLimits` on every response, 429s included.
- Billing on Claude lanes (`packages/adapters/claude-local/src/server/execute.ts`, `acp-billing.ts`,
  `heartbeat/runtime-execution.ts`): biller from `aiRoutingBiller`, billing type `metered_api`.
- The service-wide `CLAUDE_CODE_USE_FOUNDRY=1` (in the operator's `foundry.conf` drop-in) doesn't pull managed
  Foundry runs off the proxy; this was observed live.

### Server-side Foundry calls
- `server/src/services/foundry-server-auth.ts`: `foundryServerAuth(routing, {tokens, fetch})` returns a token plus a
  fetch that renews once on a 401. `foundryTokenUnavailableReceipt()` produces the `provider_auth_failed` receipt.
- Fast responses: `fast-response-provider.ts` posts to `<resource>/anthropic/v1/messages` with a bearer token.
- Decisions: `foundry-decision-model.ts` posts `{model, state, questions}` to
  `FOUNDRY_DECISION_PATH = /providers/microsoft/v1/systemone`. That route works only at the resource root.
  `decisionModelForConnection` and `FixedDecisionProvider` are in shared `decision-models.ts`.
- Prompt injection checks: `prompt-injection-provider.ts` uses `createAnthropic` with the resource's `/anthropic/v1`.
  Migration `packages/db/src/migrations/0519_far_patriot.sql` adds `prompt_injection_invocations.biller`.

### Host sign-in health (`server/src/services/foundry-host-sign-in.ts`)
- `FOUNDRY_HOST_SIGN_IN_REASON = "azure_cli_unavailable"`.
- `withFoundryHostHealth` overlays connection health from `signInState`.
- `checkFoundryHostSignIn` does an explicit recheck and reads the user and tenant from the token's claims.
- `foundryHostSignInFailure` returns a 422 with details `{code: azure_cli_unavailable, azureCli: <code>}`.
- Used in run preparation, `heartbeat/execution-configuration.ts`, `recovery/stranded-notice.ts` and
  `recovery/service.ts`, and the UI's `AiConnectionAccountDetails.tsx` (**Check again**).

### Pricing
- `server/src/services/anthropic-pricing.ts`: `ANTHROPIC_LIST_PRICE_BILLERS` = {`anthropic`, `azure_foundry`}.
  Bedrock remains unpriced.
- `server/src/services/provider-usage.ts`: `rateCardReceipt(...)` serves fast responses and screening.
- Decisions: 4.2¢ per million tokens when Foundry reports `microsoft-decision-1`, otherwise 5¢ per million (Azure
  retail).

### Rate limits and quota (`server/src/services/foundry-rate-limits.ts`)
- Reads `x-ratelimit-{limit,remaining,renewalperiod}-{tokens,requests}` and `x-ratelimit-key` (the deployment). The
  `reset-*` headers are 0 on Foundry.
- Observations are in-memory per server process and lost on restart.
- Each reading is projected as a token bucket refilling at `limit / renewal` per second:
  - "About N of M left";
  - `resetsAt` is when the bucket is full;
  - once the observed use has refilled, only the limit is reported.
- A renewal period of 0 is treated as 60 s.
- Consumers: `quota-windows.ts` (`foundryQuotaResults`, the Anthropic quota card), Check usage (the `probeUsage`
  Foundry branch in `ai-connections.ts`, `supportsAiConnectionUsage` in shared `ai-connection-usage.ts`), and the
  router.

### Connection pools and the router plugin
- `server/src/services/ai-connection-router.ts`:
  - `poolMemberRuntimeConfig(member, adapterType, {overrides, routing})` limits Foundry members to their deployments.
  - `memberRoutings(companyId, members)`.
  - `readsUsageLocally(routing)`: Foundry usage skips the 60 s usage cache in allocation and in `inspect`.
  - `resolve({ advanceRotation: false })` is used by `agent-harness-verification.ts` (task key `lifecycle:<op>`).
  - Plugin skip reasons are filtered to offered members, stripped of control characters, limited to 200 characters,
    and land in run notes, `ai_connection.pool_selected` activity and `AiConnectionPoolExhausted.skippedNotes`.
- Plugin `packages/plugins/plugin-connection-pool-router` (ID `paperclip.connection-pool-router`, capability
  `ai.connections.route`):
  - Rotation continues after the last member used; a pinned task is offered only its member.
  - Round robin takes the first candidate.
  - Usage-aware mode skips limits at or above the threshold that are account-wide or scoped to the member's model.
    An unknown reading never blocks.
  - A pinned task moves only when its member is exhausted.
  - When every member is skipped, the result is exhausted until the earliest reset, or now plus 60 s.
- Pools need `PATCH /api/instance/settings/experimental {"enableAiConnectionRouters": true}`. The plugin is not in the
  packaged release: build it with `pnpm --filter @paperclipai/plugin-connection-pool-router build`, then
  `paperclipai plugin install <repo>/packages/plugins/plugin-connection-pool-router`.

### Azure cost import
- Shared `packages/shared/src/accounting.ts`: `importProviderCostsSchema` is a discriminated union. It is either an
  organization report (`openai`/`anthropic`, `secretId`, `accountId`, `scopeIds`) or
  `{provider: "azure_foundry", connectionId, from, to}`, with up to 31 completed UTC days and `to` exclusive.
  `ProviderCostImportResult` is also defined there.
- `server/src/services/azure-foundry-costs.ts`:
  - `foundryResourceSubdomain(baseUrl)` accepts `*.services.ai.azure.com`, `*.cognitiveservices.azure.com` and
    `*.openai.azure.com`.
  - `locateFoundryResource` queries Resource Graph (`2022-10-01`) on `properties.customSubDomainName`.
  - `fetchAzureFoundryDailyCosts` uses Cost Management `query` (`2023-11-01`): `ActualCost`, `Daily`, filtered by
    `ResourceId` (lower-cased) and `ChargeType` Usage, with the `Cost`, `UsageDate` and `Currency` columns.
  - USD only. Missing days count as 0. A 429 reports the largest `*retry-after` header. A 401 forgets the token.
  - `importAzureFoundryDailyCosts` keys snapshots by provider `azure_foundry`, `accountId` = subscription and
    `scopeId` = resource name.
- `server/src/services/provider-billing-import.ts`: `applyProviderDailyCosts(db, companyId, {provider, accountId}, ...)`,
  plus `snapshotRevisions` and `readBoundedJson`. Re-imports record differences as corrections. Finance events carry
  `metadataJson.source = provider_cost_report`, which `finance.ts` excludes from spend and budgets.
- `server/src/routes/costs.ts` sends `azure_foundry` requests to the Azure importer (company owner/admin, or local
  board). `openapi.ts` describes it.
- UI: `ui/src/components/AzureFoundryCostImport.tsx`, on the Costs page Finance tab.
- Azure bills per resource and its billing lines name no deployment or caller, so a shared resource reports everyone's
  charges.

### Runs from before the Foundry connection
- Agents that reached Foundry through Claude Code's own settings before the company used a Foundry connection were
  reported as `anthropic` / `subscription_included`, so their charges cost nothing. Their runs' `usage_json` still
  holds the cost Claude Code reported (`cacheAdjustedCostUsd`, `costUsdExact`, `costUsd`, and `usageByModel`).
- `reclassifyFoundryRunCosts` (`server/src/services/azure-foundry-costs.ts`), route
  `POST /companies/:companyId/accounting/foundry-reclassifications` (owner/admin or local board), CLI
  `paperclipai cost foundry:reclassify --payload-json '{"connectionId":…,"from":…,"to":…,"reason":…,"dryRun":false}'`.
  `dryRun` defaults to true.
- It re-records each such agent charge in [from, to) as `azure_foundry` / `metered_api` at the cost its run reported,
  split per model by `runCostCharges` (`run-cost-accounting.ts`), the function run accounting records charges with.
  Each charge gets a `cost_adjustments` row; `reported_cost_cents` keeps the receipt's 0, so `accounting/inspect` finds
  no `receipt_mismatch`. One activity entry, `accounting.foundry_costs_reclassified`, records the batch.
- Skipped and listed: runs without a reported cost, runs whose receipt never arrived, and charges whose model or
  tokens differ from the run's usage.
- The cause is fixed in the adapter: `claudeEnvCloudRoute` (`packages/adapters/claude-local/src/server/billing-identity.ts`)
  reads `CLAUDE_CODE_USE_FOUNDRY` beside the Bedrock switch, and both the local run (`execute.ts`) and the ACP run bill
  through `resolveEnvBillingIdentity`, so a run that Claude Code's own Foundry settings send to Foundry is recorded as
  `azure_foundry` / `metered_api` at its reported cost. On 2026-12-10 the HL7 company's 6,088 earlier charges
  (2026-11-10 to 12-10, $24,035.89) were reclassified.

### Tools inside a run (plan `doc/plans/2026-12-06-foundry-tool-cost-metering.md`)
- `server/src/services/foundry-tools-access.ts`: `FOUNDRY_TOOLS_PROXY_PATH = /api/internal/foundry-tools`,
  `FOUNDRY_TOOLS_ENV` (`PAPERCLIP_FOUNDRY_TOOLS_URL`, `PAPERCLIP_FOUNDRY_TOOLS_TOKEN`, `PAPERCLIP_FOUNDRY_RESOURCE`),
  `issueFoundryToolsAccess`, `readFoundryToolsGrant`. The token (`pcfoundrytools_v1.`) is the harness grant plus
  `runId`, signed with `foundryProxySigningKey(env, "tools")`. Because it names the run, it differs on every run:
  `managedAiSessionFingerprintConfig` (`packages/adapter-utils/src/managed-ai-runtime-env.ts`) replaces it with a
  placeholder, so a Foundry agent's next run on the same task can resume its session. Before that, every Foundry run
  reported "effective run configuration changed: adapter config" and started fresh.
- `ai-connection-runtime.ts`: `prepareManagedAiRuntime` takes `runId`; with Foundry routing and a run it adds the three
  variables. They are in `AI_AUTH_ENV_KEYS`. `heartbeat/execution-configuration.ts` passes `run.id`.
- `server/src/services/foundry-tools-proxy.ts` (route `routes/foundry-tools.ts`, mounted in `app.ts` before
  `actorMiddleware`):
  - Paths `/<tool>/anthropic/v1/messages` (connection `models`) and `/<tool>/providers/microsoft/v1/systemone`
    (`decisionDeployment`); `<tool>` matches `COST_EVENT_TOOL_PATTERN`.
  - Refuses unless the run is `running` for the token's agent, then re-admits the selection
    (`createFoundryProxyAdmission`, shared with the harness route).
  - Forwards with `foundryServerAuth`; records rate limits; meters JSON and SSE answers (`AnthropicStreamUsage`).
  - `foundryToolCharge`: Claude priced by `priceAnthropicReceipt`, decisions by `priceMicrosoftDecision`
    (`microsoft-decision-pricing.ts`, also used by `decision-model-provider.ts`).
  - Cost event: `heartbeatRunId`, ledger scope from `usage_json.ledgerScope`, biller `azure_foundry`, `tool`,
    idempotency key `foundry-tools:<run>:<uuid>`. A failed write logs `foundry_tools_cost_write_failed` and still
    returns the answer.
- `cost_events.tool` (migration `0520_wise_supreme_intelligence.sql`, listed in `MIGRATIONS_WITH_TOP_LEVEL_STATEMENTS`):
  partial index `cost_events_company_tool_occurred_idx`, check `cost_events_tool_check` (agent usage only, pattern).
  Shared `costEventFields.tool`; the service schema allows only null. `createCostEventInTransaction` hashes `tool` only
  when set, so older receipts keep their hash. `byAgentModel` groups by `tool`; UI helpers `agentModelCostRowKey` and
  `agentModelCostRowDetail` in `ui/src/lib/utils.ts`.

### UI touch points
- `AiProviderSetup.tsx`: the Foundry fields are endpoint, Entra tenant and decision deployment. The deployment names
  field is passed as `extra` to `ConnectionAccessDefaults` and is hidden behind **Change** (bug; see section 7).
- Other components:
  - `ManagedAiConnectionDetails.tsx`, `AiConnectionAccountDetails.tsx`;
  - `AiConnectionUsagePanel.tsx`, which shows minute windows as "1m";
  - `ProviderQuotaCard.tsx` ("Quota") and `AccountQuotaPanels.tsx` ("Last observed", sign-in messages);
  - `AiConnectionPoolConnector.tsx`, where Foundry members start on the first deployment with a datalist of
    deployments;
  - `DecisionModelSettings.tsx`, `PromptInjectionPreventionSettings.tsx`;
  - `ui/src/lib/utils.ts`, which supplies display names.

### CLI and installer changes
- `cli/src/install-store.ts` and `cli/src/checks/managed-install-check.ts`: `managedShimTargetsAnotherHome` lets
  `doctor` and `paperclipai run` start a second `PAPERCLIP_HOME`.
- `cli/src/commands/install.ts` (`installGitPayload`): a git-ref install now stages what `scripts/release.sh` stages
  before packing:
  - `scripts/prepare-server-ui-dist.sh` (server `ui-dist`);
  - `stageReleaseSkills` (copies `skills/` into `server`, `adapters/claude-local` and `adapters/codex-local`);
  - `scripts/release-package-map.mjs set-version <cli version>` (one version for every package, so the plugin SDK
    pin resolves);
  - `npm pack --ignore-scripts` for bundled packages.

  Upstream's installer lacks all four, so `install --ref` of current upstream source fails.

## 3. Facts verified against Azure (2026-12-05/06)
- Bearer tokens for both `cognitiveservices` and `ai.azure.com` audiences work at the resource root, and fail under a
  project URL.
- Rate-limit headers:
  - The capacity unit is 1 request plus 1,000 tokens per minute.
  - About 100 tokens are deducted per request admission, whatever `max_tokens` is.
  - The bucket refills continuously at `limit/60` per second. A 40-request burst on a 573-requests-per-minute
    deployment refilled about 9.4 per second and was full about 4 s later.
- Claude is billed through Anthropic Marketplace plans (`claude-<model>-ccu-plan`, `claude-ccu-azure-hosted-plan`,
  `claude-ccu-anthropic-hosted-plan`) in $0.01 CCU units. Billed amounts equalled Anthropic list prices (ratio
  1.000–1.018), and most cost sits on the shared `claude-ccu-azure-hosted-plan`.
- Microsoft Decision 1 is $0.042 per million tokens, the highest decision rate $0.05.
- Billing APIs:
  - `Microsoft.Consumption/usageDetails` ignores the `properties/resourceId` filter and lists every resource.
  - Cost Management `query` filters correctly but has answered 429 at times.
  - Only an Enterprise Agreement subscription has been verified.
- Resource Graph finds a Foundry resource by `customSubDomainName` with `Reader`-level access.

## 4. Tests

Run from `server/` with `pnpm exec vitest run <files>`, unless noted otherwise.

- **Foundry core:**
  - `foundry-inference-proxy.test.ts`, `azure-foundry-runtime.test.ts` (embedded Postgres);
  - `foundry-rate-limits.test.ts`, `azure-cli-token.test.ts`, `foundry-host-sign-in.test.ts`;
  - `foundry-decision-model.test.ts`, `fast-response-provider.test.ts`, `prompt-injection-provider.test.ts`;
  - `ai-provider-routing.test.ts`.
- **Cost import and reclassification:** `azure-foundry-costs.test.ts` (embedded Postgres),
  `provider-cost-import-routes.test.ts`.
- **Tools inside a run:** `foundry-tools-proxy.test.ts` (one case on embedded Postgres), `cost-event-tool.test.ts`
  (embedded Postgres), the tools case in `azure-foundry-runtime.test.ts`, `decision-model-provider.test.ts`; from `ui/`,
  `src/lib/utils.agent-model-cost-row.test.ts`.
- **Pools:** `ai-connection-router.test.ts`, which includes the plugin's own routing as the worker. For the plugin
  itself: `pnpm --filter @paperclipai/plugin-connection-pool-router test`.
- **UI** (from `ui/`):
  - `src/components/AzureFoundryCostImport.test.tsx`;
  - `src/components/ai-connections/AiConnectionAccountDetails.test.tsx`;
  - `AiConnectionUsagePanel.test.tsx`, `ProviderQuotaCard.test.tsx`.
- **Installer:** `cli/src/__tests__/install-command.test.ts`. Do not run it on a machine with a real
  `paperclipai.service`: its "unverified cli directory" and "store lock" tests call the real `uninstallCommand()`
  without stubbing `detectServiceManager`, and that stopped, disabled and deleted the operator's live unit on
  2026-12-06. `cli/src/__tests__/doctor.test.ts` also reads the real systemd service. Stub
  `detectServiceManager`/`userHomeDir` before running these here; fixing the tests is an open item.
- **Fake clocks:** tests that record a rate-limit reading freeze only `Date`
  (`vi.useFakeTimers({ toFake: ["Date"] })`), because readings refill from the moment they're recorded.
- **Known failures that predate this work:**
  - `ai-connections.test.ts` "requires sign-in after the receiver process dies…" is intermittent. On 2026-12-06 it
    failed alone too, identically on the code before the tools work (`0d0bab5ff`);
  - `native-usage-delivery.integration.test.ts` needs cargo;
  - server `tsc` errors exist only where `@paperclipai/paperclip-runner` hasn't been built.

## 5. Rebuild and deploy changes to the local Paperclip service

### Prerequisites (one-time)
- Node 24.11 or newer at `/usr/bin/node`.
- Rust through rustup. `rust-toolchain.toml` pins 1.97.1: run
  `source ~/.cargo/env && rustup toolchain install 1.97.1 --profile minimal --component rustfmt`. Every command that
  builds needs `~/.cargo/bin` on `PATH`; Claude Code's `!` shells don't inherit an earlier `source`, so chain it on
  the same line.
- pnpm through corepack. If `pnpm` isn't on `PATH`, run
  `corepack enable pnpm --install-directory /tmp/pnpm-shim` and prefix commands with
  `PATH=/tmp/pnpm-shim:$PATH COREPACK_ENABLE_DOWNLOAD_PROMPT=0`.
- GitHub push: git has no credential helper here, so push with
  `git -c credential.helper= -c credential.helper='!gh auth git-credential' push`.

### Develop and check
1. Make the change on `feature/azure-foundry-cli-credentials` (or a branch from it) in `~/source/repos/paperclip`.
2. Run the focused tests (section 4), and type-check the changed packages:
   `cd server && pnpm exec tsc --noEmit -p tsconfig.json`, filtered to the files you changed, plus the same in `ui/`
   and `cli/`. Server errors that come only from the unbuilt `@paperclipai/paperclip-runner` were there before.
3. For a live check without touching the real instance, run a scratch instance:
   - Copy an existing instance `config.json` into a new `PAPERCLIP_HOME`, and change the ports, data directories,
     `serveUi` and backups.
   - Start it with
     `PAPERCLIP_HOME=<dir> PAPERCLIP_INSTANCE_ID=<id> PAPERCLIP_CONFIG=<dir>/instances/<id>/config.json PAPERCLIP_MIGRATION_PROMPT=never PAPERCLIP_MIGRATION_AUTO_APPLY=true node <payload>/node_modules/@paperclipai/server/dist/index.js`
     (or `pnpm exec tsx src/index.ts` from `server/` for source).
   - Never use port 3100 or Postgres port 54329. After stopping a scratch server, stop its Postgres with
     `pg_ctl stop -D <db dir> -m fast`.
4. Optionally, build the whole payload into a scratch store without installing it. Call
   `installGitPayload(repo, sha, runCommandWithDiagnostics, resolveInstallStorePaths({ paperclipHome: "/tmp/x/home", homeDir: "/tmp/x" }))`
   from a tsx `.mts` script; it takes about 5 minutes.

### Commit and push
- Commit format `NOJIRA: <15–20 words saying what it accomplishes>`, one logical change per commit, no AI attribution.
- Push only with the operator's confirmation.
- When `packages/shared/src`, `packages/plugins/sdk/src` or `pnpm-lock.yaml` change, the SDK pins need
  `node tests/runner-e2e/source-sdk-public-inputs.mjs $(git rev-parse HEAD) --write`. That currently refuses (see
  section 7).

### Deploy
1. Back up: `paperclipai db:backup`, with the service running. Backups go to
   `~/.paperclip/instances/default/data/backups/`, and hourly automatic backups also run.
2. Install the pushed branch: `source ~/.cargo/env && paperclipai update --yes`. The install follows
   `feature/azure-foundry-cli-credentials`: it resolves the branch head, backs up, rebuilds, switches `current`,
   restarts the service, and rolls back if the restarted service fails its check.
   - If the installed payload predates `1e447a7cc`, or `update` fails while packing, install with the checkout's CLI:
     `source ~/.cargo/env && cd ~/source/repos/paperclip && node cli/node_modules/tsx/dist/cli.mjs cli/src/index.ts install --ref feature/azure-foundry-cli-credentials --repo MatthewCox-ZBM/paperclip --yes`.
     `install` does not back up or restart.
   - To follow `master` instead, use `--ref master` once.
3. Restart if `install` was used, or after drop-in or environment changes:
   - First check that no runs are in progress (`stop-server.sh` in `paperclip-teams` waits for them).
   - `paperclipai service restart` hot-restarts and keeps runs going.
   - `systemctl --user daemon-reload && systemctl --user restart paperclipai` is needed for unit environment changes.
   - New migrations apply automatically on start, because there's no TTY under systemd.
4. Verify:
   - `curl -s localhost:3100/api/health` reports version `0.3.1` and `"status":"ok"`.
   - `cat ~/.paperclip/cli/install.json` shows `source: git` and the expected `sha`.
   - `journalctl --user -u paperclipai --since "-10 min" -o cat | grep -E "Applying|Migrations|ERROR"`.
   - `paperclipai service status`.
5. Roll back with `paperclipai update --rollback`, which switches to the previous payload. Migrations are not
   reversed, so restore the backup if the schema moved.

## 6. This machine's deployment
- **Host:** WSL2 (NAT networking) with systemd.
- **Service:** user unit `paperclipai.service`, generated by `paperclipai service install`. It runs
  `~/.local/bin/paperclipai run --instance default`; the shim execs
  `~/.paperclip/cli/current/node_modules/paperclipai/dist/index.js`.
- **Drop-ins** in `~/.config/systemd/user/paperclipai.service.d/`:
  - `path.conf`: `PATH` with `~/.local/bin`, `~/.npm-global/bin` and `~/.dotnet`;
  - `kill.conf`: `KillMode=mixed`;
  - `foundry.conf`: `CLAUDE_CODE_USE_FOUNDRY=1` and `ANTHROPIC_FOUNDRY_BASE_URL` for agents still configured through
    environment variables;
  - `teams-catalog.conf`: `PAPERCLIP_TEAMS_CATALOG_DIR=%h/source/repos/paperclip/packages/teams-catalog`.
- **Instance:** `~/.paperclip/instances/default`, `local_trusted`, bound to `127.0.0.1:3100`, embedded Postgres on
  54329.
- **Install store:** `~/.paperclip/cli`. It keeps the current payload plus two previous ones and prunes older ones.
- **Other paths:** HL7 automation, start/stop scripts and timers live in `~/source/repos/paperclip-teams`. An old
  `paperclipai` 2026.1106.0 copy in `~/.npm-global/bin` is still used by the timer units' `PATH`.
- **Connection values:** read them with `az`; don't commit them.
  - Endpoint: `az cognitiveservices account show -g <rg> -n <resource> --query properties.endpoints`. Use the
    `services.ai.azure.com` root.
  - Tenant: `az account show --query tenantId`.
  - Deployments: `az cognitiveservices account deployment list -g <rg> -n <resource> --query "[].{name:name, model:properties.model.name}"`.
    Use the Anthropic deployments for `models`, and the `Microsoft-Decision-1` deployment for `decisionDeployment`.

## 7. Known issues and open items

1. **A Windows browser gets "Board access required".** This comes from upstream's local process check
   (`server/src/middleware/local-agent-process-boundary.ts`, from 2026-11-12), not from this branch. WSL relays
   Windows `localhost` traffic through root `/init`, which the server can't inspect, so the request is treated as an
   agent run.
   - Verified side by side: 2026.1106.0 allows it; 2026.1202.0 and this build refuse it.
   - Workarounds: a browser inside WSL (`google-chrome http://localhost:3100`), or `authenticated` + `private` mode
     with the board-claim flow.
   - Don't trust the relay: an agent can reach it through WSL interop (`curl.exe`).
2. **The teams catalog needs `PAPERCLIP_TEAMS_CATALOG_DIR`.** Neither the npm release nor a git-ref install ships
   `packages/teams-catalog/generated/catalog.json`. That's an upstream packaging gap; a proper fix would ship the
   catalog with the server.
3. **The deployment names field is hidden.** `AiProviderSetup.tsx` keeps it inside the collapsed
   `ConnectionAccessDefaults` section, so Connect stays disabled with no visible cause. Pass `forceOpen` while it's
   empty, or move the field beside the endpoint.
4. **The `ai_connection_incompatible` message doesn't name the offending variable.** Name it, for example
   `CLAUDE_CODE_USE_FOUNDRY`.
5. **Agents are still configured through environment variables.** Binding them broke them on the installed build: the
   HL7 team's bug report (O-912, O-913, 2026-12-07) found runs in a temporary home without their hooks, git identity,
   SSH, plugins or transcripts, browser-judge walks failing on an empty `OPENAI_BASE_URL`, and no way to unbind through
   `PATCH`. All 25 agents went back to environment routing. Fixed in the fork (`f750631fc`, `ac30b08e0`, `c2336c883`;
   see AI-CONNECTIONS.md, "The agent's own home") and checked in a real bound `claude_local` run on a scratch instance:
   real HOME, hooks refusing, git identity, no empty base URLs, a walk through the tools route, transcript kept, costs
   recorded. Deploy those commits before binding any agent. Then convert each one: delete `CLAUDE_CODE_USE_FOUNDRY`
   and `ANTHROPIC_FOUNDRY_BASE_URL` from its env, then bind it to the company's Foundry connection.
   - Keep `ANTHROPIC_DEFAULT_*_MODEL`.
   - In `paperclip-teams`, `teamkit` gives new agents `hl7/config/env-bindings.json` (with those variables) and no
     connection binding, so update both before provisioning new agents.
   - Each company needs its own Foundry connection.
6. **The installer tests touch the real systemd service** (section 4). Stub `detectServiceManager`.
7. **SDK pins are stale, and the lockfile blocks an upstream pull request.** The router plugin's importer is in
   `pnpm-lock.yaml`: a git-ref install needs it, but upstream `pr-trusted.yml` rejects committed lockfile edits. The
   pin refresh also refuses until the lock matches `tests/runner-e2e/report-lock.json`. Settle this before any
   upstream pull request.
8. **Out of scope so far:**
   - SSH, sandbox and cloud environments;
   - Codex, OpenCode, Pi, Hermes and plugin-runner Claude;
   - the resource's OpenAI (`gpt-*`) deployments;
   - managed identity instead of `az`;
   - Foundry in onboarding and in the decision/screening **Add connection** dialogs;
   - Azure Cost Management for billing types other than an Enterprise Agreement.
9. **Decisions have no product callers yet.** Only the setup test calls the decision model, and there's no general
   HTTP decision endpoint.
10. **Quota readings are lost on restart.** They're in-memory only, and requests that bypass Paperclip aren't seen
    (tools using the tools route are). Burst limits shorter than a minute are unmeasured.
11. **Tools' Foundry costs: the npm-distros side is built but not released.** Branch
    `feature/NOJIRA_foundry-paperclip-tools` in zimmerlibrary (worktree
    `~/source/repos/zimmerlibrary.worktrees/NOJIRA_foundry-paperclip-tools`), commits `eb2ed6a5`..`54812855`, not pushed:
    judgement-agent-tools `BROWSER_JUDGE_FOUNDRY_AUTH=token`, browser-judge keyless `token`, browser-testing routing and
    refusals (`major` 4 -> 5), and `npm run test-pack -- --with <sibling>`. Verified on 2026-12-06 against a scratch
    Paperclip instance and the real resource (walk outside a run, through the route with four cost events, refused
    without the route, refused on another resource, 403 after the run ended). Still to do:
    - publish judgement-agent-tools, then browser-judge on it, then move browser-testing's browser-judge pin to that build;
    - the QA charter (`builder-qa.md:104`), binding QA agents to the Foundry connection (item 5), and the typing
      deployment in the connection's `models` and `decision-model-1` as its `decisionDeployment`.
    Bind the agents before they get the new browser-testing, or their walks are refused.
12. **Invoice matching by run is ambiguous for tool events.** `invoiceCostCandidates` (`billing-reconciliation.ts`)
    matches an invoice line by run, biller and model and takes at most two rows; where the harness and a tool used the
    same model on one run, both match. The Azure cost import is per day, not per run, so it is unaffected.
13. **Foundry reports some Claude models by dated ID.** `claude-haiku-4-5` answers as `claude-haiku-4-5-20251001`, which no
    rate card lists, so `priceAnthropicReceipt` uses the Haiku family maximum: the same price today, but its provenance says
    a fallback was used. `claude-haiku-5-5` answers undated. A date-suffix rule in `normalizeAnthropicModelId` would fix it.

## 8. Conventions for future sessions
- Keep the operator's resource name, tenant, subscription, resource group and email out of repo files; scan diffs
  before committing.
- Never touch the live instance (port 3100, Postgres 54329) for experiments. Use scratch instances and scratch install
  stores.
- Treat a claim as verified only when checked against the source, a live call, or a controlled side-by-side test. Say
  what is unverified.
- The fork's long-form docs: `doc/connections/AI-CONNECTIONS.md` (Foundry sections),
  `doc/connections/AI-CONNECTION-ROUTERS.md`, `doc/decision-models.md`, `doc/prompt-injection-prevention.md`,
  `docs/guides/board-operator/costs-and-budgets.md` and `doc/plans/2026-12-05-azure-foundry-cli-credentials.md`.
