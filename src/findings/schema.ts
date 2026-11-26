import type { Evidence } from 'dsh-cognitive-core'

/**
 * Finding domain model.
 *
 * A finding records something noticed while working on something else. It is a
 * deferral, not knowledge: recording it says "not now", and the fact that it was
 * recorded while doing task X is what makes it out of scope. The agent is never
 * asked to judge whether it is drifting — see D20 in the design record.
 */

export type FindingStatus = 'open' | 'triaged' | 'in_progress' | 'resolved' | 'wontfix' | 'duplicate'

export const FINDING_STATUSES = ['open', 'triaged', 'in_progress', 'resolved', 'wontfix', 'duplicate'] as const

export type Priority = 'P0' | 'P1' | 'P2' | 'P3'

export const PRIORITIES = ['P0', 'P1', 'P2', 'P3'] as const

export type FindingKind =
  | 'bug'
  | 'risk'
  | 'tech-debt'
  | 'design-question'
  | 'doc-gap'
  | 'dependency'
  | 'security'
  | 'other'

export const FINDING_KINDS = [
  'bug',
  'risk',
  'tech-debt',
  'design-question',
  'doc-gap',
  'dependency',
  'security',
  'other',
] as const

/** The task that was in progress when the finding was recorded. A record, not a judgement. */
export interface TaskRef {
  kind: 'goal' | 'plan' | 'user-request' | 'session'
  id?: string
  title: string
}

export interface DiscoverySite {
  sessionId?: string
  workspace: string
  cwd?: string
  timestamp: string
}

export type { Evidence } from 'dsh-cognitive-core'
export { parseEvidence } from 'dsh-cognitive-core'

export interface FindingRelation {
  type: 'duplicate_of' | 'blocks' | 'blocked_by' | 'related'
  targetId: string
}

export interface Resolution {
  note: string
  sessionId?: string
  at: string
}

/** One recorded status change. The ledger is append-only; entries are never rewritten. */
export interface Transition {
  /** `null` for the creation transition into `open`. */
  from: FindingStatus | null
  to: FindingStatus
  at: string
  note?: string
  sessionId?: string
}

/** Statuses that close a finding. Reaching one of them records a decision. */
export const CLOSING_STATUSES: readonly FindingStatus[] = ['resolved', 'wontfix', 'duplicate']

/**
 * Why a finding was closed, recorded once and kept after the finding reopens.
 *
 * This is the durable half of resolution: `resolution` stays for v0.1 readers,
 * while the decision record carries the action and the evidence that justified
 * it. Decisions are immutable; a second closure appends a second decision.
 */
export interface Decision {
  id: string
  findingId: string
  action: 'resolved' | 'wontfix' | 'duplicate'
  summary: string
  evidence: Evidence[]
  at: string
  sessionId?: string
}

export interface Provenance {
  createdBy: 'model' | 'human'
  confidence?: number
}

export interface Finding {
  id: string
  title: string
  status: FindingStatus
  priority: Priority
  kind: FindingKind
  discoveredDuring: TaskRef | null
  /**
   * The objective node this finding belongs to, when known (D84).
   * A string reference (`objective/dashboard`), not a relation entity: the
   * findings plugin does not read the memory ledger, so this is recorded by
   * the caller and counted by the dashboard.
   */
  node?: string
  discovered: DiscoverySite
  evidence: Evidence[]
  relations: FindingRelation[]
  /** Set whenever the finding was last closed; kept when it reopens. */
  decisionId?: string
  /** Append-only status history. Absent on documents written before v0.2. */
  transitions?: Transition[]
  resolution?: Resolution
  provenance: Provenance
  createdAt: string
  updatedAt: string
}

/** A finding plus the age facts a reader needs to judge staleness. */
export interface FindingView extends Finding {
  /** Whole days since `createdAt`. */
  ageDays: number
  /** Active long enough that it should be triaged or closed. */
  stale: boolean
}

export const DAY_MS = 86_400_000

/** Whole days since the finding was recorded, floored at 0. */
export function ageDays(finding: Finding, now: Date): number {
  const created = Date.parse(finding.createdAt)
  if (!Number.isFinite(created)) return 0
  return Math.max(0, Math.floor((now.getTime() - created) / DAY_MS))
}

/**
 * Staleness means "open or triaged for too long". `in_progress` is excluded:
 * someone is working on it, which is exactly what staleness is asking for.
 */
export function isStale(finding: Finding, now: Date, staleAfterDays: number): boolean {
  return (finding.status === 'open' || finding.status === 'triaged') && ageDays(finding, now) >= staleAfterDays
}

export function viewOf(finding: Finding, now: Date, staleAfterDays: number): FindingView {
  return { ...finding, ageDays: ageDays(finding, now), stale: isStale(finding, now, staleAfterDays) }
}

/** Statuses that still need attention. Everything else is closed. */
export const ACTIVE_STATUSES: readonly FindingStatus[] = ['open', 'triaged', 'in_progress']

export const PRIORITY_RANK: Record<Priority, number> = { P0: 0, P1: 1, P2: 2, P3: 3 }

const ALLOWED_TRANSITIONS: Record<FindingStatus, readonly FindingStatus[]> = {
  // Resolving straight from `open` is allowed on purpose: requiring an
  // intermediate `in_progress` would add a step whose only effect is friction,
  // and friction at the moment of action is what turns a deferral into a detour.
  open: ['triaged', 'in_progress', 'resolved', 'wontfix', 'duplicate'],
  triaged: ['open', 'in_progress', 'resolved', 'wontfix', 'duplicate'],
  in_progress: ['open', 'resolved', 'wontfix', 'duplicate'],
  resolved: ['open'],
  wontfix: ['open'],
  duplicate: ['open'],
}

export function isActive(finding: Finding): boolean {
  return ACTIVE_STATUSES.includes(finding.status)
}

export function canTransition(from: FindingStatus, to: FindingStatus): boolean {
  return from === to || ALLOWED_TRANSITIONS[from].includes(to)
}

export function allowedTransitions(from: FindingStatus): readonly FindingStatus[] {
  return ALLOWED_TRANSITIONS[from]
}

export function isStatus(value: unknown): value is FindingStatus {
  return typeof value === 'string' && (FINDING_STATUSES as readonly string[]).includes(value)
}

export function isPriority(value: unknown): value is Priority {
  return typeof value === 'string' && (PRIORITIES as readonly string[]).includes(value)
}

export function isKind(value: unknown): value is FindingKind {
  return typeof value === 'string' && (FINDING_KINDS as readonly string[]).includes(value)
}

const RELATION_TYPES = ['duplicate_of', 'blocks', 'blocked_by', 'related'] as const

/** Returns the parsed list, or a message describing the first invalid entry. */
export function parseRelations(
  value: unknown,
): { ok: true; relations: FindingRelation[] } | { ok: false; message: string } {
  if (value === undefined || value === null) return { ok: true, relations: [] }
  if (!Array.isArray(value)) return { ok: false, message: 'relations must be an array' }
  const relations: FindingRelation[] = []
  for (const [index, raw] of value.entries()) {
    if (typeof raw !== 'object' || raw === null) {
      return { ok: false, message: `relations[${index}] must be an object` }
    }
    const entry = raw as { type?: unknown; targetId?: unknown }
    if (typeof entry.type !== 'string' || !(RELATION_TYPES as readonly string[]).includes(entry.type)) {
      return { ok: false, message: `relations[${index}].type must be one of ${RELATION_TYPES.join(', ')}` }
    }
    if (typeof entry.targetId !== 'string' || entry.targetId.trim() === '') {
      return { ok: false, message: `relations[${index}].targetId must be a non-empty string` }
    }
    relations.push({ type: entry.type as FindingRelation['type'], targetId: entry.targetId })
  }
  return { ok: true, relations }
}

/** Sort key: highest priority first, then oldest first. */
export function compareFindings(a: Finding, b: Finding): number {
  const byPriority = PRIORITY_RANK[a.priority] - PRIORITY_RANK[b.priority]
  if (byPriority !== 0) return byPriority
  return a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : 0
}
