# dsh-cognitive-findings

A deferral queue for [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) agents.

While working on one task you notice a problem that belongs to another. The two
obvious responses are both bad: detour and fix it now (the original task drifts),
or ignore it (the discovery is lost). This plugin adds the third option —
record it in one call, keep working, and pick it up later.

It is **not** a task list. A todo says "I decided to do this". A finding says
"I did not plan this, but it exists". The plugin is built so the agent never has
to decide whether it is drifting: recording *is* the deferral.

## What it contributes

| Contribution | Effect |
|---|---|
| `finding_add` | Record a problem noticed during other work. One call, then continue. |
| `finding_list` | Read the backlog, highest priority first, with age and staleness. |
| `finding_update` | Change status or priority. Closing records a decision. |
| `finding_resolve` | Close it with a note saying how; the note becomes a decision record. |
| A short instruction section | Tells the model to record instead of detouring. |
| A passive recall context | Open findings appear in context without being asked for; stale rows are marked. |
| `/cognitive-findings` | Human command: list, `all`, `stale [days]`, `show <id>`, `resolve <id> <note>`. |
| UI cards | One `tool.call.toolview` card per tool, driven by persisted `presentationMeta`. |

Nothing here blocks work. There is no gate, no required resolution, and no
approval step.

## Decision records

Closing a finding is a decision, so it is recorded as one. `finding_resolve` and
a closing `finding_update` append an immutable decision record to the same
document and link it from `Finding.decisionId`:

```json
{
  "id": "dec_...",
  "findingId": "fnd_...",
  "action": "resolved",
  "summary": "installed rustup and rebuilt",
  "evidence": [],
  "at": "2026-11-14T05:00:00.000Z",
  "sessionId": "session-..."
}
```

The old `resolution` field is still written so v0.1 readers keep working.
Reopening a finding keeps its last decision; a second closure appends a second
decision.

## Staleness

`open` and `triaged` findings that are older than `staleAfterDays` (default 14)
are marked stale in recall, in `/cognitive-findings`, and on the UI card. `in_progress` is
never stale — someone is already working on it, which is what staleness is
asking for.

Tune the plugin through the bundle row's `config`:

```yaml
- id: cognitive-findings
  name: 'dsh-cognitive-findings'
  config:
    staleAfterDays: 14
    recallLimit: 10
```

`recallLimit` caps how many active findings the passive context shows.

## Install

Every cognitive plugin installs with the same four steps.

1. Put the shared library in a sibling checkout named `dsh-cognitive-core`. It
   ships its built `lib/`, so it needs no build step of its own, and it is never
   added to DSH directly.
2. In this plugin's directory, run `npm install`, then `npm run build` when the
   package declares a build script. `npm install` links `dsh-cognitive-core` into
   the checkout, because a linked checkout keeps its own `node_modules`.
3. Add this directory to DSH: **Plugins > Add plugin**, or
   `dsh plugin --profile <profile> add <absolute path>` from a shell. The
   installer writes the `link:` dependency and the bundle entry into the
   profile's `package.json`; do not edit it by hand.
4. The plugin is enabled when it is added. If it is not, enable it in
   **Plugins**.

The plugin is its own bundle (`dsh.bundle.patch`), so the profile needs no other
entry. A browser half, when the package declares one (`dsh.client`), is served
from the checkout; reload the page after changing it.

## Storage

Findings live beside the workspace, not in the DSH home:

```
<projectRoot>/.dsh/cognitive-findings/findings.json
```

`<projectRoot>` is the nearest ancestor containing `.git`, or the session's
working directory when there is none. This is the same rule DSH uses for
`<projectRoot>/.dsh/skills`, so findings sit next to the project-local directory
the rest of the harness already respects.

The document is plain JSON (`schemaVersion: 2`): `findings` plus `decisions`.
Read it, edit it, or commit it. A v0.1 document (no `decisions`, no
`transitions`) is read as-is and upgraded on the next write.

## Reset

```sh
rm -rf <projectRoot>/.dsh/cognitive-findings
```

That is the whole deletion story. There is no delete tool, no soft-delete flag,
and no retention policy — by design. A ledger that needs a maintenance mechanism
has already outgrown itself.

## Design notes

- **No gate.** `priority` is a hint, never an enforcement. Nothing refuses to
  proceed because a `P0` is open.
- **No self-assessment.** The agent is never asked "is this out of scope?" —
  only "what did you notice?". The finding records which session it came from
  (`discoveredDuring`), and that is enough to know it was a deferral.
- **Duplicates are reported, not added.** Recording the same active title and
  kind twice returns the original, which is also the signal that recall did not
  work.
- **Corrupt files read as empty.** A hand-edited or truncated document never
  takes the plugin down.
- **No auto-capture.** Observing tool failures and inventing findings was
  deliberately left out of v0.2: false positives would poison the ledger before
  recall has proven itself.

## Compatibility

Built against DSH `0.2.2-rc.3` (`engines.dsh: >=0.2.2-rc.3 <0.3.0`).

The plugin imports nothing from `@deepseek-ai/*`; it declares the small slice of
the host surface it uses structurally in `src/cordis.ts`. Re-verify that slice
against the installed release before upgrading DSH.

## Development

```sh
npm install
npm run build
npm test              # node --test (spawns one process per test file)
npm run test:sandbox  # in-process runner for environments that deny child spawn
```

`npm test` needs to spawn test processes. Inside the DSH sandbox that spawn can
be denied, so `npm run test:sandbox` imports the same test files into one
process instead. Both run the same cases; use the sandbox variant only where the
runner itself is blocked.

Tests use the built-in Node test runner and a stand-in host, so they run without
a DSH installation.

## License

MIT
