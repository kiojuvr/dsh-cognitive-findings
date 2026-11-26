import type { AgentLike, CommandInvocation, Context } from '../cordis.js'
import type { FindingsService, SiteInfo } from './service.js'
import { headerOnly, type DirectoryResolver } from './workspace.js'
import {
  ACTIVE_STATUSES,
  PRIORITIES,
  type Decision,
  type Finding,
  type FindingView,
  type Transition,
} from './schema.js'

const LIST_LIMIT = 50
const SUBCOMMANDS = ['list', 'all', 'stale', 'show', 'resolve', 'help'] as const

const USAGE = [
  'usage:',
  '  /cognitive-findings              active findings, stale rows marked',
  '  /cognitive-findings all          every finding, including closed ones',
  '  /cognitive-findings stale [days] active findings older than the threshold',
  '  /cognitive-findings show <id>    one finding with history and decision record',
  '  /cognitive-findings resolve <id> <note>',
  '                                   close a finding and record the decision',
].join('\n')

/**
 * Human-facing `/cognitive-findings` command.
 *
 * The command plane renders the returned text directly and never sends it to
 * the model, so this is the cheap way to look at the backlog without spending
 * a turn. It reads through the same service as the tools, and resolving here
 * creates the same decision record `finding_resolve` would.
 */
export function registerFindingsCommand(
  ctx: Context,
  service: FindingsService,
  directoryOf: DirectoryResolver = headerOnly,
): void {
  // `commands` is optional, and Cordis throws on reading an undeclared
  // service property. `ctx.inject` is the only safe way to wait for it: the
  // child context may read `commands` because its own inject declares it.
  if (typeof ctx.inject !== 'function') return
  ctx.inject(['commands'], (child) => {
    if (child.commands !== undefined) registerOn(child.commands, service, directoryOf)
  })
}

function registerOn(
  commands: NonNullable<Context['commands']>,
  service: FindingsService,
  directoryOf: DirectoryResolver = headerOnly,
): void {
  commands.register({
    name: 'cognitive-findings',
    description: 'Show the workspace findings ledger, or resolve one with a decision note.',
    input: { hint: '[all | stale [days] | show <id> | resolve <id> <note>]' },
    handler: (invocation) => run(service, invocation, directoryOf),
  })
}

async function run(service: FindingsService, invocation: CommandInvocation, directoryOf: DirectoryResolver) {
  const input = invocation.rawInput.trim()
  const [verb = '', ...rest] = input === '' ? [] : input.split(/\s+/)
  const root = rootOf(service, invocation.agent, directoryOf)
  if (root === undefined) {
    return { kind: 'error' as const, text: 'no workspace is known yet; run a tool in a workspace first' }
  }
  const site = siteOf(root, invocation.agent)

  switch (verb) {
    case '':
    case 'list':
      return { kind: 'success' as const, text: await renderList(service, root, { activeOnly: true }) }
    case 'all':
      return { kind: 'success' as const, text: await renderList(service, root, { activeOnly: false }) }
    case 'stale': {
      const days = parseDays(rest[0]) ?? service.staleAfterDays
      return { kind: 'success' as const, text: await renderStale(service, root, days) }
    }
    case 'show': {
      const id = rest[0]
      if (id === undefined) return { kind: 'error' as const, text: `which finding?\n${USAGE}` }
      const found = await service.read(root, id)
      if (found === undefined) return { kind: 'error' as const, text: `no finding with id ${id}` }
      return { kind: 'success' as const, text: renderShow(found.finding, found.decisions, service) }
    }
    case 'resolve': {
      const [id, ...words] = rest
      if (id === undefined) return { kind: 'error' as const, text: `which finding?\n${USAGE}` }
      const note = words.join(' ').trim()
      if (note === '') return { kind: 'error' as const, text: `a decision note is required: /cognitive-findings resolve ${id} <note>` }
      const outcome = await service.resolve(root, id, note, [], site)
      if (outcome.kind === 'not_found') return { kind: 'error' as const, text: `no finding with id ${id}` }
      if (outcome.kind === 'rejected') return { kind: 'error' as const, text: outcome.message }
      const decision = outcome.decision
      return {
        kind: 'success' as const,
        text: `resolved [${outcome.finding.priority}] ${outcome.finding.id} ${outcome.finding.title}` +
          (decision === undefined ? '' : `\ndecision ${decision.id}: ${decision.summary}`),
      }
    }
    case 'help':
      return { kind: 'success' as const, text: USAGE }
    default: {
      const suggestion = closestSubcommand(verb)
      const hint = suggestion === undefined ? '' : ` — did you mean "${suggestion}"?`
      return { kind: 'error' as const, text: `unknown subcommand "${verb}"${hint}\n${USAGE}` }
    }
  }
}

function rootOf(
  service: FindingsService,
  agent: AgentLike | undefined,
  directoryOf: DirectoryResolver = headerOnly,
): string | undefined {
  const cwd = directoryOf(agent)
  if (typeof cwd === 'string' && cwd !== '') return service.rootFor(cwd)
  return service.currentRoot()
}

function siteOf(root: string, agent: AgentLike | undefined): SiteInfo {
  const sessionId = agent?.sessionId ?? agent?.session?.header?.id
  const cwd = agent?.session?.header?.cwd
  return {
    workspace: root,
    ...(sessionId === undefined || sessionId === '' ? {} : { sessionId }),
    ...(cwd === undefined || cwd === '' ? {} : { cwd }),
  }
}

async function renderList(
  service: FindingsService,
  root: string,
  options: { activeOnly: boolean },
): Promise<string> {
  const filter = options.activeOnly ? { status: [...ACTIVE_STATUSES] } : {}
  const [findings, total, staleTotal] = await Promise.all([
    service.list(root, { ...filter, limit: LIST_LIMIT }),
    service.count(root, filter),
    service.count(root, { ...filter, staleAfterDays: service.staleAfterDays }),
  ])
  if (total === 0) {
    return options.activeOnly ? 'no active findings' : 'the ledger is empty'
  }
  const shown = findings.length < total ? ` (showing ${findings.length})` : ''
  const noun = options.activeOnly ? 'active finding' : 'finding'
  const header =
    `${total} ${noun}${total === 1 ? '' : 's'}${staleTotal === 0 ? '' : ` · ${staleTotal} stale`}${shown}`
  const lines = findings.map(renderRow)
  // The backlog's weight: a pile in one priority and none in another is the
  // same imbalance shape the objective tree shows for the plan (D49).
  const counts = await Promise.all(
    PRIORITIES.map((priority) => service.count(root, { ...filter, priority })),
  )
  const distribution = PRIORITIES.map((priority, index) => [priority, counts[index] ?? 0] as const)
    .filter(([, count]) => count > 0)
    .map(([priority, count]) => `${priority} ${count}`)
    .join(' · ')
  if (staleTotal > 0) {
    lines.push(`stale = open/triaged for at least ${service.staleAfterDays} days; triage or close them`)
  }
  const weight = distribution === '' ? '' : [`by priority: ${distribution}`]
  return [header, ...weight, ...lines].join('\n')
}

async function renderStale(service: FindingsService, root: string, days: number): Promise<string> {
  // Filter before the limit: a stale view that looks only at the first 50 rows
  // silently hides the oldest findings, which are exactly the ones it is for.
  const filter = { status: [...ACTIVE_STATUSES], staleAfterDays: days }
  const [findings, total] = await Promise.all([
    service.list(root, { ...filter, limit: LIST_LIMIT }),
    service.count(root, filter),
  ])
  if (total === 0) return `no active finding is ${days} days old`
  const shown = findings.length < total ? ` (showing ${findings.length})` : ''
  return [
    `${total} finding${total === 1 ? '' : 's'} older than ${days} days${shown}`,
    ...findings.map((finding) => renderRow({ ...finding, stale: true })),
  ].join('\n')
}

function renderRow(finding: FindingView): string {
  const stale = finding.stale ? `, ${finding.ageDays}d stale` : `, ${finding.ageDays}d`
  return `- [${finding.priority}] ${finding.id} ${finding.title} (${finding.kind}, ${finding.status}${stale})`
}

function renderShow(finding: Finding, decisions: Decision[], service: FindingsService): string {
  const view = service.view(finding)
  const lines = [
    `[${finding.priority}] ${finding.id} ${finding.title}`,
    `status ${finding.status} · ${finding.kind} · ${view.ageDays}d old${view.stale ? ' · stale' : ''}`,
    `discovered ${finding.discovered.timestamp} in ${finding.discovered.workspace}`,
  ]
  if (finding.discoveredDuring !== null) {
    lines.push(`during "${finding.discoveredDuring.title}"`)
  }
  if (finding.evidence.length > 0) {
    lines.push('evidence:')
    for (const item of finding.evidence) {
      lines.push(`  - ${item.kind} ${item.ref}${item.excerpt === undefined ? '' : `: ${item.excerpt}`}`)
    }
  }
  lines.push(...renderHistory(finding.transitions ?? []))
  if (decisions.length === 0) {
    if (finding.status === 'resolved' || finding.status === 'wontfix' || finding.status === 'duplicate') {
      lines.push('decision: (none recorded — this finding was closed before v0.2)')
    }
  } else {
    for (const decision of decisions) {
      lines.push(`decision ${decision.id} · ${decision.action} · ${decision.at}`)
      lines.push(`  ${decision.summary}`)
      for (const item of decision.evidence) {
        lines.push(`  evidence: ${item.kind} ${item.ref}`)
      }
    }
  }
  return lines.join('\n')
}

function renderHistory(transitions: Transition[]): string[] {
  if (transitions.length === 0) return []
  const lines = ['history:']
  for (const transition of transitions) {
    const from = transition.from === null ? 'created' : transition.from
    const note = transition.note === undefined ? '' : ` — ${transition.note}`
    lines.push(`  - ${from} → ${transition.to} (${transition.at})${note}`)
  }
  return lines
}

function parseDays(value: string | undefined): number | undefined {
  if (value === undefined) return undefined
  const days = Number(value)
  if (!Number.isFinite(days) || days < 1) return undefined
  return Math.trunc(days)
}

/** Suggest a subcommand for a typo such as `state` for `stale`. */
function closestSubcommand(input: string): string | undefined {
  let best: string | undefined
  let bestDistance = Number.POSITIVE_INFINITY
  for (const candidate of SUBCOMMANDS) {
    const distance = editDistance(input.toLowerCase(), candidate)
    if (distance < bestDistance) {
      best = candidate
      bestDistance = distance
    }
  }
  return bestDistance <= 2 ? best : undefined
}

function editDistance(a: string, b: string): number {
  const previous: number[] = Array.from({ length: b.length + 1 }, (_, index) => index)
  for (let i = 1; i <= a.length; i++) {
    const current: number[] = [i]
    for (let j = 1; j <= b.length; j++) {
      const substitution = (previous[j - 1] ?? 0) + (a[i - 1] === b[j - 1] ? 0 : 1)
      current[j] = Math.min((previous[j] ?? 0) + 1, (current[j - 1] ?? 0) + 1, substitution)
    }
    previous.splice(0, previous.length, ...current)
  }
  return previous[b.length] ?? 0
}
