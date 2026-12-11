# Arbitration

A Paperclip plugin that lists the decisions a team's agents made, per project, and shows each decision's full exchange
so a person can review it. On request, its own analyst agent writes a synopsis of a decision and the plugin posts it on
the decision's issue.

A team's tooling marks its decisions with the KV labels of the **Arbitration label contract** below. The plugin reads
only those labels and the issues' own fields. It never parses comment or description text, so it works for any team
whose tooling writes the contract.

## Label contract, version 1

### Records and their holder issues

Each record lives on one Paperclip issue, its holder.

| Kind | Holder issue | One record per |
| --- | --- | --- |
| `decision` | The decision issue: a proposal put to an arbiter, then its verdicts and any person's answer | Holder issue |
| `audit` | The release audit issue: an arbiter's check of the decisions a release made without it | Holder issue |
| `agreement` | The work item's own issue, where a coordinator agreed with a reviewer or builder without an arbiter | Comment listed in `arbitration.agreements` |

### Issue labels (on the holder issue)

| Key | Kinds | Value |
| --- | --- | --- |
| `arbitration.kind` | all | `decision`, `audit` or `agreement`. The plugin lists only issues with this label. |
| `arbitration.state` | decision, audit | Decision: the latest step, one of `proposed` (a proposal waits for the arbiter), `decided`, `rejected`, `reserved`, `exhausted` (the arbiter's verdict on the latest proposal), `developer` (put to a person), `answered` (the person answered), `overruled` (the person overruled a decided verdict). Audit: `pending` or `ruled`. |
| `arbitration.proposal` | decision | The latest proposal's number, `1` or more. |
| `arbitration.option` | decision | The letter of the option a `decided` verdict chose. An overrule keeps it; a new proposal removes it. |
| `arbitration.category` | decision | The category of a `reserved` verdict. A new proposal removes it. |
| `arbitration.flagged` | audit | The audit's result: `none`, or the numbers of the flagged decisions, comma-separated (`1,3`). |
| `arbitration.subject` | all | The work items the record is about, comma-separated (`qa-48`, `10.240,10.241`). Absent for a decision about the plan as a whole. |
| `arbitration.subject_issue` | decision, audit | The identifier of the first subject item's Paperclip issue (`HLA-1286`). |
| `arbitration.project` | all | The id of the project the subject belongs to. Absent: the record shows under **No project**. |
| `arbitration.agreements` | agreement | The first 8 characters of each agreement comment's id, oldest first, comma-separated. At most 28 ids fit in a label value; a writer drops the oldest. |

### Comment labels (on a step's comment, written when it is posted)

| Key | Steps | Value |
| --- | --- | --- |
| `arbitration.step` | all | `proposal` (a revised proposal; proposal 1 is the decision issue's description), `verdict`, `progress` (an arbiter's partial check, no verdict), `developer`, `answered`, `overruled`, `audit-verdict`, `agreement`. |
| `arbitration.proposal` | proposal, verdict, progress, developer, answered, overruled | The proposal's number. |
| `arbitration.verdict` | verdict | `decided`, `rejected`, `reserved` or `exhausted`. |
| `arbitration.option` | verdict | The chosen option's letter, on a `decided` verdict. |
| `arbitration.category` | verdict | The category, on a `reserved` verdict. |
| `arbitration.flagged` | audit-verdict | As the issue label. |
| `arbitration.party` | agreement | `reviewer` or `builder`. |
| `arbitration.about` | agreement | `finding`, `question` or `escalation`. |

Paperclip has no route that edits an existing comment's labels, so comments posted before a team adopted the contract
carry none: the plugin shows them in the exchange without a step badge.

### Rules for a writer

- Every value obeys Paperclip's KV label rules: non-empty, at most 256 UTF-8 bytes, no control characters.
- Set a holder issue's labels in the same `PATCH /api/issues/:id` that changes its status or assignee, and a comment's
  labels in the same `POST /api/issues/:id/comments` that posts it. Setting a key to `null` in a `PATCH` removes it.
- Record the project in `arbitration.project`. Don't set the holder issue's `projectId` for this contract: an issue in
  a project runs in the project's execution workspace, which changes where the arbiter's runs start.

## What the plugin shows

The **Arbitration** page (`/<company>/arbitration`, linked from the sidebar) lists the company's records, newest
first, 50 to a page:

- a **project** filter: all projects, one project (by `arbitration.project`), or records with no project;
- a **kind** filter: decisions, release audits, agreements;
- a **review** filter (see **Reviews**);
- **Previous** and **Next** links when the matching records fill more than one page, with the rows shown ("51–100 of
  198"). The page is in the address (`?page=2`), so a record's **Back to all records** returns to it, and changing a
  filter goes back to page 1;
- per record: the holder issue, its kind, its outcome (for example "Decided: Option A", "Overruled (was Option A)",
  "Flagged 1, 3", "Reviewer's finding"), its subject items, the holder issue's status and the last
  activity.

Select a record to see its exchange: every comment, newest first, then the holder issue's description last, each with
its author, its time, a link to the run that wrote it and its step badge when the comment carries the contract's labels.
On a decided record the first entry is the Arbiter's verdict: the current analysis shows in the **Analysis** panel
only, even when it was posted after the verdict (see **Analysis**). An agreement opens on the item issue's thread with
the agreement comment highlighted. Links lead to the holder issue and the subject item's issue.

## Reviews

On a record's page, **Your review** records a person's verdict on it: **Approve** or **Flag as incorrect**, with an
optional note (at most 4,000 characters). Each review is kept with the record as it stood when it was reviewed: its
state, its proposal number and its chosen option. The list's **Review** column and filter show each record's status:

- **Not reviewed**: no review yet;
- **Approved** or **Flagged**: the newest review's verdict, while the record is as that review saw it;
- **Changed since review**: the record moved on after its newest review (a new proposal, an answer, an overrule), so
  it needs a fresh review.

The page opens with the Review filter on **Not reviewed or changed**, so the list shows the records still to review.
**All reviews** shows every record; its address keeps `?review=all`.

Reviews are append-only and the record's page lists them all, newest first, with the reviewer, the time, the state the
review saw and the note. Only a board user can review: the plugin refuses an agent or the system.

A review is stored only in the plugin's own table, `decision_reviews` in the plugin's database namespace, and logged
to the company's activity log as `arbitration.decision_reviewed` on the record's issue. Nothing on the issue changes
and no agent is woken. A record's reviews go when its issue is deleted.

## Analysis

On a decision's page, **Analyze** (the primary-coloured button beside the record's links) asks the plugin's own
agent, the **Arbitration Analyst**, for a synopsis of the decision in three parts:

1. **Problem encountered**: what the decision had to settle;
2. **Rejected proposals**: each rejected proposal, what it recommended and why the verdict rejected it;
3. **Approved proposal**: the approved proposal and option, its approach, why it solves the problem and the
   justification for the decision (or "No proposal has been approved yet" and the latest step).

The plugin posts the synopsis as the newest comment on the decision's issue, under its own first line
(`**Decision analysis** of proposal 3 of 3 (decided, Option A), requested by a board user. …`), and shows it in an
**Analysis** panel below **Your review**. The exchange leaves that comment out, except on a page opened on that
comment, where it carries an **Analysis** badge; each earlier analysis keeps its comment in the exchange at its own time,
badged **Analysis (superseded)**. The panel says when the record changed after the analysis (a new proposal, an answer,
an overrule), so it can be run again.

### What a click does

1. Only a board user can analyze; the plugin refuses an agent or the system. On a decision still open the page first
   asks to confirm, because the next run on that issue reads the analysis in its thread, and the confirmation names
   whose run that is; the plugin refuses an unconfirmed request too, naming the same reader. `decided`, `answered`
   and `overruled` ask nothing.

   | State | Next reader of the thread |
   |---|---|
   | `proposed` | the Arbiter, which reviews the proposal |
   | `rejected` | the coordinator, which revises the rejected proposal |
   | `reserved`, `exhausted` | the coordinator, which writes the developer's card |
   | `developer` | the coordinator, which records the developer's answer |

   Both texts come from one table, `NEXT_THREAD_READER` in `src/analysis.ts`.
2. The plugin creates the analyst for the company the first time (a plugin-managed agent, `claude_local`, model
   `claude-opus-5-5`, effort `xhigh`, run timeout 1,500 seconds, no monthly budget, its instructions from the
   settings' **Analyst instructions**, `agents/analyst/AGENTS.md` by default). The manifest asks for the legacy runner and Claude Code's CLI engine
   (`runner: "legacy"`, `adapterConfig.engine: "cli"`); see **The analyst's runner and engine**. Paperclip creates
   every agent paused while it prepares it, so the first click waits
   up to eight seconds for that to finish. The plugin then opens an agent session with the analyst and sends one
   message: the decision's labels and its whole exchange, oldest first: the description (proposal 1) and every
   comment, each with its id, the step the plugin read from its labels, its author and time, and its body. Deleted
   comments and every analysis are left out: a comment whose id an analysis recorded, or one the analyst agent wrote
   (it posts nothing else), so an analysis whose record lost its comment id is left out too. The analyst doesn't
   fetch the decision's comments. The click returns
   once the run starts. The worker streams each analysis's start and end on the channel `analyses.<company id>`, and
   the record page reloads when one of its analyses changes. While the stream isn't connected, the page reloads the
   record every ten seconds until the analysis ends.
3. When the run ends, the plugin checks the reply has the three headings, removes any agent mention links, and posts
   it with the analyst as the author. A comment a plugin posts as its own agent wakes no agent: not the issue's
   assignee, not a mentioned agent. The analyst's run itself has no issue, so it locks and comments on nothing.
4. The plugin logs `arbitration.decision_analyzed` to the company's activity log and keeps the session open, so a
   board user can ask the analyst about the analysis (see **Questions about an analysis**). When a newer analysis of
   the decision is done, the plugin closes the previous one's session, unless the newer one continued it.

One analysis runs per decision at a time. An analysis can be run again at any time; after a failure, **Analyze**
sends to the failed analysis's session, so it joins a retry Paperclip started for that run, if one is still pending
or running.

### The analyst's runner and engine

Every analysis run has no issue. The Paperclip Runner refuses such a run (`paperclip_runner_task_required`), and a
`claude_local` agent on any engine but `cli` runs the Claude Code bundled with Paperclip, which has been too old for
`claude-opus-5-5` (`claude_cli_version_incompatible`). So before it starts an analysis, by click or automatically, the
plugin reads the analyst and refuses while:

- its adapter type is `paperclip_runner`: the refusal gives the two board commands,
  `paperclipai agent update <analyst id> --payload-json '{"runner":"legacy"}'`, then
  `paperclipai agent update <analyst id> --payload-json '{"adapterConfig":{"engine":"cli"}}'`;
- it is `claude_local` with an `adapterConfig.engine` other than `cli`: the refusal gives the second command.

The page shows the refusal beside **Analyze**, with the analyst's id filled in. With `engine: "cli"` and no `command`,
the adapter runs the `claude` on the Paperclip server's `PATH`; a board user may set `command` to another one.

### Automatic Analysis

With **Automatic Analysis** on (off by default), the plugin analyzes a decision, with no click, each time its
`arbitration.state` label changes to `decided`, `answered`, `overruled`, `developer`, `reserved` or `exhausted`:

- It listens to `issue.updated` and, on each event, reads the issue's current labels; the event's payload decides
  nothing.
- Each state is analyzed once: the plugin starts nothing while the newest analysis of the decision, by click or
  automatic and whatever its outcome, is of the same state, proposal and option. A failed or refused automatic
  analysis is not retried; **Analyze** runs it again.
- One at a time: while an analysis of the decision runs, a state change starts nothing. When that analysis ends, the
  plugin checks the decision again and analyzes the state it reached, if that is a listed one not analyzed yet. The
  earlier analysis then shows as superseded.
- Its own comment starts nothing: a comment doesn't change the state label.
- It asks for no confirmation, also on a decision still open (`developer`, `reserved`, `exhausted`): switching the
  setting on is the consent. The comment's first line says it was started automatically, and the page labels the
  analysis **Automatic**.
- The runner and engine check above applies. An automatic analysis it refuses is recorded as failed, with the reason,
  and the page shows it as the last automatic analysis's failure.
- No backfill: a decision already in a listed state when the setting is switched on is analyzed only when its state
  changes again.

### Questions about an analysis

Under the **Analysis** panel's synopsis, an **Ask** box continues the analyst's own conversation for that analysis, so
the analyst already has the decision's history and its analysis loaded. The answer shows in a thread under the
synopsis, with the question and its run. Nothing is posted on the decision's issue, so no agent wakes.

- Only a board user can ask. One question runs per decision at a time; while one runs, **Analyze** and Automatic
  Analysis wait, and when it ends the plugin checks the decision for Automatic Analysis again.
- **Ask** is off, with the reason beside it, when the conversation has ended, an analysis or another question of the
  decision is running, analysis is switched off in the settings, the analyst is paused, still being set up or on a
  runner it can't use (as for **Analyze**), or the question is empty or over 4,000 characters. Questions go only to
  the decision's newest done analysis.
- The plugin sends one message: the decision's state, latest proposal and chosen option now, the comments added since
  the analysis, whole and with analyses left out as for an analysis (read them first), the answering rules
  (`ANSWERING_RULES` in `src/questions.ts`, also in the analyst's instructions under "Questions") and the question. The
  analyst answers from the decision's exchange in its conversation, those comments, its analysis, and the Paperclip
  issues and documents they cite, through Paperclip's API; it cites the comment or proposal behind each fact, names
  its assumptions, says when the record doesn't answer, and changes nothing.
- The answer is saved with the question, with agent mention links turned into plain names. A run that ends with no
  reply text is recorded as a failed question, with the reason. When Paperclip no longer has the session, the plugin
  marks the conversation ended: "This conversation has ended. Analyze again to start a new one."
- Each answered question logs `arbitration.decision_question_answered` (the question, analysis and run ids, not the
  text). The page updates through the `analyses.<company id>` stream; a question's events carry its `questionId`.
- **End conversation** closes the session at once (`arbitration.analysis_conversation_ended`). The thread stays on the
  page, read only. Closing never deletes Claude's own conversation file, so the terminal command still works.

**Continue in your terminal.** The event that ends each of the analyst's runs carries the Claude session id the run
left and the folder it ran in; the plugin keeps both on the analysis and replaces them after each answered question.
Under the thread (and under each earlier analysis's comment) the page shows
`cd <folder> && claude --resume <session id> --fork-session` with a **Copy** button. It opens a copy of the
conversation in the Claude CLI, with your own login, model and permissions; what you ask there doesn't appear on the
page. The command is left out until both values are known (an analysis made before 0.5.0 has none until its first
answered question), when the analyst isn't on `claude_local`, and when its adapter config names its own `cwd`.

### Analyses whose reply wasn't saved

- When a record page loads a decision, the plugin looks at each analysis that isn't done and has a run. When the
  issue's comments hold that analysis's comment (written by the analyst, its first line ending `run <first 8
  characters of the run id>.`), the plugin records the analysis as done with that comment and logs
  `arbitration.decision_analyzed` with `recordedFromPostedComment: true`. This covers a save that failed and a worker
  restart between posting the comment and saving the record.
- When saving an analysis's or an answer's result fails after the retries, the worker keeps the result in memory and
  saves it at the start of that company's next page load or action. A worker restart before then marks the run
  interrupted, as for any running analysis or question.

### Limits

| Limit | Value | What the plugin does |
| --- | --- | --- |
| Message Paperclip passes to an agent | 100,000 characters for a plugin's session message (`PLUGIN_SESSION_MESSAGE_MAX_CHARS`, shared constants, re-exported by the plugin SDK); the host refuses a longer one | Refuses a decision whose message is longer, with its size: a click sees it, an automatic analysis records it as its failure. |
| How long Paperclip delivers the run's events | 30 minutes from the send (`SESSION_EVENT_SUBSCRIPTION_TIMEOUT_MS`, server `plugin-host-services.ts`) | The analyst's run stops at 25 minutes. An analysis still running after 32 minutes shows as interrupted and can be run again. |
| A worker restart | The run's reply can't reach the new worker | At start the worker marks every running analysis and question interrupted. |
| A question | 4,000 characters; its message, with the comments added since the analysis, 100,000 | Refuses a longer question, or a message over the limit (analyze again). A question still running after 32 minutes shows as interrupted. |
| No reply, or a reply without the three headings | Paperclip sends no reply text when the run's last message opens with a narration phrase | Marks the analysis failed and posts nothing. |
| A call outside a click | The run's reply arrives outside any click, so posting is allowed only for a company with saved plugin settings | The page and the action refuse until the settings are saved once. |
| A new agent's setup | Paperclip creates an agent paused, in lifecycle state `preparing` or `verifying`, then readies it | The click waits up to eight seconds; after that the page and the action say the analyst is still being set up. |
| Plugin streams | A server older than this fork's stream bus wiring builds no stream bus, so `GET /api/plugins/:pluginId/bridge/stream/:channel` answers 501; a worker restart closes the stream | The page reloads the record every ten seconds while an analysis of it runs and the stream isn't connected, and stops when it ends. |

The analysis is kept in the plugin's table `decision_analyses` (the record as analysed, status `running`, `done`,
`failed` or `interrupted`, the agent, session, run and comment, the error, its origin `click` or `automatic`, the
board user who asked, if any, when, when its conversation was closed, and the Claude session id and folder of its last
run). Each question is a row of `analysis_questions` (the analysis, the question, the board user who asked, status
`running`, `done`, `failed` or `interrupted`, the answer, run and error, and when). Both go when their issue is
deleted.

### Settings

**Plugins → Arbitration → Settings** has two switches and a text box:

- **Analysis enabled** (on by default): shows **Analyze** on decision records.
- **Automatic Analysis** (off by default): analyzes a decision when its state changes (see **Automatic Analysis**). It
  needs **Analysis enabled**.
- **Analyst instructions**: the analyst's `AGENTS.md`, filled with the instructions this plugin version ships
  (`agents/analyst/AGENTS.md`). The plugin writes the saved text to the analyst, as a new instruction revision, when
  the settings are saved, when the plugin starts and before each analysis or question
  (`ctx.agents.managed.setInstructions`), so an edit made on the analyst's own page is replaced. A saved text stays in
  force across upgrades; empty the box and save to use the shipped instructions again. A failed write refuses the
  click with the reason; after a settings save it is only logged, and the next analysis writes again. The
  `paperclipai arbitration instructions` commands show, set and reset this setting from the command line, and say
  whether the analyst's file matches it (see **Command line**).

Save the settings once for each company that uses Analyze: the plugin posts the analysis after the click, outside any
request, and Paperclip allows that only for a company with saved plugin settings.

### Cost

Each analysis, by click or automatic, is one run of the analyst on Claude Opus 5.5 at `xhigh` effort; Paperclip prices
it like any agent run, under the analyst's name in the cost views. With Automatic Analysis on, the number of runs
follows the number of decisions reaching a listed state, with no click to bound it. The analyst has no monthly budget. To cap its spend, set a budget on the
analyst's own page: the plugin applies its manifest's settings only when it creates the analyst.

## Capabilities

The plugin reads issues and writes one kind of thing to them: the analysis comment. It needs:

- `issues.read`, `issue.comments.read`, `projects.read`, `agents.read`: the records and their exchanges;
- `issue.comments.create`: the analysis comment, posted as the analyst;
- `agents.managed`: the Arbitration Analyst, created per company on first use;
- `events.subscribe`: `issue.updated`, for Automatic Analysis;
- `agent.sessions.create`, `agent.sessions.send`, `agent.sessions.close`: the analyst's session, its runs (an
  analysis and each question) and **End conversation**;
- `database.namespace.migrate`, `database.namespace.read`, `database.namespace.write`: the reviews and analyses
  tables (`migrations/`), which may read the core `issues` table for their foreign keys, and the list's read of the
  core `issue_comments` table (`database.coreReadTables`, which needs no capability);
- `activity.log.write`: one activity entry per review, per analysis, per answered question and per ended conversation;
- `ui.page.register`, `ui.sidebar.register`: the page and its sidebar link.

Each page load reads the current labels, so the page always shows them. Use **Refresh** to load them again. The worker
lists only the issues whose `arbitration.kind` names a record kind (`ctx.issues.list` with `kvLabel`, 500 per call),
then reads the agreement comments' ids, times and labels, without their bodies, in one SQL query on
`public.issue_comments`. That query reads only the comments of the issues the list returned, so the host's issue privacy
still applies. The worker applies the filters and the order itself and returns one page of rows to the page.

## Command line

The `paperclipai` CLI has an `arbitration` command group (`cli/src/commands/client/arbitration.ts`) that calls this
plugin through the same routes as the page. Each command takes `-C <company id>` or the CLI profile's company, and
`--json` for the full result. A decision is named by its identifier (`HLA-1535`) or its issue id.

| Command | What it does |
| --- | --- |
| `paperclipai arbitration latest` | Prints the newest record of any kind, in the page's order, with its review and analysis status and its page's address. |
| `paperclipai arbitration latest --state <state>` | The newest record in that state (`proposed` … `overruled` for decisions, `pending` or `ruled` for audits). `--kind`, `--review` and `--project` apply the page's filters too. No match exits 1; an unknown value exits 2. |
| `paperclipai arbitration resolve <decision> --approve\|--flag [--response "<text>"]` | Records your review, as **Your review** does (`review` action). `--comment <prefix>` names one agreement. |
| `paperclipai arbitration analyze <decision> [--wait] [--confirm-open]` | Starts an analysis, as **Analyze** does (`analyze` action). `--wait` listens to the `analyses.<company id>` stream and prints the analysis when it is posted: exit 0 done, 1 failed, 3 stopped waiting after 32 minutes. |
| `paperclipai arbitration instructions show` | Prints the instructions the plugin writes to the analyst (`instructions` data key). Standard error says whether they are the settings' **Analyst instructions** or the shipped ones, and whether the analyst's `AGENTS.md` matches them. |
| `paperclipai arbitration instructions set <file>` | Saves the file's text (`-` reads standard input) as **Analyst instructions** through the settings route the page uses (`POST /api/plugins/paperclip.arbitration/config`), keeping the other settings; the plugin then writes it to the analyst. An empty file or one over 100,000 characters exits 2; exit 1 when the analyst's file doesn't match afterwards. |
| `paperclipai arbitration instructions reset` | Empties **Analyst instructions**, so the analyst gets the shipped instructions again; exit 1 when the analyst's file doesn't match afterwards. |

`latest` reads the `latest` data key, which takes `kind`, `review`, `state` and `project` and returns the newest match,
the number of matches and the record page's view.

The `instructions` data key returns the instructions the plugin writes to the analyst (`instructions`), whether they
are the settings' text (`source: "saved"`) or the shipped ones (`"shipped"`), the file they go to (`entryFile`), the
settings' limit (`maxChars`) and the analyst (`analyst`, null until the first analysis creates it). It creates no
analyst. The `instructions` commands compare its text with the analyst's file, read with
`GET /api/agents/<id>/instructions-bundle/file?path=AGENTS.md`; saving the settings needs instance admin access.

## Build and install

```sh
pnpm --filter @paperclipai/plugin-arbitration build
paperclipai plugin install --local packages/plugins/plugin-arbitration
```

The build bundles the worker, the manifest and the UI into `dist/`, so a path install runs under a packaged server
without the workspace links. The manifest reads `agents/analyst/AGENTS.md` when it loads, so keep that folder beside
`dist/`. The host applies `migrations/*.sql` when the plugin is installed and before each worker start; each file runs
once.

Upgrading from 0.2.0 adds capabilities, so the upgraded plugin waits for a board user to approve them. Then save the
plugin's settings once for the company (see **Settings**). Upgrading from 0.3.x to 0.4.0 adds `events.subscribe` and
migration `003_analysis_origin.sql`; an existing analyst keeps its runner, engine and command, because Paperclip
applies a managed agent's declaration only when it creates or resets the agent. 0.4.1 changes only the record page's
order and adds no capability. 0.4.2 changes only the record page's look and order (the **Analyze** button takes the
primary colour, and **Your review** moves above the **Analysis** panel) and adds no capability. 0.5.0 adds no capability:
it adds migration `004_analysis_conversations.sql` (marks the conversations of analyses already done as closed, since
earlier versions closed them), the Ask box, **End conversation**, the terminal command, the repair of analyses whose
reply wasn't saved and the `latest` data key. It needs a server whose agent session events carry their company and,
on the run's last event, the session id and folder (`AgentSessionEvent` in the plugin SDK). An existing analyst keeps
its instructions file until a board user resets the agent; each question message carries the answering rules either
way. 0.6.0 adds no capability. It sends the decision's exchange whole in the analysis and question messages instead of
an index, writes the settings' **Analyst instructions** to the analyst (so an existing analyst gets 0.6.0's
instructions, or the saved ones, at the plugin's start), and opens the page on **Not reviewed or changed**. It needs a
server whose plugin session messages may be 100,000 characters (`PLUGIN_SESSION_MESSAGE_MAX_CHARS`) and whose plugin
SDK has `ctx.agents.managed.setInstructions`. On an older server the instructions write fails, so every analysis and
question is refused with that reason instead of sending a message the server would cut at 12,000 characters. 0.6.1
changes only the list's look (each row's **Issue status** shows as a tag) and adds no capability. 0.6.2 shortens an
agreement's outcome to who raised the point and what it was ("Reviewer's question", "Builder's escalation"), since
its kind already says it's an agreement, and "Not labelled" for a comment with neither label. It adds no capability.
0.7.0 pages the list (50 records to a page) and adds no capability. The `records` data key takes the `kind`, `review`,
`state` and `page` parameters, and returns one page with `matches`, `page` and `pageSize`. The manifest adds
`issue_comments` to `database.coreReadTables`, for the agreement comments' read. The list's fast read needs a server
whose plugin SDK's `ctx.issues.list` takes `kvLabel`. An older server ignores the filter and lists every issue, so the
page shows the same records, only more slowly.

## Test

```sh
pnpm --filter @paperclipai/plugin-arbitration test
pnpm --filter @paperclipai/plugin-arbitration typecheck
```
