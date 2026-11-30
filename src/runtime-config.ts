/**
 * Runtime configuration controller.
 *
 * The plugin's loader-row `config` (from `cordis.patch.yml`) is not writable at
 * runtime: the official `configEditor` service is the supported way to persist
 * row config, but it is an optional, sometimes-disabled service, and an injected
 * plugin has no profile row to edit. To make the config UI work identically for
 * injected and installed bundles, configuration is additionally persisted to a
 * sidecar JSON under the harness home, mirroring the proven state-file pattern
 * used by other external plugins.
 *
 * The sidecar is the runtime authority once present: it is read at startup,
 * watched for external edits, and written atomically by the settings API. The
 * loader-row config seeds defaults when no sidecar exists yet.
 *
 * @module dsh-runtime-prompt-injector/runtime-config
 */
import { existsSync, mkdirSync, readFileSync, renameSync, watch, writeFileSync, type FSWatcher } from 'node:fs'
import { dirname, join } from 'node:path'
import { homedir } from 'node:os'
import { resolveConfig, type Config } from './config.ts'

const STATE_DIR_NAME = 'runtime-prompt-injector'
const CONFIG_FILE_NAME = 'config.json'
const DEBOUNCE_MS = 120

/** Directory that holds the sidecar config and any plugin state. */
export function defaultStateDir(): string {
  return join(process.env.DSH_HOME || join(homedir(), '.dsh'), STATE_DIR_NAME)
}

export interface ConfigController {
  /** Absolute path of the sidecar config file. */
  configPath(): string
  /** The effective, fully-normalized config in effect right now. */
  current(): Config
  /** Validate, persist, and apply a partial or full config replacement. */
  save(next: Partial<Config>): Config
  /** Subscribe to config changes from the API or an external file edit. */
  onChange(fn: (config: Config) => void): () => void
  dispose(): void
}

export function createConfigController(options: {
  stateDir?: string
  base?: Partial<Config>
  logger?: { warn?(msg: string, ...args: unknown[]): void }
} = {}): ConfigController {
  const stateDir = options.stateDir ?? defaultStateDir()
  const configPath = join(stateDir, CONFIG_FILE_NAME)
  const listeners = new Set<(config: Config) => void>()
  let watcher: FSWatcher | null = null
  let debounce: NodeJS.Timeout | null = null
  let lastSerialized = ''

  const base = resolveConfig(options.base)
  const readSidecar = (): Partial<Config> | undefined => {
    try {
      if (!existsSync(configPath)) return undefined
      const parsed = JSON.parse(readFileSync(configPath, 'utf8')) as Partial<Config>
      return parsed && typeof parsed === 'object' ? parsed : undefined
    } catch (error) {
      options.logger?.warn?.('runtime-prompt-injector: ignoring invalid sidecar config: %o', error)
      return undefined
    }
  }

  const derive = (): Config => resolveConfig({ ...base, ...(readSidecar() ?? {}) })
  let current = derive()
  lastSerialized = JSON.stringify(current)

  const emit = (next: Config): void => {
    const serialized = JSON.stringify(next)
    if (serialized === lastSerialized) return
    lastSerialized = serialized
    current = next
    for (const fn of listeners) {
      try {
        fn(next)
      } catch (error) {
        options.logger?.warn?.('runtime-prompt-injector: config listener failed: %o', error)
      }
    }
  }

  const reloadFromDisk = (): void => {
    emit(derive())
  }

  const startWatcher = (): void => {
    try {
      watcher = watch(stateDir, (_event, filename) => {
        if (filename && filename.toString() !== CONFIG_FILE_NAME) return
        if (debounce !== null) clearTimeout(debounce)
        debounce = setTimeout(() => {
          debounce = null
          reloadFromDisk()
        }, DEBOUNCE_MS)
      })
      watcher.on('error', () => {
        watcher = null
      })
    } catch {
      // The state directory may not exist until the first save; writes still work.
    }
  }
  startWatcher()

  return {
    configPath: () => configPath,
    current: () => current,
    save(next: Partial<Config>): Config {
      const normalized = resolveConfig({ ...base, ...(next ?? {}) })
      mkdirSync(stateDir, { recursive: true })
      const tmp = join(stateDir, `.${CONFIG_FILE_NAME}.tmp-${process.pid}-${Date.now()}`)
      writeFileSync(tmp, JSON.stringify(normalized, null, 2) + '\n', 'utf8')
      renameSync(tmp, configPath)
      // The directory watcher also fires, but apply deterministically now so the
      // API responds against the already-applied config.
      emit(normalized)
      if (watcher === null && existsSync(stateDir)) startWatcher()
      return normalized
    },
    onChange(fn) {
      listeners.add(fn)
      return () => listeners.delete(fn)
    },
    dispose() {
      if (debounce !== null) clearTimeout(debounce)
      watcher?.close()
      watcher = null
      listeners.clear()
    },
  }
}
