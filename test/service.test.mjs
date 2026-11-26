import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { FindingsService, findingsFile } from '../lib/findings/service.js'
import { findProjectRoot } from '@kioju/dsh-cognitive-core'

/** A temporary workspace with a `.git` marker, so it is its own project root. */
function workspace() {
  const dir = mkdtempSync(path.join(tmpdir(), 'cf-'))
  mkdirSync(path.join(dir, '.git'))
  return dir
}

const site = (root) => ({ workspace: root, sessionId: 'session-test', cwd: root })

function readDoc(root) {
  return JSON.parse(readFileSync(findingsFile(root), 'utf8'))
}

test('project root walks up to the nearest .git', () => {
  const root = workspace()
  const nested = path.join(root, 'a', 'b')
  mkdirSync(nested, { recursive: true })
  assert.equal(findProjectRoot(nested), root)
})

test('add stores a finding beside the workspace and lists it', async () => {
  const root = workspace()
  const service = new FindingsService()

  const outcome = await service.add(
    root,
    { title: 'Rust toolchain is missing from PATH', kind: 'dependency', priority: 'P1' },
    site(root),
  )
  assert.equal(outcome.kind, 'created')
  assert.match(outcome.finding.id, /^fnd_/)

  assert.equal(existsSync(findingsFile(root)), true)

  const listed = await service.list(root, { limit: 10 })
  assert.equal(listed.length, 1)
  assert.equal(listed[0].priority, 'P1')
  assert.equal(listed[0].status, 'open')
  assert.equal(listed[0].ageDays, 0)
  assert.equal(listed[0].stale, false)

  // Creation is the first recorded transition.
  assert.deepEqual(listed[0].transitions, [
    { from: null, to: 'open', at: outcome.finding.createdAt, sessionId: 'session-test' },
  ])
})

test('a finding carries the objective node it belongs to', async () => {
  const root = workspace()
  const service = new FindingsService()

  const added = await service.add(
    root,
    { title: 'Empty state looks healthy', kind: 'design-question', node: ' objective/dashboard ' },
    site(root),
  )
  assert.equal(added.kind, 'created')
  assert.equal(added.finding.node, 'objective/dashboard')
  assert.equal(readDoc(root).findings[0].node, 'objective/dashboard')

  // The node survives a fresh service and the list read, which is what the
  // dashboard counts (D84).
  const reread = new FindingsService()
  const listed = await reread.list(root, { limit: 10 })
  assert.equal(listed[0].node, 'objective/dashboard')

  // Optional: a finding without a node is still valid, including old ledgers.
  const other = await service.add(root, { title: 'No node', kind: 'other' }, site(root))
  assert.equal(other.finding.node, undefined)
})

test('recording the same active finding twice reports the original', async () => {
  const root = workspace()
  const service = new FindingsService()

  const first = await service.add(root, { title: 'Flaky test', kind: 'bug' }, site(root))
  const second = await service.add(root, { title: '  flaky   test ', kind: 'bug' }, site(root))

  assert.equal(first.kind, 'created')
  assert.equal(second.kind, 'duplicate')
  assert.equal(second.finding.id, first.finding.id)

  const listed = await service.list(root, { limit: 10 })
  assert.equal(listed.length, 1)
})

test('a different kind is a different finding', async () => {
  const root = workspace()
  const service = new FindingsService()

  await service.add(root, { title: 'Same words', kind: 'bug' }, site(root))
  const other = await service.add(root, { title: 'Same words', kind: 'risk' }, site(root))

  assert.equal(other.kind, 'created')
  assert.equal((await service.list(root, { limit: 10 })).length, 2)
})

test('update accepts documented moves and rejects reopening a closed finding', async () => {
  const root = workspace()
  const service = new FindingsService()
  const added = await service.add(root, { title: 'Something', kind: 'bug' }, site(root))
  assert.equal(added.kind, 'created')

  const started = await service.update(root, added.finding.id, { status: 'in_progress' }, site(root))
  assert.equal(started.kind, 'updated')
  assert.equal(started.finding.status, 'in_progress')
  assert.equal(started.finding.transitions.length, 2)

  const resolved = await service.resolve(root, added.finding.id, 'done', [], site(root))
  assert.equal(resolved.kind, 'updated')

  // A closed finding may only reopen, never jump back into active work.
  const bad = await service.update(root, added.finding.id, { status: 'in_progress' }, site(root))
  assert.equal(bad.kind, 'rejected')
})

test('resolve records the note, the decision, and drops the finding from recall', async () => {
  const root = workspace()
  const service = new FindingsService()
  const added = await service.add(root, { title: 'Missing docs', kind: 'doc-gap' }, site(root))
  assert.equal(added.kind, 'created')

  const before = service.recall(root, 10)
  assert.match(before, /Missing docs/)

  await service.update(root, added.finding.id, { status: 'in_progress' }, site(root))
  const resolved = await service.resolve(root, added.finding.id, 'wrote the page', [], site(root))
  assert.equal(resolved.kind, 'updated')
  assert.equal(resolved.finding.status, 'resolved')
  assert.equal(resolved.finding.resolution.note, 'wrote the page')
  assert.match(resolved.decision.id, /^dec_/)
  assert.equal(resolved.decision.findingId, added.finding.id)
  assert.equal(resolved.decision.action, 'resolved')
  assert.equal(resolved.decision.summary, 'wrote the page')
  assert.equal(resolved.finding.decisionId, resolved.decision.id)

  const stored = await service.read(root, added.finding.id)
  assert.equal(stored.decisions.length, 1)
  assert.equal(stored.decisions[0].id, resolved.decision.id)

  assert.equal(service.recall(root, 10), '')
})

test('closing through update also records a decision', async () => {
  const root = workspace()
  const service = new FindingsService()
  const added = await service.add(root, { title: 'Wont build', kind: 'dependency' }, site(root))

  const closed = await service.update(root, added.finding.id, { status: 'wontfix', note: 'not on this platform' }, site(root))
  assert.equal(closed.kind, 'updated')
  assert.equal(closed.finding.status, 'wontfix')
  assert.equal(closed.decision.action, 'wontfix')
  assert.equal(closed.decision.summary, 'not on this platform')
  assert.equal(closed.finding.decisionId, closed.decision.id)

  const stored = await service.read(root, added.finding.id)
  assert.equal(stored.decisions.length, 1)
})

test('closing through update without a note is refused, not recorded as "marked resolved"', async () => {
  const root = workspace()
  const service = new FindingsService()
  const added = await service.add(root, { title: 'Something broke', kind: 'bug' }, site(root))

  for (const status of ['resolved', 'wontfix', 'duplicate']) {
    const refused = await service.update(root, added.finding.id, { status }, site(root))
    assert.equal(refused.kind, 'rejected', `${status} without a note must be refused`)
    assert.equal(refused.code, 'note_required')
  }
  // A whitespace-only note is not a reason either.
  const blank = await service.update(root, added.finding.id, { status: 'resolved', note: '   ' }, site(root))
  assert.equal(blank.code, 'note_required')

  // Nothing was written: the finding is still open and there is no decision.
  const stored = await service.read(root, added.finding.id)
  assert.equal(stored.finding.status, 'open')
  assert.equal(stored.decisions.length, 0)

  // Priority-only and non-closing moves still work without a note.
  const triaged = await service.update(root, added.finding.id, { status: 'triaged' }, site(root))
  assert.equal(triaged.kind, 'updated')
  const bumped = await service.update(root, added.finding.id, { priority: 'P1' }, site(root))
  assert.equal(bumped.kind, 'updated')
})

test('stale findings are active and old; in_progress is never stale', async () => {
  const root = workspace()
  const created = new Date('2026-01-01T00:00:00.000Z')
  const service = new FindingsService({ now: () => created })
  const old = await service.add(root, { title: 'old issue', kind: 'bug' }, site(root))
  const working = await service.add(root, { title: 'being fixed', kind: 'bug' }, site(root))
  await service.update(root, working.finding.id, { status: 'in_progress' }, site(root))

  const later = new FindingsService({ now: () => new Date('2026-01-20T00:00:00.000Z') })
  const listed = await later.list(root, { limit: 10 })
  const byId = new Map(listed.map((finding) => [finding.id, finding]))
  assert.equal(byId.get(old.finding.id).stale, true)
  assert.equal(byId.get(old.finding.id).ageDays, 19)
  assert.equal(byId.get(working.finding.id).stale, false)

  const recalled = later.recall(root)
  assert.match(recalled, /19d old, still open/)
})

test('recall is ordered by priority and capped', async () => {
  const root = workspace()
  const service = new FindingsService()

  await service.add(root, { title: 'low', kind: 'other', priority: 'P3' }, site(root))
  await service.add(root, { title: 'urgent', kind: 'bug', priority: 'P0' }, site(root))
  await service.add(root, { title: 'next', kind: 'risk', priority: 'P1' }, site(root))

  const recalled = service.recall(root, 2)
  const lines = recalled.split('\n').filter((line) => line.startsWith('- ['))
  assert.equal(lines.length, 2)
  assert.match(lines[0], /urgent/)
  assert.match(lines[1], /next/)
})

test('workspaces are isolated from one another', async () => {
  const a = workspace()
  const b = workspace()
  const service = new FindingsService()

  await service.add(a, { title: 'only in A', kind: 'bug' }, site(a))
  await service.add(b, { title: 'only in B', kind: 'bug' }, site(b))

  const listedA = await service.list(a, { limit: 10 })
  const listedB = await service.list(b, { limit: 10 })
  assert.deepEqual(listedA.map((f) => f.title), ['only in A'])
  assert.deepEqual(listedB.map((f) => f.title), ['only in B'])
})

test('deleting the directory is the reset', async () => {
  const root = workspace()
  const service = new FindingsService()
  await service.add(root, { title: 'will be wiped', kind: 'other' }, site(root))
  assert.equal((await service.list(root, { limit: 10 })).length, 1)

  rmSync(path.join(root, '.dsh', 'cognitive-findings'), { recursive: true, force: true })

  const fresh = new FindingsService()
  assert.equal((await fresh.list(root, { limit: 10 })).length, 0)
})

test('a corrupt document reads as empty instead of throwing', async () => {
  const root = workspace()
  const service = new FindingsService()
  await service.add(root, { title: 'x', kind: 'other' }, site(root))

  writeFileSync(findingsFile(root), '{ not json', 'utf8')

  const fresh = new FindingsService()
  assert.equal((await fresh.list(root, { limit: 10 })).length, 0)
})

test('a v0.1 document without decisions or transitions still reads and upgrades', async () => {
  const root = workspace()
  const timestamp = '2026-01-01T00:00:00.000Z'
  const legacy = {
    schemaVersion: 1,
    workspace: root,
    findings: [{
      id: 'fnd_legacy',
      title: 'legacy row',
      status: 'open',
      priority: 'P2',
      kind: 'other',
      discoveredDuring: null,
      discovered: { workspace: root, timestamp },
      evidence: [],
      relations: [],
      provenance: { createdBy: 'model' },
      createdAt: timestamp,
      updatedAt: timestamp,
    }],
  }
  mkdirSync(path.join(root, '.dsh', 'cognitive-findings'), { recursive: true })
  writeFileSync(findingsFile(root), JSON.stringify(legacy), 'utf8')

  const service = new FindingsService()
  const listed = await service.list(root, { limit: 10 })
  assert.equal(listed.length, 1)
  assert.equal(listed[0].transitions, undefined)

  const updated = await service.update(root, 'fnd_legacy', { status: 'triaged' }, site(root))
  assert.equal(updated.kind, 'updated')
  assert.deepEqual(updated.finding.transitions.map((t) => [t.from, t.to]), [['open', 'triaged']])

  const doc = readDoc(root)
  assert.equal(doc.schemaVersion, 2)
  assert.deepEqual(doc.decisions, [])
})

test('a v0.1 resolution is backfilled into a linked decision on the next write', async () => {
  const root = workspace()
  const timestamp = '2026-01-01T00:00:00.000Z'
  const resolvedAt = '2026-01-02T00:00:00.000Z'
  const legacy = {
    schemaVersion: 1,
    workspace: root,
    findings: [{
      id: 'fnd_old',
      title: 'old resolution',
      status: 'resolved',
      priority: 'P2',
      kind: 'bug',
      discoveredDuring: null,
      discovered: { workspace: root, timestamp },
      evidence: [],
      relations: [],
      provenance: { createdBy: 'model' },
      createdAt: timestamp,
      updatedAt: resolvedAt,
      resolution: { note: 'fixed before v0.2', at: resolvedAt, sessionId: 'session-old' },
    }],
  }
  mkdirSync(path.join(root, '.dsh', 'cognitive-findings'), { recursive: true })
  writeFileSync(findingsFile(root), JSON.stringify(legacy), 'utf8')

  const service = new FindingsService()
  const result = await service.migrate(root)
  assert.equal(result.decisions, 1)

  const stored = await service.read(root, 'fnd_old')
  assert.equal(stored.finding.decisionId, stored.decisions[0].id)
  assert.equal(stored.decisions[0].summary, 'fixed before v0.2')
  assert.equal(stored.decisions[0].action, 'resolved')
  assert.equal(stored.decisions[0].sessionId, 'session-old')

  // Running again is idempotent.
  assert.equal((await service.migrate(root)).decisions, 1)
})
