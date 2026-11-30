/**
 * Runtime prompt injector for DeepSeek Harness.
 *
 * Generalizes the "load a SOUL.md" idea into a hot-reloading prompt injector:
 * it watches one or more Markdown/text files (SOUL.md being the conventional
 * default) and injects their current content into the prompt assembled before
 * every model step.
 *
 * Why hot reload needs no refresh command here: `systemPrompt.section()` /
 * `.context()` accept a function `text` provider, and the prompt registry
 * re-evaluates every such provider on each `assemble()` call — i.e. once per
 * model step. The file store invalidates its cache on `fs.watch` events and a
 * stat-poll fallback, so an edit lands in the very next round, in a continuing
 * session, with no restart and no `/new`. This differs from Hermes, whose
 * continuing sessions replay a stored system prompt verbatim and therefore
 * needed an explicit `sessions refresh-prompts` epoch.
 *
 * Configuration has two layers: the immutable loader-row config seeds defaults,
 * and a writable sidecar (managed by the settings UI) is the runtime authority.
 *
 * @module dsh-runtime-prompt-injector
 */
import type { Context } from '@deepseek-ai/cordis'
import { dirname } from 'node:path'
import { resolveConfig, type Config as InjectorConfig } from './config.ts'
import { PromptFileStore } from './store.ts'
import { registerTools } from './tools.ts'
import { createConfigController } from './runtime-config.ts'
import { createSessionSwitches } from './session-state.ts'
import { registerApi } from './api.ts'

export { Config, resolveConfig } from './config.ts'
export type { Config as InjectorConfig, PromptSourceConfig, Placement } from './config.ts'
export { createConfigController } from './runtime-config.ts'

/** Cordis plugin name used in loader diagnostics. */
export const name = 'dsh-runtime-prompt-injector'

/**
 * The prompt registry is the only hard dependency. `tools` and `webServer` are
 * optional: the injector stays active (file → prompt) even in profiles without
 * the control tools or an HTTP carrier, read through `ctx.get(...)`.
 */
export const inject = ['systemPrompt']

// Placement inside the canonical section ordering. Prefix sits right after the
// deployment persona prefix (order 0), before first-party tool guidance. Suffix
// sits just before the deployment persona suffix (10200). Context uses a fixed
// order inside the runtime-context band (which spans ~100–210).
const PREFIX_ORDER = 100
const SUFFIX_ORDER = 10_100
const CONTEXT_ORDER = 150

type AppContext = Context & {
  systemPrompt: NonNullable<Context['systemPrompt']>
}

export function apply(ctx: AppContext, rawConfig: InjectorConfig | undefined): void {
  // The loader row seeds defaults; the sidecar controller is the writable
  // runtime authority and emits whenever the settings API or an external edit
  // changes it.
  const controller = createConfigController({
    base: resolveConfig(rawConfig),
    logger: ctx.logger,
  })
  ctx.effect(() => () => controller.dispose(), 'runtime-prompt-injector:config-controller')

  const store = new PromptFileStore(controller.current())
  store.start()
  ctx.effect(() => () => store.dispose(), 'runtime-prompt-injector:store')

  // Per-session switches live beside the config; only exceptions are stored.
  const sessions = createSessionSwitches({ stateDir: dirname(controller.configPath()) })

  /**
   * Provider text for one source. Re-evaluated on every assembly (each model
   * step), and honours both switches: the master `enabled` config flag, and the
   * per-session switch carried by the assembly's Agent identity.
   */
  const providerText = (absolutePath: string) => (context: unknown): string => {
    if (!controller.current().enabled) return ''
    const agent = (context as { agent?: { id?: unknown } } | undefined)?.agent
    if (agent?.id !== undefined && !sessions.isEnabled(String(agent.id))) return ''
    return store.get(absolutePath)?.text ?? ''
  }

  // One function-backed section/context per source, keyed by absolute path so a
  // config swap never leaves a provider closure bound to a stale path (two
  // same-named files in different directories otherwise collided). The provider
  // closure reads the live store on every assembly.
  const registered = new Map<string, () => void>()

  const reconcileRegistrations = (): void => {
    // Master switch off: leave nothing registered, so the prompt carries no
    // (even empty) injected section at all.
    if (!controller.current().enabled) {
      for (const dispose of registered.values()) dispose()
      registered.clear()
      registrationSignatures.clear()
      return
    }

    const wanted = new Map<string, { kind: 'section' | 'context'; name: string; absolutePath: string }>()
    for (const state of store.list()) {
      wanted.set(state.source.absolutePath, {
        kind: state.source.placement === 'context' ? 'context' : 'section',
        name: state.source.name,
        absolutePath: state.source.absolutePath,
      })
    }

    // Dispose registrations whose source disappeared or changed kind/name.
    for (const [key, dispose] of registered) {
      if (!wanted.has(key)) {
        dispose()
        registered.delete(key)
        registrationSignatures.delete(key)
      }
    }

    for (const [absolutePath, target] of wanted) {
      const state = store.get(absolutePath)
      if (state === undefined) continue
      const { source } = state
      const key = absolutePath
      // Re-create when absent or when placement/name changed since registration.
      const signature = `${target.kind}::${target.name}`
      if (registrationSignatures.get(key) === signature && registered.has(key)) continue
      registered.get(key)?.()
      if (target.kind === 'context') {
        const dispose = ctx.systemPrompt.context({
          name: source.name,
          order: CONTEXT_ORDER,
          text: providerText(source.absolutePath),
          interpolate: false,
        })
        registered.set(key, dispose)
        registrationSignatures.set(key, signature)
        continue
      }
      const order = source.placement === 'suffix' ? SUFFIX_ORDER : PREFIX_ORDER
      const dispose = ctx.systemPrompt.section({
        name: source.name,
        order,
        text: providerText(source.absolutePath),
        // SOUL.md-style files are injected verbatim; never run {{…}} interpolation
        // against arbitrary file content, which could otherwise throw on braces.
        interpolate: false,
      })
      registered.set(key, dispose)
      registrationSignatures.set(key, signature)
    }
  }
  const registrationSignatures = new Map<string, string>()

  reconcileRegistrations()

  // A settings save or external sidecar edit swaps the store config and
  // reconciles section/context registrations immediately.
  ctx.effect(
    () => controller.onChange((next) => {
      store.updateConfig(next)
      reconcileRegistrations()
    }),
    'runtime-prompt-injector:config-change',
  )

  // Periodic sweep: stat-poll content freshness is handled inside `store.get()`
  // on every assembly; this interval additionally self-heals dropped watchers
  // and reconciles sources discovered after startup.
  const reconcileTimer = setInterval(() => {
    store.poll()
    reconcileRegistrations()
  }, Math.max(500, controller.current().debounceMs + 350))
  ctx.effect(() => () => clearInterval(reconcileTimer), 'runtime-prompt-injector:reconcile')

  if (controller.current().registerTools) {
    registerTools(ctx, store)
  }

  // JSON API consumed by the settings.section UI and the composer toggle.
  registerApi(ctx, { controller, store, sessions })

  ctx.logger?.info?.(
    `[${name}] watching ${store.list().length} prompt source(s); edits apply on the next model step`,
  )
}
