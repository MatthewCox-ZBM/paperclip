# Arbitration

A Paperclip plugin that lists the decisions a team's agents made, per project, and shows each decision's full exchange
so a person can review it.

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

The **Arbitration** page (`/<company>/arbitration`, linked from the sidebar) lists every record in the company:

- a **project** filter: all projects, one project (by `arbitration.project`), or records with no project;
- a **kind** filter: decisions, release audits, agreements;
- per record: the holder issue, its kind, its outcome (for example "Decided: Option A", "Overruled (was Option A)",
  "Flagged 1, 3", "Agreed with the reviewer (finding)"), its subject items, the holder issue's status and the last
  activity.

Select a record to see its exchange: the holder issue's description and every comment, oldest first, each with its
author, its time, a link to the run that wrote it and its step badge when the comment carries the contract's labels. An
agreement opens on the item issue's thread with the agreement comment highlighted. Links lead to the holder issue and
the subject item's issue.

## Reviews

On a record's page, **Your review** records a person's verdict on it: **Approve** or **Flag as incorrect**, with an
optional note (at most 4,000 characters). Each review is kept with the record as it stood when it was reviewed: its
state, its proposal number and its chosen option. The list's **Review** column and filter show each record's status:

- **Not reviewed**: no review yet;
- **Approved** or **Flagged**: the newest review's verdict, while the record is as that review saw it;
- **Changed since review**: the record moved on after its newest review (a new proposal, an answer, an overrule), so
  it needs a fresh review.

Reviews are append-only and the record's page lists them all, newest first, with the reviewer, the time, the state the
review saw and the note. Only a board user can review: the plugin refuses an agent or the system.

A review is stored only in the plugin's own table, `decision_reviews` in the plugin's database namespace, and logged
to the company's activity log as `arbitration.decision_reviewed` on the record's issue. Nothing on the issue changes
and no agent is woken. A record's reviews go when its issue is deleted.

## Capabilities

The plugin reads issues and writes nothing to them. It needs:

- `issues.read`, `issue.comments.read`, `projects.read`, `agents.read`: the records and their exchanges;
- `database.namespace.migrate`, `database.namespace.read`, `database.namespace.write`: the reviews table
  (`migrations/`), which may read the core `issues` table for its foreign key;
- `activity.log.write`: one activity entry per review;
- `ui.page.register`, `ui.sidebar.register`: the page and its sidebar link.

Each page load lists the company's issues (500 per call) and reads the comments of agreement holders, so the page
always shows the current labels. Use **Refresh** to load them again.

## Build and install

```sh
pnpm --filter @paperclipai/plugin-arbitration build
paperclipai plugin install --local packages/plugins/plugin-arbitration
```

The build bundles the worker, the manifest and the UI into `dist/`, so a path install runs under a packaged server
without the workspace links. The host applies `migrations/*.sql` when the plugin is installed and before each worker
start; each file runs once.

## Test

```sh
pnpm --filter @paperclipai/plugin-arbitration test
pnpm --filter @paperclipai/plugin-arbitration typecheck
```
