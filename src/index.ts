/**
 * dsh-cognitive-findings — a deferral queue for DSH agents.
 *
 * Records out-of-scope findings beside the workspace so the agent can keep
 * working, and recalls them next session. It is deliberately not a gate: no
 * tool blocks work, and deletion is `rm -rf <projectRoot>/.dsh/cognitive-findings`.
 */
import type { Context } from './cordis.js'
import { registerFindingsCommand } from './findings/command.js'
import { createDirectoryResolver } from './findings/workspace.js'
import { registerPrompt } from './findings/prompt.js'
import { FindingsService } from './findings/service.js'
import { registerFindingTools } from './findings/tools.js'

export const name = 'cognitive-findings'

/** Both services are provided by the base profile. */
export const inject = ['tools', 'systemPrompt']

export interface FindingsConfig {
  /** Active findings at least this old are stale. */
  staleAfterDays: number
  /** How many active findings the passive recall prompt shows. */
  recallLimit: number
}

export const DEFAULT_CONFIG: FindingsConfig = { staleAfterDays: 14, recallLimit: 10 }

const MAX_STALE_AFTER_DAYS = 3650
const MAX_RECALL_LIMIT = 50

interface ConfigIssue {
  message: string
  path?: Array<string | number>
}

/**
 * Normalize user config, reporting problems in the Standard Schema shape the
 * Cordis loader validates with. Keeping this dependency-free means the package
 * installs without a schema library.
 */
function normalizeConfig(raw: unknown): { config: FindingsConfig } | { issues: ConfigIssue[] } {
  if (raw === undefined || raw === null) return { config: { ...DEFAULT_CONFIG } }
  if (typeof raw !== 'object') {
    return { issues: [{ message: 'config must be an object', path: [] }] }
  }
  const input = raw as Record<string, unknown>
  const issues: ConfigIssue[] = []

  const staleAfterDays = readInt(input.staleAfterDays, 'staleAfterDays', 1, MAX_STALE_AFTER_DAYS, issues)
  const recallLimit = readInt(input.recallLimit, 'recallLimit', 1, MAX_RECALL_LIMIT, issues)
  if (issues.length > 0) return { issues }
  return {
    config: {
      staleAfterDays: staleAfterDays ?? DEFAULT_CONFIG.staleAfterDays,
      recallLimit: recallLimit ?? DEFAULT_CONFIG.recallLimit,
    },
  }
}

function readInt(
  value: unknown,
  key: string,
  min: number,
  max: number,
  issues: ConfigIssue[],
): number | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'number' || !Number.isFinite(value) || Math.trunc(value) !== value) {
    issues.push({ message: `${key} must be an integer`, path: [key] })
    return undefined
  }
  if (value < min || value > max) {
    issues.push({ message: `${key} must be between ${min} and ${max}`, path: [key] })
    return undefined
  }
  return value
}

/** Standard Schema validator; Cordis calls `Config['~standard'].validate`. */
export const Config = {
  '~standard': {
    version: 1 as const,
    vendor: 'dsh-cognitive-findings',
    validate(raw: unknown) {
      const result = normalizeConfig(raw)
      if ('issues' in result) return result
      return { value: result.config }
    },
  },
}

export function apply(ctx: Context, rawConfig?: unknown): void {
  const normalized = normalizeConfig(rawConfig)
  if ('issues' in normalized) {
    throw new Error(`invalid config: ${normalized.issues.map((issue) => issue.message).join('; ')}`)
  }
  const service = new FindingsService(normalized.config)
  const directoryOf = createDirectoryResolver(ctx)
  registerFindingTools(ctx, service, directoryOf)
  registerPrompt(ctx, service, directoryOf)
  registerFindingsCommand(ctx, service, directoryOf)
}

export { FindingsService, findingsFile } from './findings/service.js'
export { registerFindingsCommand } from './findings/command.js'
export * from './findings/schema.js'
export { findProjectRoot } from '@kioju/dsh-cognitive-core'
