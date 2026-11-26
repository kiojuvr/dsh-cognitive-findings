import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { registerFindingsCommand } from '../lib/findings/command.js'
import { FindingsService, findingsFile } from '../lib/findings/service.js'

function workspace() {
  const dir = mkdtempSync(path.join(tmpdir(), 'cf-command-'))
  mkdirSync(path.join(dir, '.git'))
  return dir
}

function host() {
  const commands = new Map()
  const ctx = {
    inject(deps, callback) {
      assert.deepEqual(deps, ['commands'])
      callback(ctx)
    },
    commands: {
      register(definition) {
        commands.set(definition.name, definition)
        return () => {}
      },
    },
  }
  return { ctx, commands }
}

function agent(cwd) {
  return { sessionId: 'session-command', session: { header: { cwd } } }
}

async function invoke(commands, cwd, rawInput) {
  const command = commands.get('cognitive-findings')
  assert.ok(command, 'the /cognitive-findings command is registered')
  return command.handler({ commandId: 'cmd_1', agent: agent(cwd), rawInput })
}

function seedOld(root, overrides = {}) {
  const timestamp = new Date(Date.now() - 30 * 86_400_000).toISOString()
  const finding = {
    id: 'fnd_old',
    title: 'Old deferred issue',
    status: 'open',
    priority: 'P2',
    kind: 'bug',
    discoveredDuring: null,
    discovered: { workspace: root, timestamp },
    evidence: [{ kind: 'file', ref: 'src/a.ts', excerpt: 'boom' }],
    relations: [],
    transitions: [{ from: null, to: 'open', at: timestamp, sessionId: 'session-old' }],
    provenance: { createdBy: 'model' },
    createdAt: timestamp,
    updatedAt: timestamp,
    ...overrides,
  }
  mkdirSync(path.join(root, '.dsh', 'cognitive-findings'), { recursive: true })
  writeFileSync(
    findingsFile(root),
    JSON.stringify({ schemaVersion: 2, workspace: root, findings: [finding], decisions: [] }),
    'utf8',
  )
}

test('a bare /cognitive-findings lists active findings and marks stale rows', async () => {
  const root = workspace()
  seedOld(root)
  const { ctx, commands } = host()
  registerFindingsCommand(ctx, new FindingsService())

  const result = await invoke(commands, root, '')
  assert.equal(result.kind, 'success')
  assert.match(result.text, /1 active finding/)
  assert.match(result.text, /1 stale/)
  assert.match(result.text, /Old deferred issue/)
  assert.match(result.text, /30d stale/)
  assert.match(result.text, /triage or close/)
})

test('/cognitive-findings stale takes an explicit threshold', async () => {
  const root = workspace()
  seedOld(root)
  const { ctx, commands } = host()
  registerFindingsCommand(ctx, new FindingsService())

  const wide = await invoke(commands, root, ' stale 60')
  assert.match(wide.text, /no active finding is 60 days old/)

  const narrow = await invoke(commands, root, ' stale 7')
  assert.match(narrow.text, /1 finding older than 7 days/)
})

/**
 * `compareFindings` sorts by priority first, so a pile of young P0 findings
 * sorts ahead of one old P3. That is exactly the shape that used to hide the
 * old one: the command listed 50 rows and only then asked which were stale.
 */
function seedYoungAboveOld(root, youngCount) {
  const now = Date.now()
  const recent = new Date(now - 86_400_000).toISOString()
  const old = new Date(now - 30 * 86_400_000).toISOString()
  const base = {
    status: 'open',
    kind: 'bug',
    discoveredDuring: null,
    evidence: [],
    relations: [],
    transitions: [{ from: null, to: 'open', at: recent, sessionId: 'session-old' }],
    provenance: { createdBy: 'model' },
  }
  const findings = Array.from({ length: youngCount }, (_, index) => ({
    ...base,
    id: `fnd_young${index}`,
    title: `Young issue ${index}`,
    priority: 'P0',
    discovered: { workspace: root, timestamp: recent },
    createdAt: recent,
    updatedAt: recent,
  }))
  findings.push({
    ...base,
    id: 'fnd_old',
    title: 'Old deferred issue',
    priority: 'P3',
    discovered: { workspace: root, timestamp: old },
    createdAt: old,
    updatedAt: old,
  })
  mkdirSync(path.join(root, '.dsh', 'cognitive-findings'), { recursive: true })
  writeFileSync(
    findingsFile(root),
    JSON.stringify({ schemaVersion: 2, workspace: root, findings, decisions: [] }),
    'utf8',
  )
}

test('/cognitive-findings stale is not truncated by younger findings', async () => {
  const root = workspace()
  seedYoungAboveOld(root, 54)
  const { ctx, commands } = host()
  registerFindingsCommand(ctx, new FindingsService())

  const stale = await invoke(commands, root, ' stale 14')
  assert.equal(stale.kind, 'success')
  assert.match(stale.text, /1 finding older than 14 days/)
  assert.match(stale.text, /fnd_old/)

  // The list still shows a bounded number of rows, but says so — and the stale
  // count is the real one, not the count among the shown rows.
  const all = await invoke(commands, root, '')
  assert.match(all.text, /^55 active findings · 1 stale \(showing 50\)/)
  // The backlog's weight: the distribution is over the whole set, not the shown rows.
  assert.match(all.text, /^by priority: P0 54 · P3 1$/m)
})

test('/cognitive-findings show renders evidence, history, and the decision record', async () => {
  const root = workspace()
  seedOld(root, {
    status: 'resolved',
    decisionId: 'dec_1',
    resolution: { note: 'fixed it', at: new Date().toISOString() },
    transitions: [
      { from: null, to: 'open', at: new Date(Date.now() - 30 * 86_400_000).toISOString() },
      { from: 'open', to: 'resolved', at: new Date().toISOString(), note: 'fixed it' },
    ],
  })
  const file = JSON.parse(readFileSync(findingsFile(root), 'utf8'))
  file.decisions = [{
    id: 'dec_1',
    findingId: 'fnd_old',
    action: 'resolved',
    summary: 'fixed it',
    evidence: [],
    at: new Date().toISOString(),
    sessionId: 'session-old',
  }]
  writeFileSync(findingsFile(root), JSON.stringify(file), 'utf8')

  const { ctx, commands } = host()
  registerFindingsCommand(ctx, new FindingsService())

  const result = await invoke(commands, root, ' show fnd_old')
  assert.equal(result.kind, 'success')
  assert.match(result.text, /status resolved/)
  assert.match(result.text, /evidence:/)
  assert.match(result.text, /history:/)
  assert.match(result.text, /open → resolved/)
  assert.match(result.text, /decision dec_1 · resolved/)
  assert.match(result.text, /fixed it/)
})

test('/cognitive-findings resolve closes the finding and records a decision', async () => {
  const root = workspace()
  seedOld(root)
  const { ctx, commands } = host()
  const service = new FindingsService()
  registerFindingsCommand(ctx, service)

  const result = await invoke(commands, root, ' resolve fnd_old replaced the parser')
  assert.equal(result.kind, 'success')
  assert.match(result.text, /resolved \[P2\] fnd_old/)
  assert.match(result.text, /decision dec_/)

  const stored = await service.read(root, 'fnd_old')
  assert.equal(stored.finding.status, 'resolved')
  assert.equal(stored.decisions.length, 1)
  assert.equal(stored.decisions[0].summary, 'replaced the parser')
  assert.equal(stored.finding.decisionId, stored.decisions[0].id)

  const missingNote = await invoke(commands, root, ' resolve fnd_old')
  assert.equal(missingNote.kind, 'error')
})

test('unknown subcommands and unknown ids are direct errors', async () => {
  const root = workspace()
  seedOld(root)
  const { ctx, commands } = host()
  registerFindingsCommand(ctx, new FindingsService())

  const unknown = await invoke(commands, root, ' nonsense')
  assert.equal(unknown.kind, 'error')
  assert.match(unknown.text, /unknown subcommand/)

  const typo = await invoke(commands, root, ' state')
  assert.equal(typo.kind, 'error')
  assert.match(typo.text, /did you mean "stale"/)

  const missing = await invoke(commands, root, ' show fnd_nope')
  assert.equal(missing.kind, 'error')
  assert.match(missing.text, /no finding with id/)

  const help = await invoke(commands, root, ' help')
  assert.equal(help.kind, 'success')
  assert.match(help.text, /\/cognitive-findings resolve/)
})

test('with no workspace the command reports it instead of guessing', async () => {
  const { ctx, commands } = host()
  registerFindingsCommand(ctx, new FindingsService())
  const result = await invoke(commands, undefined, '')
  assert.equal(result.kind, 'error')
  assert.match(result.text, /no workspace/)
})
