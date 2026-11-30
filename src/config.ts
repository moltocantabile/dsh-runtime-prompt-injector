/**
 * Configuration for the runtime prompt injector.
 *
 * Every value is tunable from the loader row `config` in `cordis.patch.yml`,
 * so the user's patch layer survives package upgrades.
 *
 * @module dsh-runtime-prompt-injector/config
 */
import { resolve } from 'node:path'
import { homedir } from 'node:os'
import z from '@deepseek-ai/schemastery'

/** Where one injected prompt sits relative to the rest of the system prompt. */
export type Placement = 'prefix' | 'suffix' | 'context'

/** A single watched prompt source, generalized beyond SOUL.md to any Markdown/text file. */
export interface PromptSourceConfig {
  /** Absolute path, or a path relative to the process working directory. `~` expands to the home directory. */
  path: string
  /** Stable section name. Defaults to `runtime-injector:<basename>` when omitted. */
  name?: string
  /**
   * `prefix` (default) injects into the system-prompt persona region, near the top;
   * `suffix` places it after first-party guidance; `context` registers it as a
   * dynamic runtime-context snapshot instead of a system-prompt section.
   */
  placement?: Placement
  /** Disable one source without deleting it. Defaults to false. */
  disabled?: boolean
  /**
   * Wrap the raw file content in a provenance frame naming the file. Hermes injects
   * SOUL.md verbatim with no wrapper, so this defaults to false to match that convention.
   */
  frame?: boolean
  /**
   * Whether the agent may edit this file through `prompt_inject_edit`/`write`.
   * Defaults to true (the tools exist so the agent can maintain its own prompts);
   * turn it off for files you do not want the model to rewrite.
   */
  agentEditable?: boolean
}

/**
 * Per-file settings for an auto-discovered file.
 *
 * Discovery decides *which* files exist; the override decides how one of them is
 * injected. Keyed by absolute path, so the same set of options applies to a
 * discovered file as to a configured source, minus the path itself.
 */
export interface SourceOverride {
  /** Absolute path of the discovered file this override applies to. */
  path: string
  placement?: Placement
  disabled?: boolean
  frame?: boolean
  agentEditable?: boolean
}

/** User-facing plugin configuration. */
export interface Config {
  /**
   * Master switch for injection. When false, no section or context is registered,
   * so nothing is injected in any session. Per-session switches (the composer
   * toggle) can only turn injection off further, never override this.
   */
  enabled: boolean
  /**
   * Watched prompt files. A conventional default points at `~/.dsh/prompts/SOUL.md`
   * (created lazily / only read when it exists), so a zero-config install behaves
   * like a SOUL.md loader. Add arbitrary files here to use it as a general injector.
   */
  sources: PromptSourceConfig[]
  /**
   * Glob-like file names auto-discovered inside `discoverDirs` (non-recursive by
   * default). Lets a user drop new `*.md` prompt files into a folder without editing config.
   */
  discoverPatterns: string[]
  /** Directories scanned for `discoverPatterns`. Defaults to `~/.dsh/prompts`. */
  discoverDirs: string[]
  /**
   * Per-file settings for auto-discovered files, keyed by absolute path. A file
   * without an entry uses the discovery defaults below.
   */
  overrides: SourceOverride[]
  /** Recurse into subdirectories while discovering. Defaults to false. */
  recursive: boolean
  /** Re-read a watched file at most once per this many milliseconds, even on watch storms. */
  debounceMs: number
  /** Largest UTF-8 byte payload injected from one file; larger files are head-truncated with a marker. */
  maxBytes: number
  /** Default placement for sources that do not declare one. */
  defaultPlacement: Placement
  /** Register the agent control tools (`prompt_inject_*`). Defaults to true. */
  registerTools: boolean
  /** Serve a read-only JSON status route for the UI panel. Defaults to true. */
  serveStatus: boolean
}

const DEFAULT_PROMPTS_DIR = resolve(homedir(), '.dsh', 'prompts')

/** Static defaults applied when a value is absent, so an empty row config still works. */
export const DEFAULT_CONFIG = {
  enabled: true,
  sources: [{ path: resolve(DEFAULT_PROMPTS_DIR, 'SOUL.md') }],
  discoverPatterns: ['*.md', '*.markdown', '*.txt'],
  discoverDirs: [DEFAULT_PROMPTS_DIR],
  overrides: [] as SourceOverride[],
  recursive: false,
  debounceMs: 150,
  maxBytes: 32_768,
  defaultPlacement: 'prefix' as Placement,
  registerTools: true,
  serveStatus: true,
}

export const Config: z<Config> = z.object({
  enabled: z.boolean().default(DEFAULT_CONFIG.enabled),
  sources: z.array(z.object({
    path: z.string().required(),
    name: z.string(),
    placement: z.union([z.const('prefix'), z.const('suffix'), z.const('context')]),
    disabled: z.boolean(),
    frame: z.boolean(),
    agentEditable: z.boolean(),
  })).default(DEFAULT_CONFIG.sources),
  discoverPatterns: z.array(z.string()).default(DEFAULT_CONFIG.discoverPatterns),
  discoverDirs: z.array(z.string()).default(DEFAULT_CONFIG.discoverDirs),
  overrides: z.array(z.object({
    path: z.string().required(),
    placement: z.union([z.const('prefix'), z.const('suffix'), z.const('context')]),
    disabled: z.boolean(),
    frame: z.boolean(),
    agentEditable: z.boolean(),
  })).default(DEFAULT_CONFIG.overrides),
  recursive: z.boolean().default(DEFAULT_CONFIG.recursive),
  debounceMs: z.number().min(0).step(1).default(DEFAULT_CONFIG.debounceMs),
  maxBytes: z.number().min(1).step(1).default(DEFAULT_CONFIG.maxBytes),
  defaultPlacement: z.union([z.const('prefix'), z.const('suffix'), z.const('context')]).default(DEFAULT_CONFIG.defaultPlacement),
  registerTools: z.boolean().default(DEFAULT_CONFIG.registerTools),
  serveStatus: z.boolean().default(DEFAULT_CONFIG.serveStatus),
})

/**
 * Normalize a possibly partial/undefined row config into a complete runtime
 * config. The injection loader can hand `apply` an empty object without running
 * the schema's top-level defaults, so defaults are applied here explicitly.
 */
export function resolveConfig(input: Partial<Config> | undefined): Config {
  const cfg = input ?? {}
  return {
    enabled: cfg.enabled ?? DEFAULT_CONFIG.enabled,
    sources: Array.isArray(cfg.sources) ? normalizeSources(cfg.sources) : DEFAULT_CONFIG.sources,
    discoverPatterns: Array.isArray(cfg.discoverPatterns) && cfg.discoverPatterns.length > 0
      ? cfg.discoverPatterns
      : DEFAULT_CONFIG.discoverPatterns,
    discoverDirs: Array.isArray(cfg.discoverDirs) && cfg.discoverDirs.length > 0
      ? cfg.discoverDirs
      : DEFAULT_CONFIG.discoverDirs,
    overrides: normalizeOverrides(cfg.overrides),
    recursive: cfg.recursive ?? DEFAULT_CONFIG.recursive,
    debounceMs: typeof cfg.debounceMs === 'number' && Number.isFinite(cfg.debounceMs)
      ? cfg.debounceMs
      : DEFAULT_CONFIG.debounceMs,
    maxBytes: typeof cfg.maxBytes === 'number' && Number.isFinite(cfg.maxBytes) && cfg.maxBytes > 0
      ? cfg.maxBytes
      : DEFAULT_CONFIG.maxBytes,
    defaultPlacement: cfg.defaultPlacement ?? DEFAULT_CONFIG.defaultPlacement,
    registerTools: cfg.registerTools ?? DEFAULT_CONFIG.registerTools,
    serveStatus: cfg.serveStatus ?? DEFAULT_CONFIG.serveStatus,
  }
}

const PLACEMENTS: readonly Placement[] = ['prefix', 'suffix', 'context']

/**
 * Keep only well-formed explicit sources, dropping damaged entries instead of
 * failing the whole config (a hand-edited sidecar must not brick injection).
 */
export function normalizeSources(input: unknown): PromptSourceConfig[] {
  if (!Array.isArray(input)) return []
  const out: PromptSourceConfig[] = []
  for (const entry of input) {
    if (entry === null || typeof entry !== 'object') continue
    const raw = entry as Record<string, unknown>
    const path = typeof raw.path === 'string' ? raw.path.trim() : ''
    if (path.length === 0) continue
    const source: PromptSourceConfig = { path }
    if (typeof raw.name === 'string' && raw.name.trim().length > 0) source.name = raw.name.trim()
    if (PLACEMENTS.includes(raw.placement as Placement)) source.placement = raw.placement as Placement
    if (typeof raw.disabled === 'boolean') source.disabled = raw.disabled
    if (typeof raw.frame === 'boolean') source.frame = raw.frame
    if (typeof raw.agentEditable === 'boolean') source.agentEditable = raw.agentEditable
    out.push(source)
  }
  return out
}

/**
 * Keep only well-formed per-file overrides. Bad entries are dropped rather than
 * failing the whole config, so a hand-edited sidecar cannot brick injection.
 */
export function normalizeOverrides(input: unknown): SourceOverride[] {
  if (!Array.isArray(input)) return []
  const out: SourceOverride[] = []
  const seen = new Set<string>()
  for (const entry of input) {
    if (entry === null || typeof entry !== 'object') continue
    const raw = entry as Record<string, unknown>
    const path = typeof raw.path === 'string' ? raw.path.trim() : ''
    if (path.length === 0 || seen.has(path)) continue
    seen.add(path)
    const override: SourceOverride = { path }
    if (PLACEMENTS.includes(raw.placement as Placement)) override.placement = raw.placement as Placement
    if (typeof raw.disabled === 'boolean') override.disabled = raw.disabled
    if (typeof raw.frame === 'boolean') override.frame = raw.frame
    if (typeof raw.agentEditable === 'boolean') override.agentEditable = raw.agentEditable
    out.push(override)
  }
  return out
}

/** Normalized source after defaults and path expansion are applied. */
export interface ResolvedSource {
  /** Absolute, symlink-realpath best-effort path used as the identity/watch key. */
  absolutePath: string
  /** Original configured/display path. */
  displayPath: string
  /** Stable registry section/context name. */
  name: string
  placement: Placement
  disabled: boolean
  frame: boolean
  /** Whether the agent may rewrite this file through the prompt tools. */
  agentEditable: boolean
  /** True when discovered from a directory rather than declared explicitly. */
  discovered: boolean
}

/** Expand a leading `~` and resolve relative paths against a base directory. */
export function expandPath(input: string, base: string = process.cwd()): string {
  const trimmed = input.trim()
  if (trimmed === '~') return homedir()
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    return resolve(homedir(), trimmed.slice(2))
  }
  return resolve(base, trimmed)
}

/** Convert a glob-lite pattern (`*`, `?`, no brackets needed) to an anchored RegExp. */
export function patternToRegExp(pattern: string): RegExp {
  const escaped = pattern
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*/g, '.*')
    .replace(/\?/g, '.')
  return new RegExp(`^${escaped}$`)
}
