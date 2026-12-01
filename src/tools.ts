/**
 * Agent-facing control tools for the runtime prompt injector.
 *
 * These let the model (or the user steering it) inspect and manage the injected
 * prompt sources from inside a session: list status, write/replace a prompt file,
 * and force an immediate reload. Writes go through the same watched store, so a
 * `prompt_inject_write` takes effect on the very next model step.
 *
 * @module dsh-runtime-prompt-injector/tools
 */
import type { Context } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { expandPath, type Placement } from './config.ts'
import type { PromptFileStore, SourceState } from './store.ts'

const PLACEMENTS: readonly Placement[] = ['prefix', 'suffix', 'context']

/** Serializable view of one source for tool output and the status route. */
export function sourceView(state: SourceState) {
  return {
    name: state.source.name,
    path: state.source.displayPath,
    absolutePath: state.source.absolutePath,
    placement: state.source.placement,
    enabled: !state.source.disabled,
    discovered: state.source.discovered,
    framed: state.source.frame,
    /** Whether the agent may rewrite this file through the prompt tools. */
    editable: state.source.agentEditable,
    exists: state.exists,
    rawBytes: state.rawBytes,
    injectedBytes: state.injectedBytes,
    truncated: state.truncated,
    readAt: state.readAt,
    error: state.error,
    preview: state.text.length > 400 ? `${state.text.slice(0, 400)}…` : state.text,
  }
}

/**
 * Write through a sibling temp file and rename, so a crash mid-write cannot
 * leave a prompt file truncated. The watcher sees one final event, not a
 * partial file.
 */
function writeFileAtomic(target: string, content: string): void {
  const temp = `${target}.tmp-${process.pid}-${Date.now()}`
  writeFileSync(temp, content, 'utf8')
  renameSync(temp, target)
}

/** Resolve a tool-supplied path to a known source, or explain why it is unknown. */
function requireSource(store: PromptFileStore, rawPath: string) {
  const absolutePath = expandPath(String(rawPath))
  const state = store.get(absolutePath)
  if (state === undefined) {
    const known = store.list().map((s) => s.source.displayPath)
    throw new Error(
      `Not a watched prompt source: ${absolutePath}. Known sources: ${known.length > 0 ? known.join(', ') : '(none)'}`,
    )
  }
  return state
}

// Tool *value* schemas use the dsh-tools ValueSchemaSpec DSL (not raw JSON Schema):
// there is no `required` array, and an unconstrained lossless result is `type: 'json'`.
const STATUS_OUTPUT = {
  schema: { type: 'json' } as const,
  render: (_args: unknown, value: unknown) => [{ type: 'text' as const, text: JSON.stringify(value, null, 2) }],
}

/**
 * Register the control tools and return one disposer for all of them.
 *
 * The caller must already hold a context in which `tools` is available
 * (`ctx.inject(['tools'], …)`), and owns the returned disposer so the settings
 * switch can add and remove the tools without a reload.
 */
export function registerTools(ctx: Context, store: PromptFileStore): () => void {
  const tools = ctx.get('tools')
  if (tools === undefined) return () => {}
  const disposers: Array<() => void> = []

  disposers.push(tools.register(defineTool({
    name: 'prompt_inject_status',
    description:
      'List the runtime prompt injection sources (e.g. SOUL.md and other prompt files), '
      + 'their placement in the system prompt, whether each file exists, its size, and the '
      + 'last read/error state. Use this before writing or reloading a prompt file.',
    parameters: {},
    output: STATUS_OUTPUT,
    execute: () => Promise.resolve({ sources: store.list().map(sourceView), notice: null }),
  })))

  disposers.push(tools.register(defineTool({
    name: 'prompt_inject_write',
    description:
      'Create or replace a runtime prompt file whose content is injected into the system prompt '
      + 'on the next model step (no restart). This is the runtime way to load or update a SOUL.md: '
      + 'point it at a Markdown/text file, write the persona or instructions, and the watched file '
      + 'is picked up immediately. Existing files are overwritten atomically by the editor/OS.',
    parameters: {
      path: {
        type: 'string',
        required: true,
        description: 'Prompt file path. Absolute, relative to the working directory, or ~/expanded. e.g. ~/.dsh/prompts/SOUL.md',
      },
      content: {
        type: 'string',
        required: true,
        description: 'Full prompt content to write, in Markdown or plain text.',
      },
      placement: {
        type: 'string',
        enum: [...PLACEMENTS],
        description: 'Where it injects: "prefix" (default, near the top of the system prompt), "suffix" (after first-party guidance), or "context" (dynamic runtime-context snapshot).',
      },
      frame: {
        type: 'boolean',
        description: 'Wrap the content in a provenance frame naming the file. Default false (verbatim, matching the SOUL.md convention).',
      },
    },
    output: STATUS_OUTPUT,
    execute: async (args) => {
      const absolutePath = expandPath(String(args.path))
      mkdirSync(dirname(absolutePath), { recursive: true })
      writeFileAtomic(absolutePath, String(args.content))
      // Discovery watches the directory; give the watcher a deterministic path by
      // reconciling immediately, then force the read so the next step is current.
      store.rescan()
      const state = store.reload(absolutePath)
      if (state === undefined) {
        // The file lives outside configured discover dirs and explicit sources; reload
        // still works once it is discovered, but report the actionable situation.
        return {
          sources: store.list().map(sourceView),
          notice:
            `Wrote ${absolutePath}, but it is outside the configured sources/discover directories, `
            + 'so it is not injected yet. Add it to the plugin "sources" config or a discover directory.',
        }
      }
      return { sources: store.list().map(sourceView), notice: null }
    },
  })))

  disposers.push(tools.register(defineTool({
    name: 'prompt_inject_reload',
    description:
      'Force an immediate re-read of one watched prompt file, or all of them when no path is given. '
      + 'Normally edits are detected automatically and already apply on the next round; use this after '
      + 'an unusual editor/sync situation or when you need to confirm the current on-disk content now.',
    parameters: {
      path: {
        type: 'string',
        description: 'Prompt file path to reload. Omit to reload every watched source.',
      },
    },
    output: STATUS_OUTPUT,
    execute: async (args) => {
      const target = typeof args.path === 'string' && args.path.trim().length > 0
        ? expandPath(args.path)
        : undefined
      if (target === undefined) {
        store.rescan()
        for (const state of store.list()) store.reload(state.source.absolutePath)
      } else {
        store.rescan()
        const state = store.reload(target)
        if (state === undefined) {
          return {
            sources: store.list().map(sourceView),
            notice: `No watched source matches ${target}.`,
          }
        }
      }
      return { sources: store.list().map(sourceView), notice: null }
    },
  })))

  disposers.push(tools.register(defineTool({
    name: 'prompt_inject_read',
    description:
      'Read one watched prompt file with line numbers, plus its placement and whether it is editable. '
      + 'Use this before editing: when a source has framing off, the text appears in your prompt without '
      + 'a filename header, so this tells you which file holds the passage you mean and gives the exact '
      + 'content for old_string. Returns at most `limit` lines starting at `offset` (1-based).',
    parameters: {
      path: {
        type: 'string',
        required: true,
        description: 'Prompt file path (as shown by prompt_inject_status, or an absolute/~/relative path).',
      },
      offset: {
        type: 'number',
        description: 'First line to return, 1-based. Defaults to 1.',
      },
      limit: {
        type: 'number',
        description: 'Maximum lines to return. Defaults to the whole file.',
      },
    },
    output: STATUS_OUTPUT,
    execute: async (args) => {
      const state = requireSource(store, String(args.path))
      const source = state.source
      const base = {
        path: source.displayPath,
        absolutePath: source.absolutePath,
        name: source.name,
        placement: source.placement,
        discovered: source.discovered,
        editable: source.agentEditable,
        exists: state.exists,
      }
      if (!state.exists) return { ...base, error: 'file does not exist', lines: [], totalLines: 0 }
      const content = readFileSync(source.absolutePath, 'utf8')
      const all = content.split('\n')
      const totalLines = all.length
      const rawOffset = typeof args.offset === 'number' && Number.isFinite(args.offset) ? Math.floor(args.offset) : 1
      const offset = Math.max(1, rawOffset)
      const rawLimit = typeof args.limit === 'number' && Number.isFinite(args.limit) ? Math.floor(args.limit) : all.length
      const limit = Math.max(1, rawLimit)
      const slice = all.slice(offset - 1, offset - 1 + limit)
      const text = slice.map((line, index) => `${offset + index}\t${line}`).join('\n')
      return {
        ...base,
        totalLines,
        offset,
        returned: slice.length,
        truncated: offset - 1 + slice.length < totalLines,
        text,
        rawBytes: Buffer.byteLength(content, 'utf8'),
      }
    },
  })))

  disposers.push(tools.register(defineTool({
    name: 'prompt_inject_edit',
    description:
      'Edit a watched prompt file in place by replacing an exact string — the same contract as the '
      + 'native edit tool, but restricted to prompt sources and honouring the per-file "agent editable" '
      + 'setting. `old_string` must occur exactly once unless `replace_all` is true. The change is '
      + 're-read immediately and takes effect on the next model step. Use prompt_inject_read first to '
      + 'get the exact text.',
    parameters: {
      path: {
        type: 'string',
        required: true,
        description: 'Prompt file path (from prompt_inject_status or prompt_inject_read).',
      },
      old_string: {
        type: 'string',
        required: true,
        description: 'Exact text to replace; must be unique in the file unless replace_all is true.',
      },
      new_string: {
        type: 'string',
        required: true,
        description: 'Replacement text. Must differ from old_string.',
      },
      replace_all: {
        type: 'boolean',
        description: 'Replace every occurrence instead of requiring exactly one.',
      },
    },
    output: STATUS_OUTPUT,
    execute: async (args) => {
      const state = requireSource(store, String(args.path))
      const source = state.source
      if (!source.agentEditable) {
        throw new Error(
          `Prompt source ${source.displayPath} is not agent-editable. `
          + 'Enable "agent editable" for it in Settings → Prompt injector, or edit it yourself.',
        )
      }
      if (!state.exists) throw new Error(`Prompt source ${source.displayPath} does not exist on disk.`)
      const oldString = String(args.old_string ?? '')
      const newString = String(args.new_string ?? '')
      if (oldString.length === 0) throw new Error('old_string must not be empty.')
      if (oldString === newString) throw new Error('old_string and new_string are identical; nothing to do.')

      const before = readFileSync(source.absolutePath, 'utf8')
      const occurrences = before.split(oldString).length - 1
      if (occurrences === 0) {
        throw new Error(`old_string was not found in ${source.displayPath}. Use prompt_inject_read to copy the exact text.`)
      }
      if (occurrences > 1 && args.replace_all !== true) {
        throw new Error(
          `old_string occurs ${occurrences} times in ${source.displayPath}; add surrounding context to make it unique, or pass replace_all.`,
        )
      }
      const after = args.replace_all === true
        ? before.split(oldString).join(newString)
        : before.replace(oldString, newString)
      writeFileAtomic(source.absolutePath, after)
      store.reload(source.absolutePath)
      const refreshed = store.get(source.absolutePath)
      return {
        path: source.displayPath,
        absolutePath: source.absolutePath,
        replaced: args.replace_all === true ? occurrences : 1,
        occurrences,
        rawBytesBefore: Buffer.byteLength(before, 'utf8'),
        rawBytesAfter: Buffer.byteLength(after, 'utf8'),
        injectedBytes: refreshed?.injectedBytes ?? null,
        editable: true,
        notice: 'Saved; the new content applies on the next model step.',
      }
    },
  })))

  return () => {
    for (const dispose of disposers.reverse()) {
      try { dispose() } catch { /* already unregistered */ }
    }
  }
}
