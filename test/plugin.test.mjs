import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { apply } from '../lib/index.js'
import { findingsFile } from '../lib/findings/service.js'

/**
 * A stand-in for the Cordis host: records what the plugin registers and offers
 * nothing else. It exercises the real plugin wiring without booting DSH.
 */
function fakeHost({ withCommands = false, workingDirectory } = {}) {
  const tools = new Map()
  const sections = []
  const contexts = []
  const listeners = new Map()
  const commands = new Map()
  const ctx = {
    tools: {
      register(definition) {
        tools.set(definition.name, definition)
        return () => tools.delete(definition.name)
      },
    },
    systemPrompt: {
      section(section) {
        sections.push(section)
        return () => {}
      },
      context(context) {
        contexts.push(context)
        return () => {}
      },
    },
    on(event, listener) {
      const bucket = listeners.get(event) ?? []
      bucket.push(listener)
      listeners.set(event, bucket)
      return () => {}
    },
    get(name) {
      if (name === 'workingDirectory') return workingDirectory
      return undefined
    },
    ...(withCommands
      ? {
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
      : {}),
  }
  return { ctx, tools, sections, contexts, listeners, commands }
}

function workspace() {
  const dir = mkdtempSync(path.join(tmpdir(), 'cf-plugin-'))
  mkdirSync(path.join(dir, '.git'))
  return dir
}

function exec(cwd, sessionId = 'session-test') {
  return { agent: { sessionId, session: { header: { cwd } } } }
}

function recallText(contexts, assembly = {}) {
  const provider = contexts.find((entry) => entry.name === 'cognitive-findings:open')
  assert.ok(provider, 'recall context is registered')
  return provider.text(assembly)
}

test('registers four tools, one instruction section, one recall context, and the assemble warm-up', () => {
  const host = fakeHost()
  apply(host.ctx)

  assert.deepEqual(
    [...host.tools.keys()].sort(),
    ['finding_add', 'finding_list', 'finding_resolve', 'finding_update'],
  )
  assert.equal(host.sections.length, 1)
  assert.equal(host.sections[0].name, 'cognitive-findings:instruction')
  assert.match(host.sections[0].text, /finding_add/)
  assert.match(host.sections[0].text, /decision record/)
  assert.equal(host.contexts.length, 1)
  assert.equal(host.contexts[0].name, 'cognitive-findings:open')
  assert.equal(host.contexts[0].required, false)
  assert.equal((host.listeners.get('system-prompt/assemble') ?? []).length, 1)
  assert.equal(host.commands.size, 0, 'no command adapter, no command')
})

test('registers the /cognitive-findings command when a command adapter is composed', () => {
  const host = fakeHost({ withCommands: true })
  apply(host.ctx)
  assert.equal(host.commands.size, 1)
  assert.equal(host.commands.get('cognitive-findings').name, 'cognitive-findings')
  assert.match(host.commands.get('cognitive-findings').input.hint, /stale/)
})

test('the optional commands service is reached only through inject', () => {
  // Cordis throws on reading an undeclared service property. This host
  // reproduces that rule so a direct `ctx.commands` probe fails the test.
  const tools = new Map()
  const commands = new Map()
  const child = {
    commands: {
      register(definition) {
        commands.set(definition.name, definition)
        return () => {}
      },
    },
  }
  const ctx = {
    tools: {
      register(definition) {
        tools.set(definition.name, definition)
        return () => {}
      },
    },
    systemPrompt: {
      section() {
        return () => {}
      },
      context() {
        return () => {}
      },
    },
    on() {
      return () => {}
    },
    inject(deps, callback) {
      assert.deepEqual(deps, ['commands'])
      callback(child)
    },
  }
  Object.defineProperty(ctx, 'commands', {
    get() {
      throw new Error('cannot get property "commands" without inject')
    },
  })

  apply(ctx)
  assert.equal(commands.size, 1)
  assert.equal(tools.size, 4)
})

test('recall renders at the first assembly when the assembly carries an agent', async () => {
  const root = workspace()

  // Seed a finding through a separate host so the second host starts cold.
  const seed = fakeHost()
  apply(seed.ctx)
  await seed.tools
    .get('finding_add')
    .execute({ title: 'Seeded before this session', kind: 'bug', priority: 'P1' }, exec(root))

  const host = fakeHost()
  apply(host.ctx)

  const [warmUp] = host.listeners.get('system-prompt/assemble')
  const assembly = { agent: { session: { header: { cwd: root } } } }
  await warmUp({}, assembly, async () => ({}))

  const text = host.contexts[0].text(assembly)
  assert.match(text, /Seeded before this session/)
  assert.match(text, /P1/)
})

test('add, list, recall, and resolve work through the tool surface', async () => {
  const root = workspace()
  const host = fakeHost()
  apply(host.ctx)

  const added = await host.tools
    .get('finding_add')
    .execute(
      { title: 'Rust toolchain missing', kind: 'dependency', priority: 'P1', node: 'objective/verification' },
      exec(root),
    )
  assert.equal(added.ok, true)
  assert.equal(added.duplicate, undefined)
  assert.equal(added.finding.status, 'open')
  assert.equal(added.finding.ageDays, 0)
  assert.equal(added.finding.node, 'objective/verification')

  const rendered = host.tools.get('finding_add').output.render({}, added)
  assert.equal(rendered[0].type, 'text')
  assert.match(rendered[0].text, /keep working/)
  assert.match(rendered[0].text, /node: objective\/verification/)

  const meta = host.tools.get('finding_add').output.presentationMeta({}, added)
  assert.equal(meta.v, 1)
  assert.equal(meta.action, 'add')
  assert.equal(meta.finding.title, 'Rust toolchain missing')
  assert.equal(meta.finding.priority, 'P1')

  const listed = await host.tools.get('finding_list').execute({}, exec(root))
  assert.equal(listed.count, 1)
  assert.equal(listed.staleCount, 0)
  assert.equal(listed.findings[0].title, 'Rust toolchain missing')

  const listedText = host.tools.get('finding_list').output.render({}, listed)[0].text
  assert.match(listedText, /dependency, open, 0d\)/)

  // The recall provider reads the cache the tool call warmed.
  const recall = recallText(host.contexts)
  assert.match(recall, /Rust toolchain missing/)
  assert.match(recall, /P1/)

  const resolved = await host.tools
    .get('finding_resolve')
    .execute({ id: added.finding.id, note: 'installed rustup' }, exec(root))
  assert.equal(resolved.ok, true)
  assert.equal(resolved.finding.status, 'resolved')
  assert.match(resolved.decision.id, /^dec_/)
  assert.equal(resolved.finding.decisionId, resolved.decision.id)

  const resolveMeta = host.tools.get('finding_resolve').output.presentationMeta({}, resolved)
  assert.equal(resolveMeta.action, 'resolve')
  assert.equal(resolveMeta.decision.summary, 'installed rustup')
  assert.equal(resolveMeta.finding.status, 'resolved')

  assert.equal(recallText(host.contexts), '')
})

test('closing with finding_update records a decision too', async () => {
  const root = workspace()
  const host = fakeHost()
  apply(host.ctx)

  const added = await host.tools.get('finding_add').execute({ title: 'Not worth it', kind: 'other' }, exec(root))
  const closed = await host.tools
    .get('finding_update')
    .execute({ id: added.finding.id, status: 'wontfix', note: 'by design' }, exec(root))

  assert.equal(closed.ok, true)
  assert.equal(closed.decision.action, 'wontfix')
  assert.equal(closed.finding.decisionId, closed.decision.id)
})

test('a repeated finding reports the original instead of duplicating', async () => {
  const root = workspace()
  const host = fakeHost()
  apply(host.ctx)

  const first = await host.tools.get('finding_add').execute({ title: 'Flaky test', kind: 'bug' }, exec(root))
  const second = await host.tools.get('finding_add').execute({ title: 'flaky test', kind: 'bug' }, exec(root))

  assert.equal(second.ok, true)
  assert.equal(second.duplicate, true)
  assert.equal(second.finding.id, first.finding.id)

  const listed = await host.tools.get('finding_list').execute({}, exec(root))
  assert.equal(listed.count, 1)
})

test('invalid arguments throw so the call is reported as an error', async () => {
  const root = workspace()
  const host = fakeHost()
  apply(host.ctx)

  await assert.rejects(() => host.tools.get('finding_add').execute({ title: 'x', kind: 'nonsense' }, exec(root)))
  await assert.rejects(() => host.tools.get('finding_add').execute({ kind: 'bug' }, exec(root)))
  await assert.rejects(() => host.tools.get('finding_update').execute({ id: 'fnd_missing' }, exec(root)))
})

test('a missing id is a domain refusal, not a thrown error', async () => {
  const root = workspace()
  const host = fakeHost()
  apply(host.ctx)

  const updated = await host.tools.get('finding_update').execute({ id: 'fnd_nope', status: 'triaged' }, exec(root))
  assert.equal(updated.ok, false)
  assert.match(updated.error, /no finding/)

  const rendered = host.tools.get('finding_update').output.render({}, updated)
  assert.match(rendered[0].text, /not updated/)

  const meta = host.tools.get('finding_update').output.presentationMeta({}, updated)
  assert.equal(meta.ok, false)
  assert.match(meta.error, /no finding/)
})

test('falls back to the session header id and labels it without a doubled prefix', async () => {
  const root = workspace()
  const host = fakeHost()
  apply(host.ctx)

  const added = await host.tools.get('finding_add').execute(
    { title: 'Recorded from a header-only agent', kind: 'other' },
    { agent: { session: { header: { id: 'session-from-header', cwd: root } } } },
  )

  assert.equal(added.ok, true)
  assert.equal(added.finding.discovered.sessionId, 'session-from-header')
  assert.equal(added.finding.discoveredDuring.kind, 'session')
  assert.equal(added.finding.discoveredDuring.id, 'session-from-header')
  // Regression: the raw id already starts with `session-`, so slicing it
  // produced the label `session session-…`.
  assert.equal(added.finding.discoveredDuring.title, 'session from-hea')
  assert.doesNotMatch(recallText(host.contexts), /session session-/)
})

test('recall marks stale findings and keeps in_progress rows unmarked', async () => {
  const root = workspace()
  const timestamp = new Date(Date.now() - 30 * 86_400_000).toISOString()
  const finding = {
    id: 'fnd_old',
    title: 'Old deferred issue',
    status: 'open',
    priority: 'P2',
    kind: 'bug',
    discoveredDuring: null,
    discovered: { workspace: root, timestamp },
    evidence: [],
    relations: [],
    provenance: { createdBy: 'model' },
    createdAt: timestamp,
    updatedAt: timestamp,
  }
  mkdirSync(path.join(root, '.dsh', 'cognitive-findings'), { recursive: true })
  writeFileSync(
    findingsFile(root),
    JSON.stringify({ schemaVersion: 2, workspace: root, findings: [finding], decisions: [] }),
    'utf8',
  )

  const host = fakeHost()
  apply(host.ctx)
  const [warmUp] = host.listeners.get('system-prompt/assemble')
  const assembly = { agent: { session: { header: { cwd: root } } } }
  await warmUp({}, assembly, async () => ({}))

  const recall = recallText(host.contexts)
  assert.match(recall, /30d old, still open/)
})

test('recall renders nothing before any workspace is known', () => {
  const host = fakeHost()
  apply(host.ctx)
  // No tool call has run, and the host exposes no agent registry here.
  assert.equal(recallText(host.contexts, { scope: 'unknown-scope' }), '')
})

test('config defaults apply, and invalid config is refused', async () => {
  const root = workspace()

  const host = fakeHost()
  apply(host.ctx, { staleAfterDays: 3 })
  await host.tools.get('finding_add').execute({ title: 'configured', kind: 'bug' }, exec(root))

  assert.throws(() => apply(fakeHost().ctx, { staleAfterDays: 'many' }), /invalid config/)
  assert.throws(() => apply(fakeHost().ctx, { recallLimit: 0 }), /invalid config/)
})
test('finding_list defaults to the backlog, and its counts describe the whole match', async () => {
  const root = workspace()
  try {
    const host = fakeHost()
    apply(host.ctx)
    const add = host.tools.get('finding_add')
    const open = await add.execute({ title: 'Still open', kind: 'bug', priority: 'P2' }, exec(root))
    const closed = await add.execute({ title: 'Already done', kind: 'bug', priority: 'P0' }, exec(root))
    await host.tools.get('finding_update').execute(
      { id: closed.finding.id, status: 'resolved', note: 'fixed it' },
      exec(root),
    )

    const listed = await host.tools.get('finding_list').execute({}, exec(root))
    // The resolved P0 must not crowd the open one out of the default view.
    assert.equal(listed.count, 1)
    assert.deepEqual(listed.findings.map((finding) => finding.id), [open.finding.id])

    // Asking for everything still works, and the counts are not the shown rows.
    const all = await host.tools.get('finding_list').execute({ status: ['open', 'resolved'], limit: 1 }, exec(root))
    assert.equal(all.count, 2)
    assert.equal(all.findings.length, 1)
    const meta = host.tools.get('finding_list').output.presentationMeta({}, all)
    assert.equal(meta.more, 1, 'more counts what the card did not show')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('a human proposal is recorded as the human\'s, not the agent\'s', async () => {
  const root = workspace()
  try {
    const host = fakeHost()
    apply(host.ctx)
    const added = await host.tools.get('finding_add').execute(
      { title: 'Add a JSONL export (user proposal)', kind: 'other', origin: 'human' },
      exec(root),
    )
    assert.equal(added.finding.provenance.createdBy, 'human')

    const warm = host.listeners.get('system-prompt/assemble')[0]
    await warm({}, { agent: { session: { header: { cwd: root } } } }, async () => 'next')
    const text = host.contexts[0].text({ agent: { session: { header: { cwd: root } } } })
    assert.match(text, /\[human\]/, 'the recall line says who proposed it')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('a session working elsewhere reads that workspace, not its original project', async () => {
  const original = workspace()
  const elsewhere = workspace()
  try {
    const host = fakeHost({ workingDirectory: { get: () => elsewhere } })
    apply(host.ctx)
    const agent = { sessionId: 'session-sub', session: { header: { cwd: original } } }
    await host.tools.get('finding_add').execute({ title: 'Found elsewhere', kind: 'bug' }, { agent })
    assert.equal(existsSync(findingsFile(elsewhere)), true, 'the finding belongs to the working directory')
    assert.equal(existsSync(findingsFile(original)), false, 'the original project is untouched')
  } finally {
    rmSync(original, { recursive: true, force: true })
    rmSync(elsewhere, { recursive: true, force: true })
  }
})
