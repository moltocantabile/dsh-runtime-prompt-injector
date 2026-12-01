/**
 * Prompt file store: discovery, cached reads, and filesystem watching.
 *
 * The store never blocks a model step on the watcher: it keeps a small
 * content cache, invalidates entries on `fs.watch` events (debounced so an
 * editor's atomic save / multi-event storm collapses into one reload), and
 * falls back to a direct read when a path has no usable cache. Because the
 * `systemPrompt` section provider is re-evaluated before every model step,
 * a changed file is guaranteed to be visible on the next round.
 *
 * @module dsh-runtime-prompt-injector/store
 */
import {
  existsSync,
  readFileSync,
  readdirSync,
  statSync,
  watch,
  type Dirent,
  type FSWatcher,
} from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { createHash } from 'node:crypto'
import {
  Config,
  expandPath,
  patternToRegExp,
  type Config as InjectorConfig,
  type Placement,
  type PromptSourceConfig,
  type ResolvedSource,
} from './config.ts'

/** One source's current state, consumed by the section provider and the status route. */
export interface SourceState {
  source: ResolvedSource
  /** Whether the file currently exists on disk. */
  exists: boolean
  /** Current rendered payload (empty when missing/disabled). */
  text: string
  /** Raw file bytes currently cached, before truncation/framing. */
  rawBytes: number
  /** Bytes actually injected after the byte budget is applied. */
  injectedBytes: number
  /** True when the payload was truncated to fit `maxBytes`. */
  truncated: boolean
  /** Last successful read time (epoch ms), or null when never read. */
  readAt: number | null
  /** Last read/discovery error message, if any. */
  error: string | null
}

const SECTION_NAME_RE = /^[a-z0-9][a-z0-9:._-]*$/i

function sectionNameFor(filePath: string, explicit?: string): string {
  const base = explicit?.trim()
  if (base !== undefined && base.length > 0) {
    if (!SECTION_NAME_RE.test(base)) {
      throw new Error(`invalid prompt section name "${base}" (allowed: letters, digits, : . _ -)`)
    }
    return base.startsWith('runtime-injector:') ? base : `runtime-injector:${base}`
  }
  // The basename alone collides when two directories hold the same file name
  // (e.g. two SOUL.md files). A short path hash keeps every source's registry
  // name unique while staying stable across restarts and config re-applications.
  const hash = createHash('sha1').update(resolve(filePath)).digest('hex').slice(0, 8)
  return `runtime-injector:${basename(filePath).toLowerCase()}-${hash}`
}

/** UTF-8-safe head truncation that never cuts through a multi-byte code point. */
function truncateUtf8(value: string, maxBytes: number): { text: string; truncated: boolean } {
  const bytes = Buffer.from(value, 'utf8')
  if (bytes.length <= maxBytes) return { text: value, truncated: false }
  let end = maxBytes
  while (end > 0 && (bytes.readUInt8(end) & 0xc0) === 0x80) end -= 1
  const text = bytes.subarray(0, end).toString('utf8')
  return { text, truncated: true }
}

/** Match a file name against any of the glob-lite discovery patterns. */
function matchesAnyPattern(name: string, patterns: readonly string[]): boolean {
  return patterns.some((pattern) => patternToRegExp(pattern).test(name))
}

/** Recursively or shallowly collect files under a directory. */
function collectFiles(dir: string, recursive: boolean, out: string[] = []): string[] {
  let entries: Dirent[]
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch {
    return out
  }
  for (const entry of entries) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      if (recursive) collectFiles(full, true, out)
    } else if (entry.isFile()) {
      out.push(full)
    }
  }
  return out
}

export class PromptFileStore {
  private readonly watchers = new Map<string, FSWatcher>()
  private readonly states = new Map<string, SourceState>()
  /** Directory watchers that drive auto-discovery, keyed by absolute directory. */
  private readonly dirWatchers = new Map<string, FSWatcher>()
  private readonly debounceTimers = new Map<string, NodeJS.Timeout>()
  /** Last observed existence/mtime/size per file, the stat-poll freshness baseline. */
  private readonly signatures = new Map<string, { exists: boolean; mtimeMs: number; size: number }>()
  /**
   * Last stat check per file. Throttling must be per path: a single global
   * timestamp let one source consume the window, so in a multi-source setup the
   * rest were never re-checked.
   */
  private readonly lastChecked = new Map<string, number>()
  private disposed = false

  constructor(private config: InjectorConfig) {}

  /**
   * Swap the active config (from the settings API or an external sidecar edit),
   * reconcile all sources and their file watchers, and re-validate discovery
   * directories. Cached content is retained for paths that remain configured.
   */
  updateConfig(config: InjectorConfig): void {
    if (this.disposed) return
    this.config = config
    this.rescan()
    this.reconcileDirectoryWatchers()
  }

  /** Re-attach watchers for new discovery dirs and close ones no longer configured. */
  private reconcileDirectoryWatchers(): void {
    const wanted = new Set(this.config.discoverDirs.map((d) => expandPath(d)))
    for (const dir of [...this.dirWatchers.keys()]) {
      if (!wanted.has(dir)) {
        this.dirWatchers.get(dir)?.close()
        this.dirWatchers.delete(dir)
      }
    }
    for (const dir of wanted) this.watchDirectory(dir)
  }

  /** Minimum gap between two stat-poll sweeps; watcher events stay immediate. */
  private get pollIntervalMs(): number {
    return Math.max(200, this.config.debounceMs)
  }

  /** Snapshot of every source state in registration order, after a freshness sweep. */
  list(): SourceState[] {
    this.poll()
    return [...this.states.values()]
  }

  /** One source state by absolute path, re-checked against disk when stale. */
  get(absolutePath: string): SourceState | undefined {
    this.ensureFresh(absolutePath)
    return this.states.get(absolutePath)
  }

  /**
   * Throttled sweep over every source: re-stat each file, heal watchers whose
   * directory appeared after startup, and reconcile directory discovery. This
   * makes prompt correctness independent of `fs.watch` delivery, which can be
   * unavailable when the watched directory does not exist at plugin start.
   */
  poll(): void {
    if (this.disposed) return
    for (const absolutePath of this.states.keys()) this.ensureFresh(absolutePath, true)
    let discoveryChanged = false
    for (const rawDir of this.config.discoverDirs) {
      const dir = expandPath(rawDir)
      if (!this.dirWatchers.has(dir) && existsSync(dir)) {
        this.watchDirectory(dir)
        discoveryChanged = true
      }
    }
    if (discoveryChanged) this.rescan()
  }

  /**
   * Build the source list from explicit `sources` plus directory discovery,
   * start watching every distinct file and discovery directory, and read once.
   */
  start(): void {
    const resolved = this.resolveSources()
    const seen = new Set<string>()
    for (const source of resolved) {
      if (seen.has(source.absolutePath)) continue
      seen.add(source.absolutePath)
      this.states.set(source.absolutePath, this.blankState(source))
      this.watchFile(source.absolutePath)
      this.refresh(source.absolutePath)
    }
    this.reconcileDirectoryWatchers()
  }

  /** Re-run discovery and reconcile watchers/cache; used after config or tool-driven changes. */
  rescan(): void {
    if (this.disposed) return
    const resolved = this.resolveSources()
    const wanted = new Set(resolved.map((s) => s.absolutePath))

    // Drop sources that disappeared from configuration.
    for (const existing of this.states.keys()) {
      if (!wanted.has(existing)) {
        this.states.delete(existing)
        this.signatures.delete(existing)
        this.lastChecked.delete(existing)
        this.unwatchFile(existing)
      }
    }
    for (const source of resolved) {
      if (!this.states.has(source.absolutePath)) {
        this.states.set(source.absolutePath, this.blankState(source))
        this.watchFile(source.absolutePath)
      } else {
        // Keep the cached content but adopt config/identity changes.
        const prev = this.states.get(source.absolutePath)!
        this.states.set(source.absolutePath, { ...prev, source })
      }
      this.refresh(source.absolutePath)
    }
  }

  /** Force an immediate re-read of one file (used by the agent reload tool). */
  reload(absolutePath: string): SourceState | undefined {
    this.refresh(absolutePath, true)
    return this.states.get(absolutePath)
  }

  dispose(): void {
    this.disposed = true
    for (const timer of this.debounceTimers.values()) clearTimeout(timer)
    this.debounceTimers.clear()
    for (const watcher of this.watchers.values()) watcher.close()
    this.watchers.clear()
    for (const watcher of this.dirWatchers.values()) watcher.close()
    this.dirWatchers.clear()
    this.states.clear()
  }

  // ── internals ──────────────────────────────────────────────────────────

  private blankState(source: ResolvedSource): SourceState {
    return {
      source,
      exists: false,
      text: '',
      rawBytes: 0,
      injectedBytes: 0,
      truncated: false,
      readAt: null,
      error: null,
    }
  }

  private resolveSources(): ResolvedSource[] {
    const explicit = this.config.sources
      .filter((entry): entry is PromptSourceConfig =>
        entry !== null && typeof entry === 'object' && typeof entry.path === 'string' && entry.path.trim().length > 0)
      .map((entry) => {
        const absolutePath = expandPath(entry.path)
        return {
          absolutePath,
          displayPath: entry.path,
          name: sectionNameFor(absolutePath, entry.name),
          placement: (entry.placement ?? this.config.defaultPlacement) as Placement,
          disabled: entry.disabled ?? false,
          frame: entry.frame ?? false,
          agentEditable: entry.agentEditable ?? true,
          discovered: false,
        } satisfies ResolvedSource
      })

    // Per-file settings for discovered files, keyed by absolute path.
    const overrides = new Map((this.config.overrides ?? []).map((entry) => [expandPath(entry.path), entry]))

    const explicitPaths = new Set(explicit.map((s) => s.absolutePath))
    const discovered: ResolvedSource[] = []
    for (const rawDir of this.config.discoverDirs) {
      const dir = expandPath(rawDir)
      for (const file of collectFiles(dir, this.config.recursive)) {
        if (explicitPaths.has(file)) continue
        if (!matchesAnyPattern(basename(file), this.config.discoverPatterns)) continue
        const override = overrides.get(file)
        discovered.push({
          absolutePath: file,
          displayPath: file,
          name: sectionNameFor(file),
          placement: override?.placement ?? this.config.defaultPlacement,
          disabled: override?.disabled ?? false,
          frame: override?.frame ?? false,
          agentEditable: override?.agentEditable ?? true,
          discovered: true,
        })
      }
    }
    // De-duplicate discovered files by absolute path while preserving order.
    const deduped = new Map<string, ResolvedSource>()
    for (const source of [...explicit, ...discovered]) {
      if (!deduped.has(source.absolutePath)) deduped.set(source.absolutePath, source)
    }
    return [...deduped.values()]
  }

  private watchFile(absolutePath: string): void {
    if (this.watchers.has(absolutePath)) return
    try {
      const watcher = watch(dirname(absolutePath), (event, filename) => {
        if (filename && resolve(dirname(absolutePath), filename.toString()) === absolutePath) {
          this.scheduleRefresh(absolutePath)
        }
      })
      watcher.on('error', () => {
        // Drop a broken watcher; ensureFresh() re-attaches it on the next sweep.
        this.watchers.delete(absolutePath)
      })
      this.watchers.set(absolutePath, watcher)
    } catch {
      // The directory does not exist yet; ensureFresh() retries once it appears.
    }
  }

  /** Re-attach a watcher whose directory was missing at startup, best effort. */
  private healFileWatcher(absolutePath: string): void {
    if (this.watchers.has(absolutePath)) return
    if (existsSync(dirname(absolutePath))) this.watchFile(absolutePath)
  }

  private unwatchFile(absolutePath: string): void {
    this.watchers.get(absolutePath)?.close()
    this.watchers.delete(absolutePath)
    const timer = this.debounceTimers.get(absolutePath)
    if (timer !== undefined) {
      clearTimeout(timer)
      this.debounceTimers.delete(absolutePath)
    }
  }

  private watchDirectory(dir: string): void {
    if (this.dirWatchers.has(dir)) return
    try {
      const watcher = watch(dir, () => this.scheduleRescan())
      watcher.on('error', () => {})
      this.dirWatchers.set(dir, watcher)
    } catch {
      // A not-yet-created discovery directory is fine.
    }
  }

  private scheduleRefresh(absolutePath: string): void {
    const existing = this.debounceTimers.get(absolutePath)
    if (existing !== undefined) clearTimeout(existing)
    const timer = setTimeout(() => {
      this.debounceTimers.delete(absolutePath)
      this.refresh(absolutePath)
    }, Math.max(0, this.config.debounceMs))
    this.debounceTimers.set(absolutePath, timer)
  }

  private rescanTimer: NodeJS.Timeout | null = null
  private scheduleRescan(): void {
    if (this.rescanTimer !== null) clearTimeout(this.rescanTimer)
    this.rescanTimer = setTimeout(() => {
      this.rescanTimer = null
      this.rescan()
    }, Math.max(0, this.config.debounceMs))
  }

  private currentSignature(absolutePath: string): { exists: boolean; mtimeMs: number; size: number } {
    try {
      const st = statSync(absolutePath)
      if (!st.isFile()) return { exists: false, mtimeMs: 0, size: 0 }
      return { exists: true, mtimeMs: st.mtimeMs, size: st.size }
    } catch {
      return { exists: false, mtimeMs: 0, size: 0 }
    }
  }

  /**
   * Re-stat one source and reload only when its existence/mtime/size changed,
   * throttled by `pollIntervalMs`. Also self-heals a missing watcher. This is
   * the watcher-independent freshness boundary invoked from the section
   * provider on every model step.
   */
  private ensureFresh(absolutePath: string, force = false): void {
    if (this.disposed || !this.states.has(absolutePath)) return
    this.healFileWatcher(absolutePath)
    const now = Date.now()
    const last = this.lastChecked.get(absolutePath) ?? 0
    if (!force && now - last < this.pollIntervalMs) return
    this.lastChecked.set(absolutePath, now)
    const signature = this.currentSignature(absolutePath)
    const previous = this.signatures.get(absolutePath)
    if (previous === undefined
      || previous.exists !== signature.exists
      || previous.mtimeMs !== signature.mtimeMs
      || previous.size !== signature.size) {
      this.refresh(absolutePath)
    }
  }

  private refresh(absolutePath: string, immediate = false): void {
    if (this.disposed) return
    const state = this.states.get(absolutePath)
    if (state === undefined) return
    if (!immediate) {
      // Watcher-driven refreshes are already debounced by the caller.
    }
    const next: SourceState = { ...state, error: null }
    try {
      if (!existsSync(absolutePath) || !statSync(absolutePath).isFile()) {
        next.exists = false
        next.text = ''
        next.rawBytes = 0
        next.injectedBytes = 0
        next.truncated = false
        this.signatures.set(absolutePath, { exists: false, mtimeMs: 0, size: 0 })
      } else {
        const st = statSync(absolutePath)
        const raw = readFileSync(absolutePath, 'utf8')
        const rawBytes = Buffer.byteLength(raw, 'utf8')
        const { text: budgeted, truncated } = truncateUtf8(raw, this.config.maxBytes)
        next.exists = true
        next.rawBytes = rawBytes
        next.truncated = truncated
        next.text = state.source.frame ? this.frame(state.source, budgeted, truncated, rawBytes) : budgeted
        next.injectedBytes = Buffer.byteLength(next.text, 'utf8')
        next.readAt = Date.now()
        this.signatures.set(absolutePath, { exists: true, mtimeMs: st.mtimeMs, size: st.size })
      }
    } catch (error) {
      next.error = error instanceof Error ? error.message : String(error)
      next.text = ''
    }
    this.states.set(absolutePath, next)
  }

  private frame(source: ResolvedSource, body: string, truncated: boolean, rawBytes: number): string {
    const notice = truncated
      ? `\n\n[...truncated: kept ${this.config.maxBytes} of ${rawBytes} bytes]`
      : ''
    return `Runtime prompt from: ${source.displayPath}\n\n${body}${notice}`
  }
}

export { Config }
