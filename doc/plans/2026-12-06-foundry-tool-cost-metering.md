# Cost of Foundry calls made by tools inside an agent run

Status, 2026-12-06: Paperclip's side (sections 2, 3 and 3.5) is built and tested, commits `a0b79d4eb` to
`7e5a0e35e`; not pushed or installed. The npm-distros and paperclip-teams changes (sections 4 and 5) are not built.
Behaviour as built is in [AI-CONNECTIONS.md](../connections/AI-CONNECTIONS.md), "Tools inside a run".

Changed from the plan below while building:

- The tools token, its issuing and reading, and the variable names are in
  `server/src/services/foundry-tools-access.ts`, not `foundry-inference-proxy.ts`, so run preparation imports them
  without importing the route and, through it, the cost service. The harness proxy's signing, grant parsing,
  admission, token and body reading became exported helpers both routes use.
- Migration `0520` follows the online-compatible rules in `doc/DATABASE.md`: the column is added `IF NOT EXISTS`, the
  index is partial (`WHERE tool IS NOT NULL`) and built `CONCURRENTLY`, and the check is added `NOT VALID`, then
  validated. The file is listed in `MIGRATIONS_WITH_TOP_LEVEL_STATEMENTS`.
- The service receipt schema refuses a tool (`tool: z.null().optional()`), so a service receipt naming one fails
  validation with a 422 before the database check would.
- The decision rate card moved from `decision-model-provider.ts` to `microsoft-decision-pricing.ts`
  (`priceMicrosoftDecision`), used by both decision callers.

Decided by the operator (2026-12-06):

1. `browser-testing` sends its Foundry calls through Paperclip automatically whenever the
   run's Paperclip Foundry variables are present. No workspace setting chooses this.
2. Inside a Paperclip run, a walk that would call Foundry without those variables is
   refused, so no Foundry call made by a run's tools goes unrecorded.

3. Each cost event names the tool that made the call, in a new nullable column
   `cost_events.tool` (section 3.5), not in `reported_usage_json` (section 9).
4. Inside a Paperclip run, walks whose judgments use TypeSafe or whose typing uses an
   Anthropic key are not refused. Those calls stay outside Paperclip and are not recorded.

Default taken, open to change: `tool` is a field of the shared cost event schema, so an
agent's own `POST /companies/:id/cost-events` receipt may also name a tool.

## 1. Goal

A run's cost includes the Azure AI Foundry calls its tools make, as well as the agent
harness's own calls. Calls tools make to other providers are not covered (decision 4).
The first case is the QA role (`paperclip-teams/hl7/agents/roles/builder-qa.md`). Its
agents write and run browser tests with the `browser-testing` CLI, whose walks call two
models on the operator's Azure AI Foundry resource:

| Use | Caller | Endpoint below the resource root | Recorded in Paperclip today |
|---|---|---|---|
| Writing the test | the agent's own Claude Code run (the charter forbids `browser-testing author`, `builder-qa.md:96-97`) | `anthropic/v1/messages`, through the existing Foundry proxy | yes, by the run's own usage receipt |
| Typing into fields | `@zimmerlibrary/browser-judge` `generateTextToType` (`src/navigate.ts:301`) | `anthropic/v1/messages` | no; `navigate.ts:320` reads only `text` and `finishReason`, so the token counts are discarded |
| Decisions | `@zimmerlibrary/judgement-agent-tools` `foundryJudgmentTransport` (`src/transports/foundry.ts`) | `providers/microsoft/v1/systemone` | no; the counts reach the walk's result (`usage.jev_calls`, tokens) and the evidence file only |

Both unrecorded calls also authenticate with the host's `az` sign-in from inside the agent's
process (`builder-qa.md:104`), which the Foundry design says agents never use
(header of `server/src/services/foundry-inference-proxy.ts`).

## 2. Design

Paperclip adds a second Foundry route, for tools a run starts. A run on an Azure AI Foundry
connection receives a per-run token for it. The route forwards with the host's Entra token,
reads each answer's usage, prices it with Paperclip's existing prices, and writes a
`cost_events` row with the run's `heartbeat_run_id`.

The existing harness route is unchanged and keeps no meter: Claude Code's usage is already
recorded by the adapter's run receipt (`heartbeat:<run>:final`), so metering it at the proxy
would count it twice.

### 2.1 Why a second token

- The harness token is stable for the connection selection, not for the run
  (`issueFoundryProxyAccess`; plan `2026-12-05-azure-foundry-cli-credentials.md`, first
  bullet), so it cannot name the run a call belongs to.
- The runtime tools token (`server/src/runtime-tools-token.ts`) names the run, but its claims
  (`sub`, `company_id`, `run_id`, `responsible_user_id`, `scope`) lack the selection inputs the
  proxy re-checks on every request (`binding`, `adapterType`, `runnerProvider`, `acpxAgent`,
  `connectionId`, `grantId`; `FoundryProxyGrant`).
- So the tools token is the run's `FoundryProxyGrant` plus `runId`, signed by the proxy module
  under its own key label, with its own prefix (`pcfoundrytools_v1.`). Neither token is accepted
  by the other route.

### 2.2 Environment a run receives

Projected only when the run's selected AI connection has routing kind `azure_foundry` and the
run has an ID:

| Variable | Value | Secret |
|---|---|---|
| `PAPERCLIP_FOUNDRY_TOOLS_URL` | `<PAPERCLIP_API_URL>/api/internal/foundry-tools`; a tool appends `/<tool name>` and uses the result as its Foundry resource root | no |
| `PAPERCLIP_FOUNDRY_TOOLS_TOKEN` | the tools token | yes |
| `PAPERCLIP_FOUNDRY_RESOURCE` | the connection's `baseUrl` (the real resource root) | no |

`PAPERCLIP_FOUNDRY_RESOURCE` lets a tool refuse to send data to a resource other than the one
its workspace was approved for (section 4.3).

## 3. Paperclip changes

### 3.1 Token and environment
- `foundry-inference-proxy.ts`: `issueFoundryToolsAccess(grant, runId)` and `readToolsGrant`.
- `ai-connection-runtime.ts` `prepareManagedAiRuntime`: input gains optional `runId`; with
  `azure_foundry` routing and a `runId`, it adds the three variables to the projected env and
  treats the token as a secret like `ANTHROPIC_AUTH_TOKEN`.
- `heartbeat/execution-configuration.ts:246` passes `runId: run.id`. The other two callers
  (`ai-connection-runtime.ts:682`, `antigravity-connection-models.ts:30`) prepare no run and
  pass none, so they receive no tools variables.

### 3.2 Route
Mounted in `server/src/app.ts` at `/api/internal/foundry-tools`, before `actorMiddleware`, as
the harness route is. `POST` only. Every path starts with the calling tool's name,
`/<tool>/`, which must match `^[a-z0-9][a-z0-9._-]{0,63}$`; a path without one is a 404. Two
paths follow it:

| Path below `/<tool>/` | Deployment rule (request body `model`) |
|---|---|
| `anthropic/v1/messages` | one of the connection's `models` |
| `providers/microsoft/v1/systemone` | the connection's `decisionDeployment`; refused when it is unset |

The tool name is the caller's own label. It decides only the `tool` the cost event records;
the agent and run charged come from the signed token.

Admission, in this order, on every request:
1. The token verifies and is a tools token.
2. The run is `running` and belongs to the token's company and agent (the rule
   `captureRunIdentity` applies in `run-identity.ts`).
3. The run's connection selection, re-run, is still the token's connection and grant (the
   harness route's `admit`, with its 30 s cache).

Forwarding uses `foundryServerAuth` (`foundry-server-auth.ts`: host token, one renewal on a
401) and calls `recordFoundryRateLimits(connectionId, model, headers)` on every answer, so the
Quota card and usage-aware pools see tool traffic.

### 3.3 Meter
- JSON answers: buffered (bounded), usage read, then sent to the caller unchanged.
- `text/event-stream` answers (a tool that streams Messages): passed through while
  `message_start` and `message_delta` usage is read.
- No usage in the answer (4xx, 5xx, 429): no cost event.
- A failed cost write is logged (`foundry_tools_cost_write_failed`, with run and request IDs)
  and the answer is still returned, because Foundry has already charged for it.

### 3.4 Cost event

| Field | Claude (`anthropic/v1/messages`) | Decision (`systemone`) |
|---|---|---|
| `usageKind` | `agent` | `agent` |
| `agentId`, `heartbeatRunId` | from the token, after admission | same |
| `issueId`, `projectId`, `billingCode` | the run's `usage_json.ledgerScope` (`heartbeat/run-state.ts:588-603`) | same |
| `provider` / `biller` | `anthropic` / `azure_foundry` | `microsoft` / `azure_foundry` |
| `billingType` | `metered_api` | `metered_api` |
| `model` | the answer's `model`, else the deployment | the answer's `model`, else the deployment |
| tokens | input, cache read, output from `usage` | `usage.input_tokens`, `usage.output_tokens` |
| price | `priceAnthropicReceipt` (`anthropic-pricing.ts:98`; `azure_foundry` is a list-price biller) | the Microsoft decision rate card now inline in `decision-model-provider.ts:46-60`, extracted into one function both callers use |
| `providerRequestId` | answer `id`, else `x-request-id` | same |
| `idempotencyKey` | `foundry-tools:<runId>:<uuid>` | same |
| `tool` | the path's `<tool>` segment, e.g. `browser-testing` | same |

Each event queues the budget evaluation `createCostEventInTransaction` already queues, so tool
spend counts against agent and project budgets.

### 3.5 The `tool` column
`cost_events.tool`, nullable text: the program inside the run that made the charged call.

| Event | `tool` |
|---|---|
| A call through the Foundry tools route | the path's `<tool>` segment |
| The run's own receipt (`heartbeat:<run>:final`, `heartbeat:<run>:late:`) | null: the harness |
| Service receipts (`decision`, `fast_response`, `prompt_injection`, `responsibility_summary`) | null |
| An agent's own `POST /companies/:id/cost-events` | the receipt's `tool`, or null |

It does not record the call's purpose. For browser-testing, `provider` and `model` already
say it: `anthropic` with a Claude deployment is typing, `microsoft` with the decision
deployment is a judgment.

Changes:
- **Migration** `0520_*`, generated with drizzle-kit (`packages/db` script `generate`):
  `ALTER TABLE cost_events ADD COLUMN tool text`; index
  `cost_events_company_tool_occurred_idx (company_id, tool, occurred_at)`, like
  `cost_events_company_provider_occurred_idx`; check
  `cost_events_tool_check`: `tool is null or (usage_kind = 'agent' and tool ~ '^[a-z0-9][a-z0-9._-]{0,63}$')`.
- **DB schema** `packages/db/src/schema/cost_events.ts`: the column, index and check.
- **Shared validator** `packages/shared/src/validators/cost.ts` `costEventFields`:
  `tool: z.string().regex(<pattern>).optional().nullable()`. `createCostEventSchema` and
  `createServiceCostEventSchema` both extend these fields; the check refuses a service receipt
  that sets it.
- **Shared types** `packages/shared/src/types/cost.ts`: `CostEvent.tool: string | null` and
  `CostByAgentModel.tool: string | null`.
- **Receipt hash** (`createCostEventInTransaction`, `services/costs.ts:65`): `tool` joins the
  fingerprint input only when set. `receiptFingerprint` hashes a `null` field but omits an
  absent one (`JSON.stringify`), so leaving an unset `tool` out keeps every existing receipt's
  hash unchanged, and a replay from before the upgrade is not refused as a different receipt.
- **Reports** `services/costs.ts` `byAgentModel` (line 586): `tool` joins its select and group
  by (agent, provider, biller, billing type, model). Without it, browser-testing's typing on the
  agent's own Claude deployment would merge into the harness row.
- **OpenAPI** (`routes/openapi.ts`): the cost event body gains `tool`; `POST
  /api/internal/foundry-tools/...` is not listed, as the harness route is not.
- **UI**: `ui/src/pages/Costs.tsx` and `ui/src/pages/AgentCostsPanel.tsx` label each
  agent-model row with its tool ("via browser-testing"); a null tool shows no label.

## 4. npm-distros changes

### 4.1 judgement-agent-tools (`src/foundry-resource.ts`)
- `BROWSER_JUDGE_FOUNDRY_AUTH=token`, with the bearer in `BROWSER_JUDGE_FOUNDRY_TOKEN`.
  `FoundryAuth` gains `{ type: "bearer"; token }`; `foundryFetch` sends it and does not retry a
  401 (the token cannot be renewed here).
- `foundryResourceUrl` accepts `http:` only for a loopback host (`127.0.0.1`, `localhost`,
  `::1`) and only under `token` auth; every other case keeps the https rule.
- The library does not name Paperclip.

### 4.2 browser-judge
- Typing already sends through `foundryFetch(auth)` (`createTypingGenerator`), so it gains the
  mode. The keyless rule (`foundryAuthMode(env) === "azure-cli"`, `lib.ts:403`) also admits
  `token`.

### 4.3 browser-testing (`fixtures/agents/jev.ts` `providerEnv`)
These rules govern a walk's Foundry calls (judgments, typing, or both). A walk's calls to
other providers (TypeSafe judgments, typing with an Anthropic key) are unchanged inside a
Paperclip run: neither refused nor recorded (decision 4). A walk that judges with TypeSafe
and types on Foundry sends only its typing through Paperclip.

| Process environment | Result |
|---|---|
| no `PAPERCLIP_RUN_ID` | unchanged: `agents.judgement.foundryAuth` (`key` or `azure-cli`) |
| `PAPERCLIP_RUN_ID` and all three `PAPERCLIP_FOUNDRY_*` | `BROWSER_JUDGE_FOUNDRY_AUTH=token`; `BROWSER_JUDGE_FOUNDRY_TOKEN` from `PAPERCLIP_FOUNDRY_TOOLS_TOKEN`; `BROWSER_JUDGE_FOUNDRY_RESOURCE_URL` = `$PAPERCLIP_FOUNDRY_TOOLS_URL/browser-testing`; deployments still from the workspace settings; no key slot read |
| `PAPERCLIP_RUN_ID` without them | refused: "this Paperclip run has no Foundry tools route; bind the agent to the company's Azure AI Foundry connection" |
| the workspace's `foundryProjectUrl` host differs from `PAPERCLIP_FOUNDRY_RESOURCE` | refused, naming both settings, never their values |

- The evidence's `jev-run-start` records `auth: "paperclip"` next to the providers
  (`providersOf`), because attested evidence says which models a walk used.
- The token joins the values the evidence redacts.

## 5. paperclip-teams changes
- `hl7/agents/roles/builder-qa.md:104`: judgments and typing go through Paperclip; the agent
  needs no `az` sign-in.
- Each QA agent is bound to the company's Foundry connection, and `CLAUDE_CODE_USE_FOUNDRY` and
  `ANTHROPIC_FOUNDRY_BASE_URL` are removed from its env (handoff open item 5). `teamkit`'s
  `hl7/config/env-bindings.json` changes the same way for new agents.
- The connection's `models` lists the workspace's typing deployment
  (`agents.judgement.foundryModel`), and its `decisionDeployment` is the workspace's
  `agents.judgement.foundryJudgmentModel`.

## 6. Order of release
1. Paperclip fork: the `tool` column, route, token, env. Deploy with `paperclipai update`;
   migration `0520` applies on start. Nothing reads the new variables yet. The shared schema
   change needs the SDK pin refresh, still blocked by the lockfile (handoff open item 7); that
   affects an upstream pull request, not the fork's install. `0520` may collide with
   upstream's next migration number.
2. judgement-agent-tools, then browser-judge (and gut on the new library), then browser-testing,
   in the npm-distros order the earlier rollout needed.
3. Before QA agents get the new browser-testing (the charter uses the global install,
   `builder-qa.md:97`): bind them to the Foundry connection (section 5). Under decision 2, an
   unbound agent's walks are refused.

## 7. Tests
- Paperclip, from `server/`:
  - `foundry-tools-proxy.test.ts`: the two token kinds aren't interchangeable; runs that aren't
    `running`, or belong to another agent, are refused; each path's deployment rule; JSON and
    SSE usage become the event fields in 3.4; no event without usage; a failed write still
    returns the answer.
  - The tools route refuses a path without a valid `<tool>` segment, and records the segment
    as `tool`.
  - Embedded Postgres, beside `azure-foundry-runtime.test.ts`: a prepared run receives the
    three variables only on a Foundry connection, and a routed call writes a cost event with
    its `heartbeat_run_id`, ledger scope and `tool`.
  - `tool` column: the check refuses a service receipt with a tool and a malformed name; a
    receipt without `tool` keeps the hash it had before the migration (replay of a
    pre-upgrade receipt succeeds); `byAgentModel` returns separate rows per tool.
- judgement-agent-tools: token auth and the loopback rule.
- browser-judge: typing through token auth.
- browser-testing: the four rows of 4.3 and the evidence field.
- Live, on a scratch instance (never port 3100 or Postgres 54329): one walk from an agent run;
  the run shows the harness receipt plus typing and decision events.

## 8. Verified and not verified

Verified against source on 2026-12-06:
- `cost_events.heartbeat_run_id` exists and is validated against the agent
  (`createCostEventInTransaction`, `services/costs.ts:65`).
- Run receipts are found by their `heartbeat:<run>:final` and `heartbeat:<run>:late:` keys
  (`usage-receipts.ts`), so other events on the run don't change them.
- `PAPERCLIP_RUN_ID` is set for `claude_local` runs (`claude-local/src/server/execute.ts:230`).
- `stack.sh env` keeps the caller's environment (`exec "$@"`, `paperclip-teams/hl7/tools/stack.sh:1253-1278`).
- browser-testing replaces `BROWSER_JUDGE_FOUNDRY_*` from workspace settings on every walk
  (`jev.ts` `providerEnv`), so variables set by Paperclip alone would be overwritten; hence 4.3.
- A resource URL with a path works for both libraries: `foundryResourceUrl` keeps any path but
  `/api/projects/`; typing appends its endpoint (`browser-judge/src/lib.ts:368-385`) and
  judgments append theirs (`judgement-agent-tools/src/transports/foundry.ts` `decisionUrl`).
- `receiptFingerprint` (`services/receipt-fingerprint.ts`) sorts keys and hashes
  `JSON.stringify` output, which includes `null` fields and omits absent ones.
- The latest migration is `0519_far_patriot.sql`.

Not verified:
- Whether the run page lists cost events other than the run's receipt (`status-cards.ts:1053`
  sums them by run; the UI was not read).
- Whether Foundry's Messages answers carry `cache_*` usage fields.
- The exact `AdapterUsageCheckpoint` fields `priceAnthropicReceipt` needs for a single call.
- That `ai-connection-runtime.ts:66` is the list that marks `ANTHROPIC_AUTH_TOKEN` secret.
- Whether `PAPERCLIP_RUN_ID` is set for New Runner ACPX Claude runs.
- Warm runner sessions: AI-CONNECTIONS.md says only native Codex keeps one across runs and other
  managed harnesses clean up per turn. A harness that did keep one would hold an earlier run's
  tools token, which admission refuses.

## 9. Not taken
- **The tool reports its own receipts** through `POST /companies/:id/cost-events`. That route
  exists and checks the run belongs to the agent (`routes/costs.ts:193`), but `costCents` is
  required, so npm-distros would need its own price list. The agent would keep the `az`
  sign-in, quota would not see the calls, and typing usage would have to be added to
  browser-judge.
- **A run-ID header on the harness route.** The harness token doesn't name a run, and the
  harness's own calls would be counted twice.
- **Reading usage from browser-testing's evidence after the run.** Typing usage is absent, and
  Paperclip would depend on the evidence format.
- **Azure's cost import.** Billing lines name no deployment or caller.
- **The tool's name in `reported_usage_json`.** That column holds the original usage of a
  corrected charge (`packages/shared/src/types/cost.ts:27`), and its only writer,
  `accounting-corrections.ts:76`, sets it to `event.reportedUsageJson ?? { original tokens }`: a
  tool name already there would stop a correction from keeping the original counts. Also,
  `createCostEventSchema` has no such field and `z.object` drops unknown fields, so
  `createCostEventInTransaction` would not write it.
- **The tool's name in the idempotency key** (`foundry-tools:<tool>:<run>:<uuid>`), read by
  prefix as `usage-receipts.ts` reads `heartbeat:` keys. No migration, but reports would parse a
  deduplication key.
- **A new `usage_kind` value.** It says a tool made the call, not which one, and needs the same
  migration (the `cost_events_usage_kind_check` constraint).
- **`billing_code`.** It carries the issue's billing code from the run's ledger scope
  (`heartbeat/run-state.ts:603`).
