# AI connection pool router

A worker-only Paperclip plugin that decides which AI connection in a **connection pool** serves each new task. Paperclip
hosts everything else: the **Connectors → AI connection pool** setup and management pages, member authorization,
task pins, the rotation cursor, and usage probes. On each allocation the host sends this plugin the members it has
already authorized, each with its harness, model, and (in usage-aware pools) latest usage observation; the plugin
answers with one member ID, or says the pool must wait. It never receives a credential. See
[`doc/connections/AI-CONNECTION-ROUTERS.md`](../../../doc/connections/AI-CONNECTION-ROUTERS.md) for the host contract.

## Routing rules

- **Order.** Candidates are tried from the member after the last selection, wrapping around the pool's order. A task
  already pinned to a member is offered only that member.
- **Round robin** (the default mode) takes the first candidate in that order. It never reads usage.
- **Usage-aware** pools skip a member whose usage is at or over the pool's threshold (90% by default) for a new task.
  - A limit counts when it is account-wide (no scope), or when its scope is named in the model the member would run,
    such as an Azure AI Foundry deployment's own per-minute limits.
  - A member with no observation, or a failed one, is treated as available: an unknown is never exhausted.
  - A limit the provider reports as allowed never blocks. A reached limit with overage available is not exhausted,
    but still counts against the threshold.
  - A pinned task keeps its member until that member is **exhausted** (the provider refuses admission, or a limit is
    reached with no overage); being over the threshold alone does not move it.
  - When every candidate is skipped, the plugin answers `exhausted` and the pool waits until the first member frees
    up: when all of that member's blocking limits have reset, or after a minute if a reset time is unknown.
- Each skipped member gets a short reason, such as `claude-sonnet-5-5 · tokens: limit reached`, which the host records
  with the selection.

## Use it

1. Build it: `pnpm --filter @paperclipai/plugin-connection-pool-router build`.
2. Turn on routing for the instance; it is off by default and has no settings control. An instance admin sends
   `PATCH /api/instance/settings/experimental` with `{ "enableAiConnectionRouters": true }`.
3. Install the plugin from its absolute path: `paperclipai plugin install <repo>/packages/plugins/plugin-connection-pool-router`.
4. In Paperclip, open **Connectors → AI connection pool → Add connection pool**, choose the connections, and enable
   the pool (pools are created paused). Under **Advanced**, choose usage-aware routing and its threshold.

## Develop

- `pnpm --filter @paperclipai/plugin-connection-pool-router test` runs the routing rules' tests.
- `cd server && pnpm exec vitest run src/__tests__/ai-connection-router.test.ts` runs the host's router service with
  this plugin's routing as its worker, including a usage-aware pool with an Azure AI Foundry member.
