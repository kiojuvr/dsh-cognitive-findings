import { JsonStore, findProjectRoot, newId, workspaceFile } from '@kioju/dsh-cognitive-core'
import type { Evidence, StoreDocument } from '@kioju/dsh-cognitive-core'
import {
  ACTIVE_STATUSES,
  CLOSING_STATUSES,
  PRIORITY_RANK,
  ageDays,
  canTransition,
  compareFindings,
  isActive,
  isKind,
  isPriority,
  isStale,
  isStatus,
  parseEvidence,
  parseRelations,
  viewOf,
  type Decision,
  type Finding,
  type FindingKind,
  type FindingRelation,
  type FindingStatus,
  type FindingView,
  type Priority,
  type TaskRef,
} from './schema.js'

const SCHEMA_VERSION = 2
/** Refuse to grow the active set without bound; the ledger is not an archive. */
const MAX_ACTIVE = 500
const MAX_TITLE = 200
const MAX_NODE = 200
const DEFAULT_STALE_AFTER_DAYS = 14
const DEFAULT_RECALL_LIMIT = 10

export interface ServiceOptions {
  now?: () => Date
  /** Active findings at least this old are stale. */
  staleAfterDays?: number
  /** How many active findings the passive recall prompt shows. */
  recallLimit?: number
}

export interface SiteInfo {
  sessionId?: string
  cwd?: string
  workspace: string
}

export interface AddInput {
  title: string
  kind: FindingKind
  priority?: Priority
  evidence?: Evidence[]
  relations?: FindingRelation[]
  discoveredDuring?: TaskRef | null
  /** The objective node this finding belongs to, e.g. `objective/dashboard` (D84). */
  node?: string
  /** Who proposed it; a human proposal must not read as the agent's own (D51). */
  origin?: 'model' | 'human'
}

export type AddOutcome =
  | { kind: 'created'; finding: Finding }
  | { kind: 'duplicate'; finding: Finding }
  | { kind: 'rejected'; code: string; message: string }

export type UpdateOutcome =
  | { kind: 'updated'; finding: Finding; decision?: Decision }
  | { kind: 'not_found'; id: string }
  | { kind: 'rejected'; code: string; message: string }

export interface ListFilter {
  status?: FindingStatus[]
  priority?: Priority
  kind?: FindingKind
  /**
   * Only findings that are stale after this many days (open/triaged and at
   * least this old). Applied before `limit`, so a stale view cannot be
   * truncated by younger findings.
   */
  staleAfterDays?: number
  limit: number
}

/** A list filter without the row limit, for counting. */
export type CountFilter = Omit<ListFilter, 'limit'>

export interface FindingsDocument extends StoreDocument {
  findings: Finding[]
  decisions: Decision[]
}

/** `<projectRoot>/.dsh/cognitive-findings/findings.json` */
export function findingsFile(projectRoot: string): string {
  return workspaceFile(projectRoot, 'cognitive-findings', 'findings.json')
}

export function normalizeTitle(title: string): string {
  return title.trim().replace(/\s+/g, ' ')
}

function isClosing(status: FindingStatus): status is 'resolved' | 'wontfix' | 'duplicate' {
  return (CLOSING_STATUSES as readonly string[]).includes(status)
}

/**
 * Workspace-scoped findings ledger.
 *
 * One JSON document per project root. The document is the state: deleting
 * `<projectRoot>/.dsh/cognitive-findings` resets the ledger.
 */
export class FindingsService {
  private readonly stores = new Map<string, JsonStore<FindingsDocument>>()
  private readonly snapshots = new Map<string, Finding[]>()
  private readonly rootByDirectory = new Map<string, string>()
  private readonly refreshedAt = new Map<string, number>()
  private readonly now: () => Date
  readonly staleAfterDays: number
  readonly recallLimit: number
  private lastRoot: string | undefined

  constructor(options: ServiceOptions = {}) {
    this.now = options.now ?? (() => new Date())
    this.staleAfterDays = positiveInt(options.staleAfterDays, DEFAULT_STALE_AFTER_DAYS)
    this.recallLimit = positiveInt(options.recallLimit, DEFAULT_RECALL_LIMIT)
  }

  rootFor(startDirectory: string | undefined): string {
    const directory = startDirectory ?? process.cwd()
    const cached = this.rootByDirectory.get(directory)
    if (cached !== undefined) {
      this.lastRoot = cached
      return cached
    }
    const root = findProjectRoot(directory)
    this.rootByDirectory.set(directory, root)
    this.lastRoot = root
    return root
  }

  hasSnapshot(root: string): boolean {
    return this.snapshots.has(root)
  }

  /** The root most recently touched by a tool call or a resolved session. */
  currentRoot(): string | undefined {
    return this.lastRoot
  }

  observeRoot(root: string): void {
    this.lastRoot = root
  }

  async add(root: string, input: AddInput, site: SiteInfo): Promise<AddOutcome> {
    const title = normalizeTitle(input.title)
    if (title === '') return { kind: 'rejected', code: 'empty_title', message: 'title must not be empty' }
    if (title.length > MAX_TITLE) {
      return { kind: 'rejected', code: 'title_too_long', message: `title must be at most ${MAX_TITLE} characters` }
    }
    const node = input.node === undefined ? undefined : normalizeTitle(input.node)
    if (node !== undefined && node.length > MAX_NODE) {
      return { kind: 'rejected', code: 'node_too_long', message: `node must be at most ${MAX_NODE} characters` }
    }

    const outcome = await this.mutate<AddOutcome>(root, (doc) => {
      const active = doc.findings.filter(isActive)
      if (active.length >= MAX_ACTIVE) {
        return {
          doc,
          result: {
            kind: 'rejected',
            code: 'limit_reached',
            message: `workspace already holds ${MAX_ACTIVE} active findings; resolve or reset before adding more`,
          },
        }
      }

      const key = title.toLowerCase()
      const existing = active.find(
        (finding) => finding.kind === input.kind && normalizeTitle(finding.title).toLowerCase() === key,
      )
      if (existing !== undefined) {
        // Recording the same thing twice means the first record was not
        // recalled. Report the original instead of growing a duplicate.
        return { doc, result: { kind: 'duplicate', finding: existing } }
      }

      const timestamp = this.now().toISOString()
      const finding: Finding = {
        id: newId('fnd', Date.parse(timestamp)),
        title,
        status: 'open',
        priority: input.priority ?? 'P2',
        kind: input.kind,
        discoveredDuring: input.discoveredDuring ?? null,
        ...(node === undefined || node === '' ? {} : { node }),
        discovered: {
          workspace: site.workspace,
          timestamp,
          ...(site.sessionId === undefined ? {} : { sessionId: site.sessionId }),
          ...(site.cwd === undefined ? {} : { cwd: site.cwd }),
        },
        evidence: input.evidence ?? [],
        relations: input.relations ?? [],
        transitions: [{ from: null, to: 'open', at: timestamp, ...sessionOf(site) }],
        provenance: { createdBy: input.origin ?? 'model' },
        createdAt: timestamp,
        updatedAt: timestamp,
      }
      const next: FindingsDocument = { ...doc, findings: [...doc.findings, finding] }
      return { doc: next, result: { kind: 'created', finding } }
    })
    await this.refresh(root)
    return outcome
  }

  async list(root: string, filter: ListFilter): Promise<FindingView[]> {
    const findings = await this.refresh(root)
    const now = this.now()
    return this.filtered(findings, filter, now)
      .slice(0, filter.limit)
      .map((finding) => viewOf(finding, now, this.staleAfterDays))
  }

  /**
   * How many findings match, before the row limit. A list that is cut at
   * `limit` cannot report its own size, and the stale view needs the true count
   * so it never silently hides findings.
   */
  async count(root: string, filter: CountFilter): Promise<number> {
    const findings = await this.refresh(root)
    return this.filtered(findings, filter, this.now()).length
  }

  private filtered(findings: readonly Finding[], filter: CountFilter, now: Date): Finding[] {
    const statuses = filter.status
    const staleAfterDays = filter.staleAfterDays
    return findings
      .filter((finding) => (statuses === undefined ? true : statuses.includes(finding.status)))
      .filter((finding) => (filter.priority === undefined ? true : finding.priority === filter.priority))
      .filter((finding) => (filter.kind === undefined ? true : finding.kind === filter.kind))
      .filter((finding) => (staleAfterDays === undefined ? true : isStale(finding, now, staleAfterDays)))
      .sort(compareFindings)
  }

  /** Attach the age facts the tools and the UI card report. */
  view(finding: Finding): FindingView {
    return viewOf(finding, this.now(), this.staleAfterDays)
  }

  async update(
    root: string,
    id: string,
    patch: { status?: FindingStatus; priority?: Priority; note?: string },
    site?: SiteInfo,
  ): Promise<UpdateOutcome> {
    const outcome = await this.mutate<UpdateOutcome>(root, (doc) => {
      const index = doc.findings.findIndex((finding) => finding.id === id)
      const existing = index === -1 ? undefined : doc.findings[index]
      if (existing === undefined || index === -1) {
        return { doc, result: { kind: 'not_found', id } }
      }
      if (patch.status !== undefined && !canTransition(existing.status, patch.status)) {
        return {
          doc,
          result: {
            kind: 'rejected',
            code: 'invalid_transition',
            message: `cannot move ${existing.status} to ${patch.status}`,
          },
        }
      }
      if (patch.status === undefined && patch.priority === undefined) {
        return { doc, result: { kind: 'rejected', code: 'empty_patch', message: 'provide status or priority' } }
      }

      const note = patch.note?.trim() ?? ''
      // Closing owes a decision record, and a decision record without a reason
      // is not one. `finding_resolve` has always required the note; the update
      // path used to invent "marked resolved" with no evidence and no why.
      const closingStatus =
        patch.status !== undefined && patch.status !== existing.status && isClosing(patch.status)
          ? patch.status
          : undefined
      if (closingStatus !== undefined && note === '') {
        return {
          doc,
          result: {
            kind: 'rejected',
            code: 'note_required',
            message: 'closing a finding needs a note: the decision record is the reason it was closed',
          },
        }
      }

      const timestamp = this.now().toISOString()
      const status = patch.status ?? existing.status
      const transitions = [...(existing.transitions ?? [])]
      if (status !== existing.status) {
        transitions.push({
          from: existing.status,
          to: status,
          at: timestamp,
          ...(note === '' ? {} : { note }),
          ...(site?.sessionId === undefined ? {} : { sessionId: site.sessionId }),
        })
      }
      const updated: Finding = {
        ...existing,
        status,
        priority: patch.priority ?? existing.priority,
        transitions,
        updatedAt: timestamp,
      }

      // Closing through `finding_update` still owes a decision record: the
      // completion contract is about the finding being closed, not the tool
      // that closed it.
      let decision: Decision | undefined
      if (closingStatus !== undefined) {
        decision = this.makeDecision(id, closingStatus, note, [], timestamp, site?.sessionId)
        updated.decisionId = decision.id
      }

      const findings = [...doc.findings]
      findings[index] = updated
      const decisions = decision === undefined ? doc.decisions : [...doc.decisions, decision]
      return {
        doc: { ...doc, findings, decisions },
        result: { kind: 'updated', finding: updated, ...(decision === undefined ? {} : { decision }) },
      }
    })
    await this.refresh(root)
    return outcome
  }

  async resolve(
    root: string,
    id: string,
    note: string,
    evidence: Evidence[],
    site: SiteInfo,
  ): Promise<UpdateOutcome> {
    const outcome = await this.mutate<UpdateOutcome>(root, (doc) => {
      const index = doc.findings.findIndex((finding) => finding.id === id)
      const existing = index === -1 ? undefined : doc.findings[index]
      if (existing === undefined || index === -1) {
        return { doc, result: { kind: 'not_found', id } }
      }
      if (!canTransition(existing.status, 'resolved')) {
        return {
          doc,
          result: {
            kind: 'rejected',
            code: 'invalid_transition',
            message: `cannot move ${existing.status} to resolved`,
          },
        }
      }
      const timestamp = this.now().toISOString()
      const decision = this.makeDecision(id, 'resolved', note, evidence, timestamp, site.sessionId)
      const updated: Finding = {
        ...existing,
        status: 'resolved',
        evidence: evidence.length === 0 ? existing.evidence : [...existing.evidence, ...evidence],
        decisionId: decision.id,
        transitions: [
          ...(existing.transitions ?? []),
          {
            from: existing.status,
            to: 'resolved',
            at: timestamp,
            note,
            ...sessionOf(site),
          },
        ],
        resolution: {
          note,
          at: timestamp,
          ...(site.sessionId === undefined ? {} : { sessionId: site.sessionId }),
        },
        updatedAt: timestamp,
      }
      const findings = [...doc.findings]
      findings[index] = updated
      return {
        doc: { ...doc, findings, decisions: [...doc.decisions, decision] },
        result: { kind: 'updated', finding: updated, decision },
      }
    })
    await this.refresh(root)
    return outcome
  }

  /** One finding plus the decisions recorded for it, read from disk. */
  async read(root: string, id: string): Promise<{ finding: Finding; decisions: Decision[] } | undefined> {
    const doc = await this.storeFor(root).read()
    const finding = doc.findings.find((entry) => entry.id === id)
    if (finding === undefined) return undefined
    return {
      finding,
      decisions: doc.decisions.filter((decision) => decision.findingId === id),
    }
  }

  /** Every decision in the workspace, newest last. */
  async decisions(root: string): Promise<Decision[]> {
    const doc = await this.storeFor(root).read()
    return doc.decisions
  }

  /**
   * Apply the v0.2 backfill, then run one read-modify-write.
   *
   * v0.1 closed findings carry `resolution.note` but no decision record. The
   * first write after upgrading turns that note into the decision it always
   * was, so "every resolved finding has a decision" holds for the whole
   * ledger, not only for closures made after the upgrade.
   */
  private mutate<R>(
    root: string,
    mutator: (doc: FindingsDocument) => { doc: FindingsDocument; result: R } | Promise<{ doc: FindingsDocument; result: R }>,
  ): Promise<R> {
    return this.storeFor(root).mutate((doc) => mutator(this.backfillDecisions(doc)))
  }

  /** Upgrade one workspace document in place (used after installing v0.2). */
  async migrate(root: string): Promise<{ decisions: number }> {
    return this.mutate(root, (doc) => ({ doc, result: { decisions: doc.decisions.length } }))
  }

  private backfillDecisions(doc: FindingsDocument): FindingsDocument {
    const missing = doc.findings.filter(
      (finding) =>
        finding.decisionId === undefined
        && finding.resolution !== undefined
        && finding.resolution.note.trim() !== ''
        && isClosing(finding.status),
    )
    if (missing.length === 0) return doc

    const decisions = [...doc.decisions]
    const byFinding = new Map<string, Decision>()
    for (const finding of missing) {
      const resolution = finding.resolution!
      const decision: Decision = {
        id: newId('dec', Date.parse(resolution.at)),
        findingId: finding.id,
        action: finding.status as 'resolved' | 'wontfix' | 'duplicate',
        summary: resolution.note,
        evidence: [],
        at: resolution.at,
        ...(resolution.sessionId === undefined ? {} : { sessionId: resolution.sessionId }),
      }
      decisions.push(decision)
      byFinding.set(finding.id, decision)
    }
    return {
      ...doc,
      findings: doc.findings.map((finding) => {
        const decision = byFinding.get(finding.id)
        return decision === undefined ? finding : { ...finding, decisionId: decision.id }
      }),
      decisions,
    }
  }

  /** Re-read the document and cache it for the synchronous recall provider. */
  async refresh(root: string): Promise<Finding[]> {
    const doc = await this.storeFor(root).read()
    const findings = doc.findings
    this.snapshots.set(root, findings)
    this.refreshedAt.set(root, Date.now())
    this.lastRoot = root
    return findings
  }

  /**
   * Whether the cached snapshot for a root is missing or old enough to re-read.
   * Recall runs inside prompt assembly, so it must stay cheap: a fresh read is
   * only forced when the cache was never filled or has aged past the window.
   */
  shouldRefresh(root: string, maxAgeMs = 5000): boolean {
    const refreshedAt = this.refreshedAt.get(root)
    return refreshedAt === undefined || Date.now() - refreshedAt > maxAgeMs
  }

  /** Synchronous recall text for a root, from the cached snapshot. */
  recall(root: string | undefined, limit: number = this.recallLimit): string {
    if (root === undefined) return ''
    const findings = this.snapshots.get(root)
    if (findings === undefined || findings.length === 0) return ''
    const now = this.now()
    const active = findings
      .filter((finding) => ACTIVE_STATUSES.includes(finding.status))
      .sort(compareFindings)
      .slice(0, limit)
    if (active.length === 0) return ''
    const lines = active.map((finding) => {
      const stale = (finding.status === 'open' || finding.status === 'triaged')
        && ageDays(finding, now) >= this.staleAfterDays
      const age = stale ? ` — ${ageDays(finding, now)}d old, still ${finding.status}` : ''
      const during =
        finding.discoveredDuring === null
          ? ''
          : ` — during "${truncate(finding.discoveredDuring.title, 60)}"`
      const origin = finding.provenance.createdBy === 'human' ? ' [human]' : ''
      return `- [${finding.priority}]${origin} ${finding.id} ${truncate(finding.title, 120)} (${finding.kind})${age}${during}`
    })
    return [
      'Open findings recorded earlier in this workspace (deferred, not abandoned):',
      ...lines,
      'Do not re-discover or re-do these; resolve them with finding_resolve when you actually work on them.',
    ].join('\n')
  }

  private makeDecision(
    findingId: string,
    action: 'resolved' | 'wontfix' | 'duplicate',
    summary: string,
    evidence: Evidence[],
    at: string,
    sessionId: string | undefined,
  ): Decision {
    return {
      id: newId('dec', Date.parse(at)),
      findingId,
      action,
      summary,
      evidence,
      at,
      ...(sessionId === undefined ? {} : { sessionId }),
    }
  }

  private storeFor(root: string): JsonStore<FindingsDocument> {
    const existing = this.stores.get(root)
    if (existing !== undefined) return existing
    const store = new JsonStore<FindingsDocument>({
      file: findingsFile(root),
      schemaVersion: SCHEMA_VERSION,
      workspace: root,
      empty: (workspace) => ({ schemaVersion: SCHEMA_VERSION, workspace, findings: [], decisions: [] }),
      validate: (value): value is FindingsDocument => {
        if (typeof value !== 'object' || value === null) return false
        const candidate = value as { findings?: unknown; decisions?: unknown }
        if (!Array.isArray(candidate.findings)) return false
        // v0.1 documents have no decisions; never let a missing array leak out.
        if (!Array.isArray(candidate.decisions)) candidate.decisions = []
        return true
      },
    })
    this.stores.set(root, store)
    return store
  }
}

function sessionOf(site: SiteInfo): { sessionId?: string } {
  return site.sessionId === undefined ? {} : { sessionId: site.sessionId }
}

function positiveInt(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 1 ? Math.trunc(value) : fallback
}

function truncate(value: string, max: number): string {
  return value.length <= max ? value : `${value.slice(0, max - 1)}…`
}

export { PRIORITY_RANK, isActive, isKind, isPriority, isStatus, parseEvidence, parseRelations }
