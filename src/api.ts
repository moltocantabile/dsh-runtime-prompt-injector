/**
 * Host HTTP API for the settings UI.
 *
 * One `prefix` webServer route serves JSON under `/runtime-prompt-injector/api`,
 * matching the reference external-plugin layout. All state changes flow through
 * the runtime config controller and the prompt file store, so a save is applied
 * immediately and reaches the next model step without a restart.
 *
 * @module dsh-runtime-prompt-injector/api
 */
import type { Context } from '@deepseek-ai/cordis'
import type { Config, Placement } from './config.ts'
import type { ConfigController } from './runtime-config.ts'
import type { SessionSwitches } from './session-state.ts'
import type { PromptFileStore } from './store.ts'
import { sourceView } from './tools.ts'

export const API_PREFIX = '/runtime-prompt-injector/api'

const PLACEMENTS: readonly Placement[] = ['prefix', 'suffix', 'context']

interface ApiDeps {
  controller: ConfigController
  store: PromptFileStore
  sessions: SessionSwitches
}

interface IncomingLike {
  method?: string
  url?: string
}
interface ServerResponseLike {
  writeHead(code: number, headers?: Record<string, string>): void
  end(body?: string): void
}
interface WebServerLike {
  register(route: { kind: 'prefix'; path: string; handler: (req: IncomingLike, res: ServerResponseLike) => void }): () => void
}

async function readBody(req: IncomingLike): Promise<string> {
  const chunks: Buffer[] = []
  // The host IncomingMessage is an async iterable of Buffers/string chunks.
  for await (const chunk of req as unknown as AsyncIterable<Buffer | string>) {
    chunks.push(Buffer.from(chunk))
  }
  return Buffer.concat(chunks).toString('utf8')
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((entry) => typeof entry === 'string')
}

/** Light structural validation; resolveConfig still applies defaults and coercion. */
export function validateConfigPayload(input: unknown): Partial<Config> | string {
  if (input === null || typeof input !== 'object') return 'payload must be a JSON object'
  const candidate = input as Record<string, unknown>
  const out: Record<string, unknown> = {}

  if (candidate.enabled !== undefined) {
    if (typeof candidate.enabled !== 'boolean') return 'enabled must be boolean'
    out.enabled = candidate.enabled
  }

  if (candidate.sources !== undefined) {
    if (!Array.isArray(candidate.sources)) return 'sources must be an array'
    for (const entry of candidate.sources) {
      if (entry === null || typeof entry !== 'object' || typeof (entry as { path?: unknown }).path !== 'string') {
        return 'each source needs a string "path"'
      }
    }
    out.sources = candidate.sources
  }
  if (candidate.discoverDirs !== undefined) {
    if (!isStringArray(candidate.discoverDirs)) return 'discoverDirs must be an array of strings'
    out.discoverDirs = candidate.discoverDirs
  }
  if (candidate.overrides !== undefined) {
    if (!Array.isArray(candidate.overrides)) return 'overrides must be an array'
    for (const entry of candidate.overrides) {
      if (entry === null || typeof entry !== 'object' || typeof (entry as { path?: unknown }).path !== 'string') {
        return 'each override needs a string "path"'
      }
      const placement = (entry as { placement?: unknown }).placement
      if (placement !== undefined && !PLACEMENTS.includes(placement as Placement)) {
        return `override placement must be one of ${PLACEMENTS.join(', ')}`
      }
    }
    out.overrides = candidate.overrides
  }
  if (candidate.discoverPatterns !== undefined) {
    if (!isStringArray(candidate.discoverPatterns)) return 'discoverPatterns must be an array of strings'
    out.discoverPatterns = candidate.discoverPatterns
  }
  if (candidate.recursive !== undefined) {
    if (typeof candidate.recursive !== 'boolean') return 'recursive must be boolean'
    out.recursive = candidate.recursive
  }
  if (candidate.debounceMs !== undefined) {
    if (typeof candidate.debounceMs !== 'number' || candidate.debounceMs < 0) return 'debounceMs must be a non-negative number'
    out.debounceMs = candidate.debounceMs
  }
  if (candidate.maxBytes !== undefined) {
    if (typeof candidate.maxBytes !== 'number' || candidate.maxBytes < 1) return 'maxBytes must be a positive number'
    out.maxBytes = candidate.maxBytes
  }
  if (candidate.defaultPlacement !== undefined) {
    if (!PLACEMENTS.includes(candidate.defaultPlacement as Placement)) return `defaultPlacement must be one of ${PLACEMENTS.join(', ')}`
    out.defaultPlacement = candidate.defaultPlacement
  }
  if (candidate.registerTools !== undefined) {
    if (typeof candidate.registerTools !== 'boolean') return 'registerTools must be boolean'
    out.registerTools = candidate.registerTools
  }
  if (candidate.serveStatus !== undefined) {
    if (typeof candidate.serveStatus !== 'boolean') return 'serveStatus must be boolean'
    out.serveStatus = candidate.serveStatus
  }
  return out as Partial<Config>
}

/**
 * Register the JSON API route and return its disposer.
 *
 * The caller must already hold a context in which `webServer` is available
 * (`ctx.inject(['webServer'], …)`); reading the service once at plugin start
 * loses the route for good when the carrier is not up yet.
 */
export function registerApi(ctx: Context, deps: ApiDeps): () => void {
  const webServer = ctx.get('webServer') as WebServerLike | undefined
  if (webServer === undefined) return () => {}
  const { controller, store, sessions } = deps

  const send = (res: ServerResponseLike, code: number, obj: unknown): void => {
    res.writeHead(code, { 'content-type': 'application/json; charset=utf-8' })
    res.end(JSON.stringify(obj))
  }

  return webServer.register({
        kind: 'prefix',
        path: API_PREFIX,
        handler: async (req, res) => {
          try {
            const url = new URL(req.url ?? '/', 'http://localhost')
            const path = url.pathname.replace(new RegExp(`^${API_PREFIX}`), '') || '/'

            // `serveStatus` gates the telemetry endpoints only. The route itself
            // must stay mounted: disabling it from the settings page would also
            // disable the API that can turn it back on (a self-lock).
            const statusEndpoints = path === '/status' || path === '/session'
            if (!controller.current().serveStatus && statusEndpoints) {
              return send(res, 404, { ok: false, error: 'status API disabled in settings' })
            }

            if (req.method === 'GET' && path === '/config') {
              return send(res, 200, { ok: true, config: controller.current(), configPath: controller.configPath() })
            }

            if (req.method === 'GET' && path === '/status') {
              return send(res, 200, {
                ok: true,
                plugin: 'dsh-runtime-prompt-injector',
                generatedAt: new Date().toISOString(),
                sources: store.list().map(sourceView),
              })
            }

            if (req.method === 'POST' && path === '/config') {
              let payload: unknown
              try {
                payload = JSON.parse((await readBody(req)) || '{}')
              } catch {
                return send(res, 400, { ok: false, error: 'invalid JSON body' })
              }
              const validation = validateConfigPayload(payload)
              if (typeof validation === 'string') return send(res, 400, { ok: false, error: validation })
              const applied = controller.save(validation)
              return send(res, 200, { ok: true, config: applied, configPath: controller.configPath() })
            }

            if (req.method === 'POST' && path === '/reload') {
              const body = JSON.parse((await readBody(req)) || '{}') as { path?: string }
              if (typeof body.path === 'string' && body.path.trim().length > 0) {
                store.reload(body.path)
              } else {
                store.rescan()
                for (const state of store.list()) store.reload(state.source.absolutePath)
              }
              return send(res, 200, { ok: true, sources: store.list().map(sourceView) })
            }

            // Per-session switch used by the composer toggle.
            if (req.method === 'GET' && path === '/session') {
              const sessionId = url.searchParams.get('id') ?? ''
              return send(res, 200, {
                ok: true,
                sessionId,
                enabled: sessionId.length === 0 ? true : sessions.isEnabled(sessionId),
                globalEnabled: controller.current().enabled,
              })
            }

            if (req.method === 'POST' && path === '/session') {
              let body: { sessionId?: unknown; enabled?: unknown }
              try {
                body = JSON.parse((await readBody(req)) || '{}') as typeof body
              } catch {
                return send(res, 400, { ok: false, error: 'invalid JSON body' })
              }
              const sessionId = typeof body.sessionId === 'string' ? body.sessionId.trim() : ''
              if (sessionId.length === 0) return send(res, 400, { ok: false, error: 'sessionId is required' })
              if (typeof body.enabled !== 'boolean') return send(res, 400, { ok: false, error: 'enabled must be boolean' })
              sessions.setEnabled(sessionId, body.enabled)
              return send(res, 200, {
                ok: true,
                sessionId,
                enabled: sessions.isEnabled(sessionId),
                globalEnabled: controller.current().enabled,
              })
            }

            return send(res, 404, { ok: false, error: `not found: ${path}` })
          } catch (error) {
            return send(res, 500, { ok: false, error: error instanceof Error ? error.message : String(error) })
          }
        },
  })
}
