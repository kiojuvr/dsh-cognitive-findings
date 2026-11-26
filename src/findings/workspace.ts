import { createDirectoryResolver as createFromCore, type DirectoryResolver } from '@kioju/dsh-cognitive-core'
import type { Context } from '../cordis.js'

export type { DirectoryResolver }

/**
 * The directory a session is working in, for this plugin's host.
 *
 * The resolution lives in the core so both plugins share it (D46); this wrapper
 * only knows how to ask Cordis for the service without throwing when it is
 * absent. Without it, a subagent working in another repository reads and writes
 * the parent's findings.
 */
/** The fallback: the immutable original project, used when no service is passed. */
export const headerOnly: DirectoryResolver = (agent) => agent?.session?.header?.cwd

export function createDirectoryResolver(ctx: Context): DirectoryResolver {
  return createFromCore(() => (ctx as { get?: (name: string) => unknown }).get?.('workingDirectory'))
}