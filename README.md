# dsh-cognitive-findings

> 日本語: [README.ja.md](README.ja.md)

A deferral queue for DSH agents. While working on one task you notice a problem that belongs to another. The two obvious responses are both bad: detour and fix it now (the original task drifts), or ignore it (the discovery is lost). This plugin adds the third option — record it in one call, keep working, pick it up later.

It is **not** a task list. A todo says "I decided to do this". A finding says "I did not plan this, but it exists". The plugin is built so the agent never has to decide whether it is drifting: recording *is* the deferral.

## Why this exists

Long work accumulates side discoveries. The cost is not the fix; it is the context switch. Fixing it now can take the session away from the objective, and ignoring it loses a real problem. The queue keeps the discovery and the current task separate, so neither has to win. The aim is not a bigger backlog; it is a current task that keeps its course.

This is the deferral half of `dsh-cognitive-*`. The graph (`@kioju/dsh-cognitive-model`) keeps the objective and the current position; the findings ledger keeps what was noticed but not done. The dashboard shows both in one place.

## What you get

- A place for out-of-scope problems that does not derail the current task.
- The agent records in one call and continues; open findings appear in the next prompt's context and in the Cognition tab.
- Closing a finding writes an immutable decision record: why it was closed.
- A stale marker for findings nobody has looked at, without a gate.
- The human can list, inspect, and resolve from `/cognitive-findings`.

It pays off when the work is long enough that a side problem would otherwise pull the session off course. For a single short task, a note in the conversation is enough.

## What it is not

- **Not a gate.** `priority` is a hint; nothing refuses to proceed because a `P0` is open.
- **Not a task list.** A todo is planned work; a finding is unplanned.
- **Not auto-capture.** The plugin does not invent findings from tool failures; the agent records what it noticed.
- **Not a second history.** It stores the problem, its status, and its decisions, not the conversation.

## What happens after install

- Four tools: `finding_add`, `finding_list`, `finding_update`, `finding_resolve`.
- A short standing instruction: record instead of detouring.
- A passive recall context: open findings appear in the prompt without being asked for; stale rows are marked.
- `/cognitive-findings` for the human: list, `all`, `stale [days]`, `show <id>`, `resolve <id> <note>`.
- One UI card per tool call.
- No setup. The ledger starts empty; an empty ledger is normal.

## Install

In DSH, open **Plugins**, choose **Add plugin**, and enter `@kioju/dsh-cognitive-findings`. From a shell the same install is:

```
dsh plugin add @kioju/dsh-cognitive-findings
```

The plugin is enabled when it is added; switch it on in **Plugins** if it is not.

The package is its own bundle (`dsh.bundle.patch`), and `@kioju/dsh-cognitive-core` arrives as an ordinary dependency — no checkout, no build step, nothing to place beside the package.

This plugin needs neither the model nor the dashboard. The **Cognition** tab that lists the findings is `@kioju/dsh-cognitive-dashboard`; the graph that keeps the objective is `@kioju/dsh-cognitive-model`. Each is independent.

## First five minutes

Nothing to configure. The agent records when it notices. To try the loop, ask it to record a real observation:

> While you work, if you notice a problem outside the current task, record it with `finding_add` instead of fixing it, then continue. At the end, show me the open findings.

Then:

- `/cognitive-findings` lists the backlog with priority, kind, status, age, and stale rows.
- The Cognition tab shows the same findings under **Open findings** (install the dashboard).
- Resolve one with `/cognitive-findings resolve <id> <note>`; the note becomes a decision record.

If nothing appears, check that the plugin is enabled and the session is in the workspace you meant. If both are true, the agent had nothing to record — the queue is passive. Ask it to record a specific problem you already know about; that is the test that the loop is connected.

## Using it

### When to record

- a bug in another area
- a doc gap
- a design question that should not be answered now
- a risk noticed while doing something else
- a dependency that needs an upgrade

### When not to record

- work that belongs to the current task — just do it
- a guess about a problem you have not observed — record what you saw
- a duplicate of an active finding — the plugin returns the original, which is the signal that recall did not work

### Priority

`P0`–`P3`, a hint, never enforcement. The list is ordered by priority, then oldest first.

### Closing

`finding_resolve` (agent) or `resolve` (human) appends an immutable decision record to the same document and links it from the finding: action, summary, evidence, time, session. Reopening keeps the last decision; a second closure appends a second decision.

### Staleness

`open` and `triaged` findings older than `staleAfterDays` (default 14) are marked stale in recall, in `/cognitive-findings`, and on the UI card. `in_progress` is never stale — someone is already working on it, which is what staleness is asking for.

### Duplicates

Recording the same active title and kind twice returns the original. That is also the signal that recall did not work.

### Command reference

| Command | What it does |
|---|---|
| `/cognitive-findings` | Active findings, stale rows marked |
| `/cognitive-findings all` | Every finding, including closed ones |
| `/cognitive-findings stale [days]` | Active findings older than the threshold |
| `/cognitive-findings show <id>` | One finding with history and decision record |
| `/cognitive-findings resolve <id> <note>` | Close a finding and record the decision |

## The Cognition tab

The dashboard reads the findings ledger directly, so open findings show there even without the model plugin. The tab lists them by priority with kind, age, status, and staleness. Install `@kioju/dsh-cognitive-dashboard` for that view; it is the human half of the same loop.

## Storage

```
<projectRoot>/.dsh/cognitive-findings/findings.json
```

`<projectRoot>` is the nearest ancestor containing `.git`, or the session's working directory when there is none — the same rule DSH uses for `<projectRoot>/.dsh/skills`.

The document is plain JSON (`schemaVersion: 2`): `findings` plus `decisions`. Read it, edit it, or commit it. A v0.1 document (no `decisions`, no `transitions`) is read as-is and upgraded on the next write.

## Reset

```sh
rm -rf <projectRoot>/.dsh/cognitive-findings
```

That is the whole deletion story. There is no delete tool, no soft-delete flag, and no retention policy — by design. A ledger that needs a maintenance mechanism has already outgrown itself.

## Config

```yaml
- id: cognitive-findings
  name: '@kioju/dsh-cognitive-findings'
  config:
    staleAfterDays: 14
    recallLimit: 10
```

`recallLimit` caps how many active findings the passive context shows.

## Design notes

- **No gate.** `priority` is a hint, never an enforcement. Nothing refuses to proceed because a `P0` is open.
- **No self-assessment.** The agent is never asked "is this out of scope?" — only "what did you notice?". The finding records which session it came from (`discoveredDuring`), and that is enough to know it was a deferral.
- **Duplicates are reported, not added.** Recording the same active title and kind twice returns the original, which is also the signal that recall did not work.
- **Corrupt files read as empty.** A hand-edited or truncated document never takes the plugin down.
- **No auto-capture.** Observing tool failures and inventing findings was deliberately left out: false positives would poison the ledger before recall has proven itself.

## Compatibility

Built against DSH `0.2.2-rc.3` (`engines.dsh: >=0.2.2-rc.3 <0.3.0`).

The plugin imports nothing from `@deepseek-ai/*`; it declares the small slice of the host surface it uses structurally in `src/cordis.ts`. Re-verify that slice against the installed release before upgrading DSH.

## Development

```sh
npm install
npm run build
npm test              # node --test (spawns one process per test file)
npm run test:sandbox  # in-process runner for environments that deny child spawn
```

`npm test` needs to spawn test processes. Inside the DSH sandbox that spawn can be denied, so `npm run test:sandbox` imports the same test files into one process instead. Both run the same cases; use the sandbox variant only where the runner itself is blocked.

Tests use the built-in Node test runner and a stand-in host, so they run without a DSH installation.

## The family

`dsh-cognitive-*` keeps the material for the next decision outside the conversation: the objective and how the work decomposes, what has been decided and constrained, what is still open, and what was noticed but deferred.

| Package | Role | If it is missing |
|---|---|---|
| `@kioju/dsh-cognitive-model` | The graph and the recall block | No tree and no recall block; findings still work |
| `@kioju/dsh-cognitive-dashboard` | The Cognition tab | The agent still records; you have no view |
| `@kioju/dsh-cognitive-findings` | This deferral queue | Out-of-scope discoveries have nowhere durable to go |
| `@kioju/dsh-cognitive-core` | Shared library | Installed automatically |

Each plugin is independent. Install model + dashboard for the full view; add findings for the deferral loop.

## License

MIT
