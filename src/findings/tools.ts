import type { ContentBlock, Context, ToolDefinition, ToolRunContext } from '../cordis.js'
import type { SiteInfo } from './service.js'
import { FindingsService } from './service.js'
import { headerOnly, type DirectoryResolver } from './workspace.js'
import {
  ACTIVE_STATUSES,
  FINDING_KINDS,
  FINDING_STATUSES,
  PRIORITIES,
  isKind,
  isPriority,
  isStatus,
  parseEvidence,
  parseRelations,
  type Decision,
  type Finding,
  type FindingKind,
  type FindingStatus,
  type FindingView,
  type Priority,
  type TaskRef,
} from './schema.js'

const DEFAULT_LIST_LIMIT = 20
const MAX_LIST_LIMIT = 100
/** presentationMeta is persisted on the tool result; keep it bounded. */
const MAX_META_FINDINGS = 20

const EVIDENCE_SCHEMA = {
  type: 'array',
  description: 'Where the finding was observed: files, commands, urls, or a short note.',
  items: {
    type: 'object',
    properties: {
      kind: { type: 'string', enum: ['file', 'command', 'url', 'note'] },
      ref: { type: 'string', description: 'Path, command, url, or free text.' },
      excerpt: { type: 'string', description: 'Short quoted excerpt. Keep it brief.' },
    },
    required: ['kind', 'ref'],
  },
} as const

const RELATIONS_SCHEMA = {
  type: 'array',
  description: 'Links to other findings.',
  items: {
    type: 'object',
    properties: {
      type: { type: 'string', enum: ['duplicate_of', 'blocks', 'blocked_by', 'related'] },
      targetId: { type: 'string' },
    },
    required: ['type', 'targetId'],
  },
} as const

const FINDING_OBJECT_SCHEMA = {
  type: 'object',
  description: 'The stored finding record.',
} as const

const DECISION_OBJECT_SCHEMA = {
  type: 'object',
  description: 'The decision record created by closing the finding.',
} as const

/** A uniform envelope so both success and domain-level refusal fit one schema. */
const MUTATION_OUTPUT = {
  type: 'object',
  properties: {
    ok: { type: 'boolean' },
    finding: FINDING_OBJECT_SCHEMA,
    decision: DECISION_OBJECT_SCHEMA,
    duplicate: { type: 'boolean' },
    error: { type: 'string' },
  },
  required: ['ok'],
} as const

/** The compact shape the UI card renders; every field is derived from the result. */
interface FindingSummary {
  id: string
  title: string
  priority: Priority
  kind: FindingKind
  status: FindingStatus
  ageDays: number
  stale: boolean
  decisionId?: string
}

function text(value: string): ContentBlock[] {
  return [{ type: 'text', text: value }]
}

function summarize(finding: Finding): string {
  const node = finding.node === undefined ? '' : ` — node: ${finding.node}`
  return `[${finding.priority}] ${finding.id} ${finding.title} (${finding.kind}, ${finding.status})${node}`
}

function summaryOf(finding: Finding | FindingView): FindingSummary {
  // `presentationMeta` must be a pure function of the canonical value; older
  // replay data may lack the v0.2 age fields, so default them here.
  const view = finding as Partial<FindingView>
  return {
    id: finding.id,
    title: finding.title,
    priority: finding.priority,
    kind: finding.kind,
    status: finding.status,
    ageDays: typeof view.ageDays === 'number' ? view.ageDays : 0,
    stale: view.stale === true,
    ...(finding.decisionId === undefined ? {} : { decisionId: finding.decisionId }),
  }
}

function metaOf(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : undefined
}

function asRecord(args: unknown): Record<string, unknown> {
  if (typeof args !== 'object' || args === null) throw new Error('arguments must be an object')
  return args as Record<string, unknown>
}

function requireString(args: Record<string, unknown>, key: string): string {
  const value = args[key]
  if (typeof value !== 'string' || value.trim() === '') throw new Error(`${key} must be a non-empty string`)
  return value
}

function optionalString(args: Record<string, unknown>, key: string): string | undefined {
  const value = args[key]
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'string') throw new Error(`${key} must be a string`)
  return value
}

function sessionIdOf(exec: ToolRunContext): string | undefined {
  const agent = exec.agent
  // `AgentHandle` carries `sessionId`; the tool context normally receives the
  // `Agent`, whose Session header mirrors the same id.
  const direct = agent?.sessionId
  if (typeof direct === 'string' && direct !== '') return direct
  const mirrored = agent?.session?.header?.id
  return typeof mirrored === 'string' && mirrored !== '' ? mirrored : undefined
}

function cwdOf(exec: ToolRunContext, directoryOf: DirectoryResolver): string | undefined {
  const cwd = directoryOf(exec.agent)
  return typeof cwd === 'string' && cwd !== '' ? cwd : undefined
}

function resolveSite(
  service: FindingsService,
  exec: ToolRunContext,
  directoryOf: DirectoryResolver = headerOnly,
): { root: string; site: SiteInfo } {
  const cwd = cwdOf(exec, directoryOf)
  const root = service.rootFor(cwd)
  return {
    root,
    site: {
      workspace: root,
      ...(sessionIdOf(exec) === undefined ? {} : { sessionId: sessionIdOf(exec) }),
      ...(cwd === undefined ? {} : { cwd }),
    },
  }
}

/**
 * The session is the only task reference this plugin can resolve today.
 *
 * DSH session ids start with `session-`, so slicing the raw id produced
 * `session session-…` in recall. Strip the prefix before shortening.
 */
function discoveredDuringOf(exec: ToolRunContext): TaskRef | null {
  const sessionId = sessionIdOf(exec)
  if (sessionId === undefined) return null
  return { kind: 'session', id: sessionId, title: sessionLabel(sessionId) }
}

export function sessionLabel(sessionId: string): string {
  const short = sessionId.replace(/^session-/, '').slice(0, 8)
  return short === '' ? sessionId : `session ${short}`
}

export function registerFindingTools(
  ctx: Context,
  service: FindingsService,
  directoryOf: DirectoryResolver = headerOnly,
): () => void {
  const disposers: Array<() => void> = []

  disposers.push(
    ctx.tools.register({
      name: 'finding_add',
      description:
        'Record a problem you noticed while working on something else, then keep working. ' +
        'Use this instead of detouring: one call captures it durably, with priority, so it can be ' +
        'picked up later. Do not use it for work that belongs to the current task — just do that.',
      parameters: {
        type: 'object',
        properties: {
          title: {
            type: 'string',
            description: 'Short imperative line naming the problem, e.g. "Rust toolchain is missing from PATH".',
          },
          kind: { type: 'string', enum: [...FINDING_KINDS] },
          priority: {
            type: 'string',
            enum: [...PRIORITIES],
            description: 'P0 stop everything, P1 next, P2 planned (default), P3 someday.',
          },
          evidence: EVIDENCE_SCHEMA,
          relations: RELATIONS_SCHEMA,
          node: {
            type: 'string',
            description:
              'Optional. The objective node this finding belongs to, e.g. objective/dashboard. ' +
              'Used by the dashboard to count open findings per branch; the finding stays deferred either way.',
          },
          origin: {
            type: 'string',
            enum: ['model', 'human'],
            description:
              'Who proposed it. Use "human" when the human asked for it, so a later session does not ' +
              'read it as your own discovery. Defaults to "model".',
          },
        },
        required: ['title', 'kind'],
      },
      output: {
        schema: MUTATION_OUTPUT,
        render: (_args, value) => {
          const result = value as { ok?: boolean; finding?: Finding; duplicate?: boolean; error?: string }
          if (result.ok === false) return text(`not recorded: ${result.error ?? 'unknown reason'}`)
          const finding = result.finding
          if (finding === undefined) return text('recorded')
          return text(
            result.duplicate === true
              ? `already recorded as ${summarize(finding)} — keep working`
              : `recorded ${summarize(finding)} — keep working on the current task`,
          )
        },
        presentationMeta: (_args, value) => {
          const result = metaOf(value) ?? {}
          const finding = result.finding as Finding | undefined
          if (result.ok === false) return { v: 1, action: 'add', ok: false, error: result.error ?? 'unknown reason' }
          if (finding === undefined) return { v: 1, action: 'add', ok: true }
          return {
            v: 1,
            action: 'add',
            ok: true,
            duplicate: result.duplicate === true,
            finding: summaryOf(finding),
          }
        },
      },
      async execute(rawArgs, exec): Promise<unknown> {
        const args = asRecord(rawArgs)
        const title = requireString(args, 'title')
        const kind = args.kind
        if (!isKind(kind)) throw new Error(`kind must be one of ${FINDING_KINDS.join(', ')}`)
        const priority = args.priority
        if (priority !== undefined && !isPriority(priority)) {
          throw new Error(`priority must be one of ${PRIORITIES.join(', ')}`)
        }
        const evidence = parseEvidence(args.evidence)
        if (!evidence.ok) throw new Error(evidence.message)
        const relations = parseRelations(args.relations)
        if (!relations.ok) throw new Error(relations.message)
        const node = optionalString(args, 'node')
        const origin = args.origin
        if (origin !== undefined && origin !== 'model' && origin !== 'human') {
          throw new Error('origin must be "model" or "human"')
        }

        const { root, site } = resolveSite(service, exec, directoryOf)
        const outcome = await service.add(
          root,
          {
            title,
            kind: kind as FindingKind,
            ...(priority === undefined ? {} : { priority: priority as Priority }),
            evidence: evidence.evidence,
            relations: relations.relations,
            discoveredDuring: discoveredDuringOf(exec),
            ...(node === undefined ? {} : { node }),
            ...(origin === undefined ? {} : { origin }),
          },
          site,
        )

        if (outcome.kind === 'rejected') return { ok: false, error: outcome.message }
        const view = service.view(outcome.finding)
        if (outcome.kind === 'duplicate') return { ok: true, duplicate: true, finding: view }
        return { ok: true, finding: view }
      },
    }),
  )

  disposers.push(
    ctx.tools.register({
      name: 'finding_list',
      description:
        'List recorded findings for this workspace, highest priority first. ' +
        'Defaults to open/triaged/in_progress. Each row reports ageDays and whether it is stale, so a backlog can be triaged instead of re-discovered.',
      parameters: {
        type: 'object',
        properties: {
          status: {
            type: 'array',
            description: 'Restrict to these statuses.',
            items: { type: 'string', enum: [...FINDING_STATUSES] },
          },
          priority: { type: 'string', enum: [...PRIORITIES] },
          kind: { type: 'string', enum: [...FINDING_KINDS] },
          limit: { type: 'number', description: `Max rows (default ${DEFAULT_LIST_LIMIT}, max ${MAX_LIST_LIMIT}).` },
        },
      },
      output: {
        schema: {
          type: 'object',
          properties: {
            count: { type: 'number' },
            staleCount: { type: 'number' },
            findings: { type: 'array', items: FINDING_OBJECT_SCHEMA },
          },
          required: ['count', 'findings'],
        },
        render: (_args, value) => {
          const result = value as { findings?: FindingView[]; count?: number }
          const findings = result.findings ?? []
          if (findings.length === 0) return text('no findings match')
          return text(
            findings
              .map((finding) => {
                const age = typeof finding.ageDays === 'number' ? `, ${finding.ageDays}d` : ''
                const stale = finding.stale === true ? ', stale' : ''
                return `[${finding.priority}] ${finding.id} ${finding.title} (${finding.kind}, ${finding.status}${age}${stale})`
              })
              .join('\n'),
          )
        },
        presentationMeta: (_args, value) => {
          const result = metaOf(value) ?? {}
          const findings = (result.findings as FindingView[] | undefined) ?? []
          const count = typeof result.count === 'number' ? result.count : findings.length
          const staleCount =
            typeof result.staleCount === 'number'
              ? result.staleCount
              : findings.filter((finding) => finding.stale).length
          return {
            v: 1,
            action: 'list',
            ok: true,
            count,
            staleCount,
            findings: findings.slice(0, MAX_META_FINDINGS).map(summaryOf),
            more: Math.max(0, count - Math.min(findings.length, MAX_META_FINDINGS)),
          }
        },
      },
      async execute(rawArgs, exec): Promise<unknown> {
        const args = asRecord(rawArgs)
        const statuses = parseStatusFilter(args.status)
        const priority = args.priority
        if (priority !== undefined && !isPriority(priority)) {
          throw new Error(`priority must be one of ${PRIORITIES.join(', ')}`)
        }
        const kind = args.kind
        if (kind !== undefined && !isKind(kind)) {
          throw new Error(`kind must be one of ${FINDING_KINDS.join(', ')}`)
        }
        const limit = clampLimit(args.limit)
        const { root } = resolveSite(service, exec, directoryOf)
        // Default to the backlog, not the archive: resolved findings must not
        // push open ones out of the list (D51).
        const filter = {
          status: statuses ?? [...ACTIVE_STATUSES],
          ...(priority === undefined ? {} : { priority: priority as Priority }),
          ...(kind === undefined ? {} : { kind: kind as FindingKind }),
        }
        const [findings, count, staleCount] = await Promise.all([
          service.list(root, { ...filter, limit }),
          service.count(root, filter),
          service.count(root, { ...filter, staleAfterDays: service.staleAfterDays }),
        ])
        // count and staleCount describe the whole match, not the shown rows.
        return { count, staleCount, findings }
      },
    }),
  )

  disposers.push(
    ctx.tools.register({
      name: 'finding_update',
      description:
        'Change a finding\'s status or priority. Statuses: open, triaged, in_progress, resolved, wontfix, duplicate. ' +
        'Closing a finding (resolved, wontfix, duplicate) requires a note, and records it as an immutable decision ' +
        'record: the note is the reason the finding was closed, so a close without one is refused. ' +
        'This is bookkeeping, not a gate — it never blocks other work.',
      parameters: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          status: { type: 'string', enum: [...FINDING_STATUSES] },
          priority: { type: 'string', enum: [...PRIORITIES] },
          note: { type: 'string', description: 'Why this change was made. A closing status records it as the decision summary.' },
        },
        required: ['id'],
      },
      output: {
        schema: MUTATION_OUTPUT,
        render: (_args, value) => {
          const result = value as { ok?: boolean; finding?: Finding; decision?: Decision; error?: string }
          if (result.ok === false) return text(`not updated: ${result.error ?? 'unknown reason'}`)
          if (result.finding === undefined) return text('updated')
          const decision = result.decision === undefined ? '' : ` — decision ${result.decision.id}`
          return text(`updated ${summarize(result.finding)}${decision}`)
        },
        presentationMeta: (_args, value) => {
          const result = metaOf(value) ?? {}
          if (result.ok === false) return { v: 1, action: 'update', ok: false, error: result.error ?? 'unknown reason' }
          const finding = result.finding as Finding | undefined
          if (finding === undefined) return { v: 1, action: 'update', ok: true }
          const decision = result.decision as Decision | undefined
          return {
            v: 1,
            action: 'update',
            ok: true,
            finding: summaryOf(finding),
            ...(decision === undefined ? {} : { decision: { id: decision.id, action: decision.action, summary: decision.summary } }),
          }
        },
      },
      async execute(rawArgs, exec): Promise<unknown> {
        const args = asRecord(rawArgs)
        const id = requireString(args, 'id')
        const status = args.status
        if (status !== undefined && !isStatus(status)) {
          throw new Error(`status must be one of ${FINDING_STATUSES.join(', ')}`)
        }
        const priority = args.priority
        if (priority !== undefined && !isPriority(priority)) {
          throw new Error(`priority must be one of ${PRIORITIES.join(', ')}`)
        }
        if (status === undefined && priority === undefined) {
          throw new Error('provide status or priority')
        }
        const note = optionalString(args, 'note')
        const { root, site } = resolveSite(service, exec, directoryOf)
        const outcome = await service.update(
          root,
          id,
          {
            ...(status === undefined ? {} : { status: status as FindingStatus }),
            ...(priority === undefined ? {} : { priority: priority as Priority }),
            ...(note === undefined ? {} : { note }),
          },
          site,
        )
        if (outcome.kind === 'not_found') return { ok: false, error: `no finding with id ${id}` }
        if (outcome.kind === 'rejected') return { ok: false, error: outcome.message }
        return {
          ok: true,
          finding: service.view(outcome.finding),
          ...(outcome.decision === undefined ? {} : { decision: outcome.decision }),
        }
      },
    }),
  )

  disposers.push(
    ctx.tools.register({
      name: 'finding_resolve',
      description:
        'Mark a finding resolved with a short note saying how. The note becomes an immutable decision record ' +
        'linked to the finding. Use it when you actually fix the problem.',
      parameters: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          note: { type: 'string', description: 'How it was resolved.' },
          evidence: EVIDENCE_SCHEMA,
        },
        required: ['id', 'note'],
      },
      output: {
        schema: MUTATION_OUTPUT,
        render: (_args, value) => {
          const result = value as { ok?: boolean; finding?: Finding; decision?: Decision; error?: string }
          if (result.ok === false) return text(`not resolved: ${result.error ?? 'unknown reason'}`)
          const finding = result.finding
          if (finding === undefined) return text('resolved')
          const decision = result.decision === undefined ? '' : ` — decision ${result.decision.id}`
          return text(`resolved ${summarize(finding)}${decision}`)
        },
        presentationMeta: (_args, value) => {
          const result = metaOf(value) ?? {}
          if (result.ok === false) return { v: 1, action: 'resolve', ok: false, error: result.error ?? 'unknown reason' }
          const finding = result.finding as Finding | undefined
          if (finding === undefined) return { v: 1, action: 'resolve', ok: true }
          const decision = result.decision as Decision | undefined
          return {
            v: 1,
            action: 'resolve',
            ok: true,
            finding: summaryOf(finding),
            ...(decision === undefined ? {} : { decision: { id: decision.id, action: decision.action, summary: decision.summary } }),
          }
        },
      },
      async execute(rawArgs, exec): Promise<unknown> {
        const args = asRecord(rawArgs)
        const id = requireString(args, 'id')
        const note = requireString(args, 'note')
        const evidence = parseEvidence(args.evidence)
        if (!evidence.ok) throw new Error(evidence.message)
        const { root, site } = resolveSite(service, exec, directoryOf)
        const outcome = await service.resolve(root, id, note, evidence.evidence, site)
        if (outcome.kind === 'not_found') return { ok: false, error: `no finding with id ${id}` }
        if (outcome.kind === 'rejected') return { ok: false, error: outcome.message }
        return { ok: true, finding: service.view(outcome.finding), decision: outcome.decision }
      },
    }),
  )

  return () => {
    for (const dispose of disposers.reverse()) dispose()
  }
}

function parseStatusFilter(value: unknown): FindingStatus[] | undefined {
  if (value === undefined || value === null) return undefined
  const raw = Array.isArray(value) ? value : [value]
  const statuses: FindingStatus[] = []
  for (const entry of raw) {
    if (!isStatus(entry)) throw new Error(`status must be one of ${FINDING_STATUSES.join(', ')}`)
    statuses.push(entry)
  }
  return statuses.length === 0 ? undefined : statuses
}

function clampLimit(value: unknown): number {
  if (value === undefined || value === null) return DEFAULT_LIST_LIMIT
  if (typeof value !== 'number' || !Number.isFinite(value)) throw new Error('limit must be a number')
  const limit = Math.trunc(value)
  if (limit < 1) return 1
  return Math.min(limit, MAX_LIST_LIMIT)
}
