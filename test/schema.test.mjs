import assert from 'node:assert/strict'
import test from 'node:test'

import {
  ageDays,
  canTransition,
  compareFindings,
  isStale,
  parseEvidence,
  parseRelations,
  viewOf,
} from '../lib/findings/schema.js'

test('transitions follow the documented lifecycle', () => {
  assert.equal(canTransition('open', 'triaged'), true)
  assert.equal(canTransition('open', 'in_progress'), true)
  assert.equal(canTransition('triaged', 'in_progress'), true)
  assert.equal(canTransition('in_progress', 'resolved'), true)
  assert.equal(canTransition('in_progress', 'open'), true)
  assert.equal(canTransition('resolved', 'open'), true)

  // Resolving straight from `open` is allowed: no intermediate step is forced.
  assert.equal(canTransition('open', 'resolved'), true)
  assert.equal(canTransition('triaged', 'resolved'), true)

  // Closed findings only reopen.
  assert.equal(canTransition('resolved', 'in_progress'), false)
  assert.equal(canTransition('wontfix', 'resolved'), false)
})

test('evidence parsing rejects malformed entries and keeps valid ones', () => {
  assert.deepEqual(parseEvidence(undefined), { ok: true, evidence: [] })
  assert.deepEqual(parseEvidence(null), { ok: true, evidence: [] })

  const bad = parseEvidence([{ kind: 'nope', ref: 'x' }])
  assert.equal(bad.ok, false)

  const emptyRef = parseEvidence([{ kind: 'file', ref: '   ' }])
  assert.equal(emptyRef.ok, false)

  const good = parseEvidence([{ kind: 'file', ref: 'src/a.ts', excerpt: 'boom' }])
  assert.equal(good.ok, true)
  assert.deepEqual(good.evidence, [{ kind: 'file', ref: 'src/a.ts', excerpt: 'boom' }])

  // An empty excerpt is dropped rather than stored as a blank string.
  const noExcerpt = parseEvidence([{ kind: 'note', ref: 'seen in CI', excerpt: '' }])
  assert.deepEqual(noExcerpt.evidence, [{ kind: 'note', ref: 'seen in CI' }])
})

test('relation parsing validates type and target', () => {
  assert.equal(parseRelations([{ type: 'blocks', targetId: 'fnd_1' }]).ok, true)
  assert.equal(parseRelations([{ type: 'unknown', targetId: 'fnd_1' }]).ok, false)
  assert.equal(parseRelations([{ type: 'blocks', targetId: '' }]).ok, false)
})

test('sorting prefers priority then age', () => {
  const base = {
    title: 'x',
    status: 'open',
    kind: 'bug',
    discoveredDuring: null,
    discovered: { workspace: '/w', timestamp: '2026-01-01T00:00:00.000Z' },
    evidence: [],
    relations: [],
    provenance: { createdBy: 'model' },
    updatedAt: '2026-01-01T00:00:00.000Z',
  }
  const p3 = { ...base, id: 'a', priority: 'P3', createdAt: '2026-01-01T00:00:00.000Z' }
  const p0new = { ...base, id: 'b', priority: 'P0', createdAt: '2026-01-02T00:00:00.000Z' }
  const p0old = { ...base, id: 'c', priority: 'P0', createdAt: '2026-01-01T00:00:00.000Z' }

  assert.deepEqual([p3, p0new, p0old].sort(compareFindings).map((f) => f.id), ['c', 'b', 'a'])
})

test('age is whole days since creation, and staleness excludes in_progress', () => {
  const finding = {
    id: 'fnd_1',
    title: 'old',
    status: 'open',
    priority: 'P2',
    kind: 'bug',
    discoveredDuring: null,
    discovered: { workspace: '/w', timestamp: '2026-01-01T00:00:00.000Z' },
    evidence: [],
    relations: [],
    provenance: { createdBy: 'model' },
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  }
  const now = new Date('2026-01-15T12:00:00.000Z')

  assert.equal(ageDays(finding, now), 14)
  assert.equal(isStale(finding, now, 14), true)
  assert.equal(isStale({ ...finding, status: 'triaged' }, now, 14), true)
  // Someone is working on it: not stale even though it is old.
  assert.equal(isStale({ ...finding, status: 'in_progress' }, now, 14), false)
  assert.equal(isStale({ ...finding, status: 'resolved' }, now, 14), false)
  assert.equal(isStale(finding, now, 15), false)

  const view = viewOf(finding, now, 14)
  assert.equal(view.ageDays, 14)
  assert.equal(view.stale, true)
})
