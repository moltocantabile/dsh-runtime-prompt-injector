/**
 * Per-session injection switches.
 *
 * The master switch lives in the plugin config; this store holds the sparse set
 * of sessions that have injection turned *off* (the normal state is on, so only
 * exceptions are persisted). Session ids are the Agent ids the prompt assembly
 * carries in its context, so the provider can gate one conversation without
 * touching another.
 *
 * Persisted beside the config as `${stateDir}/sessions.json` and written
 * atomically, so a toggle survives plugin reloads and host restarts.
 *
 * @module dsh-runtime-prompt-injector/session-state
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

const FILE_NAME = 'sessions.json'

interface SessionFile {
  /** Session ids whose injection is disabled. */
  disabled: string[]
}

export interface SessionSwitches {
  /** Absolute path of the persisted session state. */
  statePath(): string
  /** Whether injection is enabled for this session (default true). */
  isEnabled(sessionId: string): boolean
  /** Persist and apply one session's switch. */
  setEnabled(sessionId: string, enabled: boolean): void
  /** Every session that is currently disabled. */
  disabledSessions(): string[]
}

export function createSessionSwitches(options: { stateDir: string }): SessionSwitches {
  const statePath = join(options.stateDir, FILE_NAME)
  const disabled = new Set<string>()

  const load = (): void => {
    try {
      if (!existsSync(statePath)) return
      const parsed = JSON.parse(readFileSync(statePath, 'utf8')) as Partial<SessionFile>
      if (Array.isArray(parsed.disabled)) {
        for (const id of parsed.disabled) {
          if (typeof id === 'string' && id.length > 0) disabled.add(id)
        }
      }
    } catch {
      // A malformed file must not disable injection everywhere: start from empty.
    }
  }
  load()

  const persist = (): void => {
    mkdirSync(dirname(statePath), { recursive: true })
    const payload: SessionFile = { disabled: [...disabled].sort() }
    const tmp = join(dirname(statePath), `.${FILE_NAME}.tmp-${process.pid}-${Date.now()}`)
    writeFileSync(tmp, JSON.stringify(payload, null, 2) + '\n', 'utf8')
    renameSync(tmp, statePath)
  }

  return {
    statePath: () => statePath,
    isEnabled: (sessionId) => !disabled.has(sessionId),
    setEnabled(sessionId, enabled) {
      if (enabled) disabled.delete(sessionId)
      else disabled.add(sessionId)
      persist()
    },
    disabledSessions: () => [...disabled],
  }
}
