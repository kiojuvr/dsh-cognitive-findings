import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import vm from 'node:vm'

/**
 * Smoke test for the browser half. It evaluates `client.js` with a stand-in
 * module loader and React, then renders the registered cards as plain element
 * trees. This catches wiring and data-shape mistakes without a browser.
 */
function loadClient() {
  const source = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
  let entry
  const window = {
    __ModuleLoader__: {
      load(candidate) {
        entry = candidate
      },
    },
  }
  vm.runInNewContext(source, { window })

  assert.ok(entry, 'client.js registers a module entry')
  // The client module graph keys each row by the package name, so the bundle
  // must register under exactly that name: a stale id leaves the row without a
  // factory and its UI never appears.
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
  assert.equal(entry.id, pkg.name, 'the bundle registers under the package name')

  const React = {
    createElement(type, props, ...children) {
      return { type, props: props ?? {}, children: children.flat(Infinity).filter((child) => child !== undefined) }
    },
  }
  const plugin = entry.factory((id) => {
    if (id === 'react') return React
    throw new Error(`unexpected require: ${id}`)
  })
  return plugin
}

function fakeClientContext() {
  const slots = new Map()
  const dictionaries = new Map()
  const ctx = {
    effect(run) {
      return run()
    },
    locale: {
      register(ns, dicts) {
        dictionaries.set(ns, dicts)
        return () => {}
      },
    },
    slots: {
      inject(key, callback) {
        assert.equal(key, 'tool.call.toolview')
        callback()
      },
      register(options, component) {
        slots.set(options.key, component)
        return () => {}
      },
    },
  }
  return { ctx, slots, dictionaries }
}

function textOf(node) {
  if (node === null || node === undefined || typeof node === 'boolean') return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  return (node.children ?? []).map(textOf).join(' ')
}

function t(key) {
  return key
}

/** The real English dictionary, so assertions read like the rendered card. */
function english(dictionaries) {
  const dict = dictionaries.get('cognitive-findings').en
  return (key) => dict[key] ?? key
}

test('the client half registers four tool views and three dictionaries', () => {
  const plugin = loadClient()
  const { ctx, slots, dictionaries } = fakeClientContext()
  plugin.apply(ctx)

  assert.deepEqual([...slots.keys()].sort(), [
    'finding_add',
    'finding_list',
    'finding_resolve',
    'finding_update',
  ])
  const dicts = dictionaries.get('cognitive-findings')
  assert.ok(dicts.zh, 'zh baseline dictionary is required')
  assert.ok(dicts.en, 'en baseline dictionary is required')
  assert.ok(dicts.ja)
  assert.equal(dicts.en['title.add'], 'Finding recorded')
})

test('the list card renders rows, staleness, and the more line', () => {
  const plugin = loadClient()
  const { ctx, slots, dictionaries } = fakeClientContext()
  plugin.apply(ctx)

  const block = {
    kind: 'tool-result',
    meta: {
      v: 1,
      action: 'list',
      ok: true,
      count: 12,
      staleCount: 1,
      more: 4,
      findings: [
        { id: 'fnd_a', title: 'Old deferred issue', priority: 'P1', kind: 'bug', status: 'open', ageDays: 30, stale: true },
        { id: 'fnd_b', title: 'Fresh issue', priority: 'P3', kind: 'other', status: 'triaged', ageDays: 1, stale: false },
      ],
    },
  }
  const text = textOf(slots.get('finding_list')({ phase: 'result', block, t: english(dictionaries) }))

  assert.match(text, /Old deferred issue/)
  assert.match(text, /30d/)
  assert.match(text, /1 stale/)
  assert.match(text, /\+4 more/)
  assert.match(text, /Findings/)
})

test('a resolve card shows the decision, and an error card shows the refusal', () => {
  const plugin = loadClient()
  const { ctx, slots, dictionaries } = fakeClientContext()
  plugin.apply(ctx)
  const t = english(dictionaries)

  const resolved = textOf(slots.get('finding_resolve')({
    phase: 'result',
    block: {
      kind: 'tool-result',
      meta: {
        v: 1,
        action: 'resolve',
        ok: true,
        finding: { id: 'fnd_a', title: 'Fixed it', priority: 'P2', kind: 'bug', status: 'resolved', ageDays: 2, stale: false },
        decision: { id: 'dec_1', action: 'resolved', summary: 'installed rustup' },
      },
    },
    t,
  }))
  assert.match(resolved, /Finding resolved/)
  assert.match(resolved, /Fixed it/)
  assert.match(resolved, /dec_1/)
  assert.match(resolved, /installed rustup/)

  const refused = textOf(slots.get('finding_update')({
    phase: 'result',
    block: { kind: 'tool-result', meta: { v: 1, action: 'update', ok: false, error: 'no finding with id fnd_x' } },
    t,
  }))
  assert.match(refused, /The finding tool failed/)
  assert.match(refused, /no finding with id fnd_x/)
})

test('without presentation metadata the card falls back to result text', () => {
  const plugin = loadClient()
  const { ctx, slots } = fakeClientContext()
  plugin.apply(ctx)

  const text = textOf(slots.get('finding_list')({
    phase: 'result',
    block: { kind: 'tool-result', meta: undefined, content: [{ type: 'text', text: 'no findings match' }] },
    t,
  }))
  assert.match(text, /no findings match/)
})

test('a running call renders the working state', () => {
  const plugin = loadClient()
  const { ctx, slots } = fakeClientContext()
  plugin.apply(ctx)

  const text = textOf(slots.get('finding_add')({ phase: 'start', block: { argsRaw: '{"title":"x"}' }, t }))
  assert.match(text, /state\.running/)
})

test('the Japanese dictionary localizes finding statuses', () => {
  const plugin = loadClient()
  const { ctx, slots, dictionaries } = fakeClientContext()
  plugin.apply(ctx)
  const dict = dictionaries.get('cognitive-findings').ja
  const t = (key) => dict[key] ?? key

  const text = textOf(slots.get('finding_list')({
    phase: 'result',
    block: {
      kind: 'tool-result',
      meta: {
        v: 1,
        action: 'list',
        ok: true,
        count: 1,
        staleCount: 0,
        findings: [
          { id: 'fnd_a', title: 'Old issue', priority: 'P2', kind: 'bug', status: 'resolved', ageDays: 0, stale: false },
        ],
      },
    },
    t,
  }))
  assert.match(text, /解決済み · 0日/)
})
