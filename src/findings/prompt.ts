import type { AssembleContextLike, Context } from '../cordis.js'
import type { FindingsService } from './service.js'
import { headerOnly, type DirectoryResolver } from './workspace.js'

/**
 * Short, always-present instruction. It is the only thing that asks the model to
 * defer instead of detour, so it stays one paragraph and names the tool.
 */
const INSTRUCTION = [
  'When you notice a problem outside the current task, do not detour.',
  'Call finding_add once with a short title and a kind, then continue the task.',
  'Recording is not a gate: it does not block anything, and it is not a promise to fix it now.',
  'When you actually fix one, resolve it with finding_resolve and a note; the note becomes its decision record.',
  'Work that belongs to the current task is not a finding — just do it.',
].join(' ')

function cwdOf(context: unknown, directoryOf: DirectoryResolver): string | undefined {
  const cwd = directoryOf((context as AssembleContextLike | undefined)?.agent)
  return typeof cwd === 'string' && cwd !== '' ? cwd : undefined
}

/**
 * Resolve the project root for one prompt assembly.
 *
 * The host passes the assembling agent on the context, so the root comes from
 * the session's own working directory — the same source the tools use. The
 * last-used root is only a fallback for assemblies that carry no agent.
 */
function resolveRoot(
  service: FindingsService,
  assembly: unknown,
  directoryOf: DirectoryResolver = headerOnly,
): string | undefined {
  const cwd = cwdOf(assembly, directoryOf)
  if (cwd !== undefined) return service.rootFor(cwd)
  return service.currentRoot()
}

export function registerPrompt(ctx: Context, service: FindingsService, directoryOf: DirectoryResolver): () => void {
  const disposers: Array<() => void> = []

  // Warm the cache before the synchronous recall provider runs. Without this the
  // first assembly of a session renders nothing — exactly when recall matters.
  // This mirrors how `dsh-working-directory` prepares its own contribution.
  disposers.push(
    ctx.on(
      'system-prompt/assemble',
      async (_assembly: unknown, context: unknown, next: () => Promise<unknown>) => {
        const cwd = cwdOf(context, directoryOf)
        if (cwd !== undefined) {
          const root = service.rootFor(cwd)
          if (service.shouldRefresh(root)) {
            try {
              await service.refresh(root)
            } catch {
              // Recall is best-effort; a read failure must not break the prompt.
            }
          }
        }
        return next()
      },
      { prepend: true },
    ),
  )

  disposers.push(
    ctx.systemPrompt.section({
      name: 'cognitive-findings:instruction',
      order: 900,
      text: INSTRUCTION,
    }),
  )

  disposers.push(
    ctx.systemPrompt.context({
      name: 'cognitive-findings:open',
      order: 901,
      required: false,
      text: (assembly) => {
        const root = resolveRoot(service, assembly, directoryOf)
        if (root === undefined) return ''
        return service.recall(root)
      },
    }),
  )

  return () => {
    for (const dispose of disposers.reverse()) dispose()
  }
}
