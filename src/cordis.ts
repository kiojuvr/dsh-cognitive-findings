/**
 * Structural declarations for the host surface this plugin uses.
 *
 * The plugin imports nothing from `@deepseek-ai/*`: the host supplies `ctx`,
 * and structural typing keeps this package installable without pinning a
 * specific DSH release's type packages.
 *
 * Verified against DSH 0.2.2-rc.3:
 *   - `ctx.tools.register(definition)`      (`@deepseek-ai/dsh-tools`, ToolsService)
 *   - `ctx.systemPrompt.section(section)`   (`@deepseek-ai/dsh-system-prompt`)
 *   - `ctx.systemPrompt.context(context)`   (`@deepseek-ai/dsh-system-prompt`)
 *   - `ctx.commands.register(definition)`   (`@deepseek-ai/dsh-commands`, CommandRuntime)
 *   - `ctx.inject(deps, callback)`          (Cordis registry; optional services)
 *   - `exec.agent.sessionId`, `exec.agent.session.header.cwd`
 *     (`@deepseek-ai/dsh-agent`, `@deepseek-ai/dsh-session`)
 */

/** Raw JSON Schema as accepted by `ctx.tools.register`. */
export type JsonSchema = Record<string, unknown>

export interface ContentBlock {
  readonly type: 'text'
  readonly text: string
}

export interface ToolOutputDefinition {
  readonly schema: JsonSchema
  render(args: unknown, value: unknown): ContentBlock[]
  /**
   * Pure, replayable UI projection persisted on `tool/result` (`result.meta`).
   * Client cards read it instead of parsing the model-facing text.
   */
  presentationMeta?(args: unknown, value: unknown): unknown
}

export interface ToolDefinition {
  readonly name: string
  readonly description: string
  readonly parameters: JsonSchema
  readonly output: ToolOutputDefinition
  execute(args: unknown, exec: ToolRunContext): Promise<unknown>
}

/** The slice of a DSH Agent this plugin reads. */
export interface AgentLike {
  /** Present on an AgentHandle; the tool context usually receives the Agent. */
  readonly sessionId?: string
  readonly session?: {
    /** `SessionHeader.id` mirrors the Session's own id. */
    readonly header?: { readonly id?: string; readonly cwd?: string }
  }
}

export interface ToolRunContext {
  readonly signal?: AbortSignal
  readonly agent?: AgentLike
  readonly callId?: string
}

export interface PromptSection {
  readonly name: string
  readonly order: number
  readonly text: string | ((context: unknown) => string)
  readonly interpolate?: boolean
}

export interface PromptContext {
  readonly name: string
  readonly order: number
  readonly text: string | ((context: unknown) => string)
  readonly interpolate?: boolean
  readonly required?: boolean
}

/** The assembly context handed to prompt contributors. */
export interface AssembleContextLike {
  readonly scope?: unknown
  readonly signal?: AbortSignal
  /**
   * The agent whose prompt is being assembled. `@deepseek-ai/dsh-system-prompt`
   * declares only `scope`/`signal`; other packages merge this field in, and the
   * host populates it (see `dsh-working-directory`, which reads
   * `context.agent.session`).
   */
  readonly agent?: AgentLike
}

/** One command line invocation, as `@deepseek-ai/dsh-commands` defines it. */
export interface CommandInvocation {
  readonly commandId: string
  readonly agent: AgentLike
  /** Exact text following the command name, including separator whitespace. */
  readonly rawInput: string
  readonly signal?: AbortSignal
}

export type CommandResult =
  | { readonly kind: 'success'; readonly text?: string }
  | { readonly kind: 'error'; readonly text: string }

/** Plugin-owned human command registration. */
export interface CommandDefinition {
  /** Lowercase command name without the leading slash. */
  readonly name: string
  readonly description: string
  readonly input?: { readonly hint: string; readonly attachments?: boolean }
  readonly handler: (invocation: CommandInvocation) => CommandResult | Promise<CommandResult>
}

export interface CommandsService {
  register(definition: CommandDefinition): () => void
}

export interface Context {
  readonly tools: {
    register(definition: ToolDefinition): () => void
  }
  readonly systemPrompt: {
    section(section: PromptSection): () => void
    context(context: PromptContext): () => void
  }
  /** Present only where an interactive command adapter is composed. */
  readonly commands?: CommandsService
  /**
   * Start a child plugin once these services exist. Used for optional
   * capabilities (`commands`) so the plugin still works without them.
   */
  inject?(deps: string[], callback: (ctx: Context) => void): unknown
  /** Cordis event subscription; `prepend` places a waterfall listener first. */
  on(
    event: string,
    listener: (...args: any[]) => unknown,
    options?: { prepend?: boolean },
  ): () => void
  /** Cordis service lookup; used only for optional, defensive access. */
  get?(name: string): unknown
}
