/**
 * Runtime prompt injector — settings.section configuration page.
 *
 * Visual language matches the reference design in ~/dsh-routing-suite: platform
 * seed primitives (Button/Input/Tag/StateDot/Switch) plus scoped CSS keyed off
 * the host's `--dsw-alias-*` tokens, with a deduplicated <style> guard. The page
 * is a real Settings entry (settings.section slot), not a conversation tab.
 *
 * Persistence goes through the Host prefix API (`/runtime-prompt-injector/api`),
 * which writes the sidecar config and hot-applies it; file edits then reach the
 * next model step. All save/error/empty states are rendered explicitly.
 */
import { createElement, useCallback, useEffect, useMemo, useState, type JSX } from 'react'
import type { SlotsService } from '@deepseek-ai/dsh-client-ui-slots'
import {
  Button,
  IconPlusOutlineRegular,
  IconRefreshOutlineRegular,
  IconSaveOutlineRegular,
  IconTrashOutlineRegular,
  IconWarningOutlineRegular,
  Input,
  StateDot,
  Switch,
  Tag,
} from '@deepseek-ai/dsh-client-ui-primitives'

const PLUGIN_ID = '@dsh-external/dsh-runtime-prompt-injector'
const API = '/runtime-prompt-injector/api'
const PLACEMENTS = ['prefix', 'suffix', 'context'] as const
type Placement = (typeof PLACEMENTS)[number]

interface SourceConfig {
  path: string
  name?: string
  placement?: Placement
  disabled?: boolean
  frame?: boolean
  agentEditable?: boolean
}
/** Per-file settings for an auto-discovered file (path is fixed by discovery). */
interface SourceOverride {
  path: string
  placement?: Placement
  disabled?: boolean
  frame?: boolean
  agentEditable?: boolean
}
interface PluginConfig {
  enabled: boolean
  sources: SourceConfig[]
  discoverPatterns: string[]
  discoverDirs: string[]
  overrides: SourceOverride[]
  recursive: boolean
  debounceMs: number
  maxBytes: number
  defaultPlacement: Placement
  registerTools: boolean
  serveStatus: boolean
}
interface SourceStatus {
  name: string
  path: string
  absolutePath: string
  placement: Placement
  enabled: boolean
  discovered: boolean
  framed: boolean
  editable: boolean
  exists: boolean
  rawBytes: number
  injectedBytes: number
  truncated: boolean
  readAt: number | null
  error: string | null
  preview: string
}
type ConfigResp = { ok: boolean; config: PluginConfig; configPath?: string; error?: string }
type StatusResp = { ok: boolean; sources: SourceStatus[]; error?: string }
/** Per-session switch state returned by the host. */
interface SessionState { enabled: boolean; globalEnabled: boolean }
type Note = { text: string; isErr: boolean } | null

type ClientContext = { slots: SlotsService }
export const inject = ['slots']

/** Mirrors the reference's token set and class-scoping convention (rpi_ prefix). */
const CSS = `
.rpi_section{display:flex;flex-direction:column;gap:14px;max-width:760px;color:var(--dsw-alias-label-primary);font-family:var(--dsw-font-family);font-size:13px;line-height:20px}
.rpi_heading{margin:0;font-size:18px;font-weight:600;line-height:26px}
.rpi_intro{margin:0;color:var(--dsw-alias-label-tertiary);font-size:13px;line-height:20px}
.rpi_statusRow{display:flex;align-items:center;gap:8px;margin:0;color:var(--dsw-alias-label-tertiary);font-size:12px;line-height:18px}
.rpi_statusText{display:inline-flex;align-items:center;gap:6px;min-width:0}
.rpi_grow{flex:1;min-width:0}
.rpi_card{display:flex;flex-direction:column;gap:10px;min-width:0;padding:14px;border:.5px solid var(--dsw-alias-settings-card-stroke);border-radius:var(--dsw-radius-xl);background:var(--dsw-alias-settings-card-fill)}
.rpi_cardTitle{font-size:14px;font-weight:600;line-height:20px;margin:0}
.rpi_cardSubTitle{margin:4px 0 0;font-size:13px;font-weight:600;line-height:20px;color:var(--dsw-alias-label-secondary)}
.rpi_grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:10px 14px}
.rpi_field{display:flex;flex-direction:column;gap:5px;min-width:0}
.rpi_fieldFull{grid-column:1 / -1}
.rpi_label{font-size:12px;font-weight:500;color:var(--dsw-alias-label-secondary);line-height:18px}
.rpi_hint{font-size:11px;line-height:16px;color:var(--dsw-alias-label-tertiary);min-width:0;overflow-wrap:anywhere}
.rpi_input,.rpi_select,.rpi_textarea{width:100%;box-sizing:border-box;border:.5px solid var(--dsw-alias-settings-card-stroke);border-radius:var(--dsw-radius-md);background:var(--dsw-alias-bg-module-platform);color:var(--dsw-alias-label-primary);font-family:inherit;font-size:13px;line-height:18px;padding:6px 9px;outline:none}
.rpi_select{appearance:auto;cursor:pointer}
.rpi_textarea{min-height:74px;resize:vertical;font-family:var(--ds-font-family-code,var(--dsw-font-family));line-height:17px}
.rpi_input:focus,.rpi_select:focus,.rpi_textarea:focus{border-color:var(--dsw-alias-interactive-stroke-brand)}
.rpi_switchRow{display:flex;align-items:center;justify-content:space-between;gap:10px;padding:7px 0;min-width:0;flex-wrap:wrap;border-bottom:.5px solid var(--dsw-alias-settings-card-stroke)}
.rpi_switchRow:last-child{border-bottom:none}
.rpi_switchText{display:flex;flex-direction:column;gap:1px;min-width:0}
.rpi_list{list-style:none;margin:0;padding:0;display:flex;flex-direction:column;gap:8px}
.rpi_source{display:flex;flex-direction:column;gap:8px;padding:11px 12px;border:.5px solid var(--dsw-alias-settings-card-stroke);border-radius:var(--dsw-radius-lg);background:var(--dsw-alias-bg-module-platform)}
.rpi_sourceHead{display:flex;align-items:center;gap:8px;min-width:0}
.rpi_sourceIdx{font-size:12px;color:var(--dsw-alias-label-tertiary);font-family:var(--ds-font-family-code,var(--dsw-font-family))}
.rpi_sourceGrid{display:grid;grid-template-columns:minmax(0,1fr) 132px;gap:8px}
.rpi_sourcePath{min-width:0}
.rpi_options{grid-column:1 / -1}
.rpi_switchRow > .rpi_hint{flex:1;min-width:0}
.rpi_switchRow > .rpi_switchText{flex:1;min-width:0}
.rpi_chipRow{display:flex;align-items:center;gap:6px;flex-wrap:wrap}
.rpi_actions{display:flex;align-items:center;gap:8px}
.rpi_danger{color:var(--dsw-alias-state-error-primary)}
.rpi_danger:hover{background:var(--dsw-alias-interactive-bg-hover-danger)}
.rpi_empty{margin:0;padding:12px 0;color:var(--dsw-alias-label-tertiary);font-size:13px}
.rpi_note{margin:0;padding:8px 10px;border-radius:var(--dsw-radius-lg);background:var(--dsw-alias-bg-module-platform);font-size:12px;line-height:18px;white-space:pre-wrap;word-break:break-word}
.rpi_noteError{color:var(--dsw-alias-state-error-primary);background:color-mix(in srgb,var(--dsw-alias-state-error-primary) 8%,transparent)}
.rpi_noteOk{color:var(--dsw-alias-state-success-primary);background:color-mix(in srgb,var(--dsw-alias-state-success-primary) 8%,transparent)}
.rpi_path{font-family:var(--ds-font-family-code,var(--dsw-font-family));font-size:12px;color:var(--dsw-alias-label-secondary);background:var(--dsw-alias-bg-module-platform);border-radius:var(--dsw-radius-sm);padding:1px 6px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.rpi_live{display:flex;flex-direction:column;gap:6px}
.rpi_liveRow{display:flex;align-items:center;gap:8px;font-size:12px;min-width:0}
.rpi_livePath{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-family:var(--ds-font-family-code,var(--dsw-font-family))}
.rpi_footer{display:flex;align-items:center;gap:10px;flex-wrap:wrap}
.rpi_pill{display:inline-flex;align-items:center;gap:5px;height:28px;padding:0 9px;border-radius:999px;border:.5px solid transparent;background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-tertiary);font:inherit;font-size:13px;line-height:18px;cursor:pointer}
.rpi_pill:hover{background:var(--dsw-alias-bg-layer-3);color:var(--dsw-alias-label-secondary)}
.rpi_pill[data-off="true"]{opacity:.62;cursor:default}
.rpi_pillDot{width:6px;height:6px;border-radius:999px;background:var(--dsw-alias-state-success-primary);flex:none}
.rpi_pillDot[data-off="true"]{background:var(--dsw-alias-label-tertiary)}
`
const CSS_TAG_ID = `${PLUGIN_ID}/styles.css`

/**
 * Install this plugin's scoped CSS once per page.
 *
 * Called from `apply()` — not from a component effect — because the composer
 * pill mounts whether or not the Settings page was ever opened; relying on the
 * page's effect left the button unstyled until Settings had been visited.
 * A tag that already exists is refreshed in place, so a hot-reloaded bundle
 * never keeps stale rules.
 */
function ensureStyles(): void {
  if (typeof document === 'undefined') return
  const selector = `style[data-plugin-css=${JSON.stringify(CSS_TAG_ID)}]`
  const existing = document.querySelector(selector)
  if (existing !== null) {
    if (existing.textContent !== CSS) existing.textContent = CSS
    return
  }
  const tag = document.createElement('style')
  tag.dataset.plugin = PLUGIN_ID
  tag.dataset.pluginCss = CSS_TAG_ID
  tag.textContent = CSS
  document.head.appendChild(tag)
}

function fetchJson(path: string, init?: RequestInit): Promise<any> {
  return fetch(API + path, { headers: { 'content-type': 'application/json' }, ...init }).then((r) => r.json())
}

const blankSource = (): SourceConfig => ({ path: '', placement: 'prefix', disabled: false, frame: false, agentEditable: true })

function cloneConfig(config: PluginConfig): PluginConfig {
  return {
    ...config,
    sources: config.sources.map((s) => ({ ...s })),
    discoverPatterns: [...config.discoverPatterns],
    discoverDirs: [...config.discoverDirs],
    overrides: (config.overrides ?? []).map((o) => ({ ...o })),
  }
}

/** Effective per-file settings of a discovered file, override first. */
function effectiveOverride(
  overrides: SourceOverride[],
  item: SourceStatus,
): Required<Pick<SourceOverride, 'placement' | 'disabled' | 'frame' | 'agentEditable'>> {
  const override = overrides.find((o) => o.path === item.absolutePath)
  return {
    placement: override?.placement ?? item.placement,
    disabled: override?.disabled ?? !item.enabled,
    frame: override?.frame ?? item.framed,
    agentEditable: override?.agentEditable ?? item.editable,
  }
}

function patternsToText(patterns: string[]): string {
  return patterns.join(', ')
}
function textToPatterns(text: string): string[] {
  return text.split(/[,\n]/).map((s) => s.trim()).filter(Boolean)
}
function dirsToText(dirs: string[]): string {
  return dirs.join('\n')
}
function textToDirs(text: string): string[] {
  return text.split('\n').map((s) => s.trim()).filter(Boolean)
}

function ConfigPanel(): JSX.Element {
  const [config, setConfig] = useState<PluginConfig | null>(null)
  const [draft, setDraft] = useState<PluginConfig | null>(null)
  const [status, setStatus] = useState<SourceStatus[]>([])
  const [note, setNote] = useState<Note>(null)
  const [busy, setBusy] = useState(false)
  const [configPath, setConfigPath] = useState('')

  useEffect(() => {
    ensureStyles()
  }, [])

  const say = useCallback((text: string, isErr = false): void => {
    setNote(text ? { text, isErr } : null)
  }, [])

  /**
   * Load config + status, retrying a few times with backoff.
   *
   * The Host may still be registering its route during a reload; a single
   * failure used to leave the page stuck on "load failed" until the user
   * reopened Settings.
   */
  const load = useCallback(function attemptLoad(attempt = 0): void {
    Promise.all([
      fetchJson('/config') as Promise<ConfigResp>,
      fetchJson('/status') as Promise<StatusResp>,
    ])
      .then(([cfg, st]) => {
        if (!cfg?.ok) return say(cfg?.error ?? 'failed to load config', true)
        setConfig(cfg.config)
        setDraft(cloneConfig(cfg.config))
        setConfigPath(cfg.configPath ?? '')
        setStatus(Array.isArray(st?.sources) ? st.sources : [])
        say('')
      })
      .catch((err) => {
        if (attempt < 4) {
          setTimeout(() => attemptLoad(attempt + 1), 600 * (attempt + 1))
          return
        }
        say('加载失败（主机接口暂不可用）: ' + String(err), true)
      })
  }, [say])

  useEffect(() => {
    load()
    const timer = setInterval(() => {
      fetchJson('/status')
        .then((st: StatusResp) => {
          if (st?.ok) setStatus(st.sources)
        })
        .catch(() => {})
    }, 2500)
    return () => clearInterval(timer)
  }, [load])

  const dirty = useMemo(() => {
    if (config === null || draft === null) return false
    return JSON.stringify(config) !== JSON.stringify(draft)
  }, [config, draft])

  if (draft === null || config === null) {
    return createElement(
      'div',
      { className: 'rpi_section' },
      createElement(
        'p',
        { className: 'rpi_statusRow' },
        createElement(StateDot, { state: 'ongoing' }),
        '正在加载运行时提示词注入配置…',
      ),
    )
  }

  const patch = (partial: Partial<PluginConfig>): void => setDraft({ ...draft, ...partial })
  const patchSource = (index: number, partial: Partial<SourceConfig>): void => {
    const sources = draft.sources.map((s, i) => (i === index ? { ...s, ...partial } : s))
    patch({ sources })
  }
  const addSource = (): void => patch({ sources: [...draft.sources, blankSource()] })
  const removeSource = (index: number): void => patch({ sources: draft.sources.filter((_, i) => i !== index) })

  /** Write one discovered file's effective settings into its override entry. */
  const patchOverride = (
    item: SourceStatus,
    partial: Partial<Omit<SourceOverride, 'path'>>,
  ): void => {
    const next: SourceOverride = { path: item.absolutePath, ...effectiveOverride(draft.overrides, item), ...partial }
    patch({ overrides: [...draft.overrides.filter((o) => o.path !== item.absolutePath), next] })
  }

  const save = (): void => {
    const invalid = draft.sources.find((s) => s.path.trim() === '')
    if (invalid) {
      say('每个启用的来源都需要一个文件路径；请删除或补全空白路径的来源。', true)
      return
    }
    setBusy(true)
    say('')
    fetchJson('/config', { method: 'POST', body: JSON.stringify(draft) })
      .then((resp: ConfigResp) => {
        if (!resp?.ok) return say(resp?.error ?? '保存失败', true)
        setConfig(cloneConfig(resp.config))
        setDraft(cloneConfig(resp.config))
        say('已保存并热应用：下一次模型调用即使用新配置。', false)
        return fetchJson('/status').then((st: StatusResp) => {
          if (st?.ok) setStatus(st.sources)
        })
      })
      .catch((err) => say('保存请求失败: ' + String(err), true))
      .finally(() => setBusy(false))
  }

  const reloadAll = (): void => {
    setBusy(true)
    fetchJson('/reload', { method: 'POST', body: JSON.stringify({}) })
      .then((st: StatusResp) => {
        if (st?.ok) {
          setStatus(st.sources)
          say('已强制重读全部来源。', false)
        } else {
          say(st?.error ?? '重读失败', true)
        }
      })
      .catch((err) => say('重读请求失败: ' + String(err), true))
      .finally(() => setBusy(false))
  }

  const dotState = note?.isErr ? 'error' : busy ? 'ongoing' : 'done'
  const statusByPath = new Map(status.map((s) => [s.absolutePath, s]))
  const discoveredItems = status.filter((s) => s.discovered)

  return createElement(
    'div',
    { className: 'rpi_section' },
    createElement('h2', { className: 'rpi_heading' }, '运行时提示词注入'),
    createElement(
      'p',
      { className: 'rpi_intro' },
      '把 SOUL.md 或任意 Markdown / 文本文件的当前内容注入每一轮系统提示词。保存即热应用，编辑文件后下一次模型调用立即生效，无需重启；文件内容按原文注入，不做变量插值。',
    ),
    createElement(
      'p',
      { className: 'rpi_statusRow', role: 'status' },
      createElement('span', { className: 'rpi_statusText' }, createElement(StateDot, { state: dotState }),
        busy ? '处理中…' : dirty ? '有未保存的修改' : '配置已同步'),
      createElement('span', { className: 'rpi_grow' }),
      createElement(Button, {
        variant: 'ghost',
        size: 'sm',
        icon: createElement(IconRefreshOutlineRegular, { size: 13 }),
        onClick: reloadAll,
        disabled: busy,
      }, '重读文件'),
    ),

    // ── Master switch ────────────────────────────────────────────────────
    createElement(
      'section',
      { className: 'rpi_card' },
      createElement(
        'div',
        { className: 'rpi_switchRow' },
        createElement(
          'span',
          { className: 'rpi_switchText' },
          createElement('span', { className: 'rpi_label' }, '启用注入'),
          createElement(
            'span',
            { className: 'rpi_hint' },
            draft.enabled
              ? '总开关。关闭后任何会话都不再注入；会话级开关在输入框左侧。'
              : '当前已全局关闭，所有会话都不注入。',
          ),
        ),
        createElement(Switch, {
          checked: draft.enabled,
          onChange: (checked: boolean) => patch({ enabled: checked }),
          'aria-label': '启用注入',
        }),
      ),
    ),

    // ── Sources ──────────────────────────────────────────────────────────
    createElement(
      'section',
      { className: 'rpi_card' },
      createElement('h3', { className: 'rpi_cardTitle' }, '注入来源'),
      draft.sources.length === 0
        ? createElement('p', { className: 'rpi_empty' }, '暂无显式来源；仍可通过下方发现目录自动加载文件。')
        : createElement(
            'ul',
            { className: 'rpi_list' },
            draft.sources.map((source, index) => {
              const live = statusByPath.get(
                // The host resolves ~/ and relative paths; best-effort match by raw path suffix.
                status.find((s) => s.path === source.path)?.absolutePath ?? source.path,
              )
              return createElement(
                'li',
                { className: 'rpi_source', key: `${source.path}-${index}` },
                createElement(
                  'div',
                  { className: 'rpi_sourceHead' },
                  createElement('span', { className: 'rpi_sourceIdx' }, `#${index + 1}`),
                  createElement(
                    'span',
                    { className: 'rpi_grow' },
                    live
                      ? createElement(Tag, { tone: !source.disabled && live.exists ? 'success' : 'neutral' },
                          !source.disabled && live.exists ? '生效中' : live.exists ? '已停用' : '文件缺失')
                      : createElement(Tag, { tone: 'neutral' }, source.disabled ? '已停用' : '待保存'),
                  ),
                  createElement(Button, {
                    variant: 'ghost',
                    size: 'sm',
                    className: 'rpi_danger',
                    icon: createElement(IconTrashOutlineRegular, { size: 13 }),
                    onClick: () => removeSource(index),
                    disabled: busy,
                    'aria-label': `删除来源 ${index + 1}`,
                  }, '删除'),
                ),
                createElement(
                  'div',
                  { className: 'rpi_sourceGrid' },
                  createElement(
                    'label',
                    { className: 'rpi_field rpi_sourcePath' },
                    createElement('span', { className: 'rpi_label' }, '文件路径（绝对路径、相对路径或 ~/ 展开）'),
                    createElement(Input, {
                      value: source.path,
                      placeholder: '~/.dsh/prompts/SOUL.md',
                      onChange: (e: { target: { value: string } }) => patchSource(index, { path: e.target.value }),
                      'aria-label': '来源文件路径',
                    }),
                  ),
                  createElement(
                    'label',
                    { className: 'rpi_field' },
                    createElement('span', { className: 'rpi_label' }, '注入位置'),
                    createElement(
                      'select',
                      {
                        className: 'rpi_select',
                        value: source.placement ?? draft.defaultPlacement,
                        onChange: (e: { target: { value: string } }) =>
                          patchSource(index, { placement: e.target.value as Placement }),
                      },
                      PLACEMENTS.map((p) => createElement('option', { key: p, value: p }, p)),
                    ),
                  ),
                  createElement(
                    'div',
                    { className: 'rpi_field rpi_options' },
                    createElement('span', { className: 'rpi_label' }, '选项'),
                    createElement(
                      'div',
                      { className: 'rpi_switchRow' },
                      createElement('span', { className: 'rpi_hint' }, '停用（保留配置但不注入）'),
                      createElement(Switch, {
                        checked: source.disabled === true,
                        onChange: (checked: boolean) => patchSource(index, { disabled: checked }),
                        'aria-label': '停用此来源',
                      }),
                    ),
                    createElement(
                      'div',
                      { className: 'rpi_switchRow' },
                      createElement('span', { className: 'rpi_hint' }, '加文件来源标注框'),
                      createElement(Switch, {
                        checked: source.frame === true,
                        onChange: (checked: boolean) => patchSource(index, { frame: checked }),
                        'aria-label': '为来源加标注框',
                      }),
                    ),
                    createElement(
                      'div',
                      { className: 'rpi_switchRow' },
                      createElement('span', { className: 'rpi_hint' }, '允许代理编辑（prompt_inject_edit）'),
                      createElement(Switch, {
                        checked: source.agentEditable !== false,
                        onChange: (checked: boolean) => patchSource(index, { agentEditable: checked }),
                        'aria-label': '允许代理编辑此来源',
                      }),
                    ),
                  ),
                ),
                live?.error
                  ? createElement(
                      'p',
                      { className: 'rpi_note rpi_noteError' },
                      createElement(IconWarningOutlineRegular, { size: 13 }),
                      ' ' + live.error,
                    )
                  : null,
              )
            }),
          ),
      createElement(Button, {
        variant: 'ghost',
        size: 'sm',
        icon: createElement(IconPlusOutlineRegular, { size: 13 }),
        onClick: addSource,
        disabled: busy,
      }, '添加来源'),
    ),

    // ── Discovery ─────────────────────────────────────────────────────────
    createElement(
      'section',
      { className: 'rpi_card' },
      createElement('h3', { className: 'rpi_cardTitle' }, '自动发现'),
      createElement(
        'div',
        { className: 'rpi_grid' },
        createElement(
          'label',
          { className: 'rpi_field rpi_fieldFull' },
          createElement('span', { className: 'rpi_label' }, '发现目录（每行一个）'),
          createElement('textarea', {
            className: 'rpi_textarea',
            value: dirsToText(draft.discoverDirs),
            placeholder: '~/.dsh/prompts',
            onChange: (e: { target: { value: string } }) => patch({ discoverDirs: textToDirs(e.target.value) }),
          }),
          createElement('span', { className: 'rpi_hint' }, '拖入这些目录且匹配文件名模式的新文件会被自动注入。'),
        ),
        createElement(
          'label',
          { className: 'rpi_field rpi_fieldFull' },
          createElement('span', { className: 'rpi_label' }, '文件名模式（逗号或换行分隔，支持 * 与 ?）'),
          createElement('textarea', {
            className: 'rpi_textarea',
            value: patternsToText(draft.discoverPatterns),
            placeholder: '*.md, *.markdown, *.txt',
            onChange: (e: { target: { value: string } }) => patch({ discoverPatterns: textToPatterns(e.target.value) }),
          }),
        ),
        createElement(
          'div',
          { className: 'rpi_switchRow' },
          createElement(
            'span',
            { className: 'rpi_switchText' },
            createElement('span', { className: 'rpi_label' }, '递归子目录'),
            createElement('span', { className: 'rpi_hint' }, '关闭时只扫描发现目录的第一层。'),
          ),
          createElement(Switch, {
            checked: draft.recursive,
            onChange: (checked: boolean) => patch({ recursive: checked }),
            'aria-label': '递归扫描子目录',
          }),
        ),
      ),
      createElement('h4', { className: 'rpi_cardSubTitle' }, `已发现 ${discoveredItems.length} 个文件`),
      discoveredItems.length === 0
        ? createElement('p', { className: 'rpi_empty' }, '发现目录中还没有匹配的文件；拖入文件后会自动出现在这里，并与手动添加的来源一样可配置。')
        : createElement(
            'ul',
            { className: 'rpi_list' },
            discoveredItems.map((item) => {
              const eff = effectiveOverride(draft.overrides, item)
              return createElement(
                'li',
                { className: 'rpi_source', key: item.absolutePath },
                createElement(
                  'div',
                  { className: 'rpi_sourceHead' },
                  createElement(
                    'span',
                    { className: 'rpi_grow' },
                    createElement(
                      Tag,
                      { tone: !eff.disabled && item.exists ? 'success' : 'neutral' },
                      !item.exists ? '文件缺失' : eff.disabled ? '已停用' : '生效中',
                    ),
                  ),
                  createElement('span', { className: 'rpi_hint' }, '自动发现'),
                ),
                createElement(
                  'div',
                  { className: 'rpi_sourceGrid' },
                  createElement(
                    'div',
                    { className: 'rpi_field rpi_sourcePath' },
                    createElement('span', { className: 'rpi_label' }, '文件路径（由发现规则决定，不可修改）'),
                    createElement('code', { className: 'rpi_path', title: item.absolutePath }, item.path),
                  ),
                  createElement(
                    'label',
                    { className: 'rpi_field' },
                    createElement('span', { className: 'rpi_label' }, '注入位置'),
                    createElement(
                      'select',
                      {
                        className: 'rpi_select',
                        value: eff.placement,
                        onChange: (e: { target: { value: string } }) =>
                          patchOverride(item, { placement: e.target.value as Placement }),
                      },
                      PLACEMENTS.map((p) => createElement('option', { key: p, value: p }, p)),
                    ),
                  ),
                  createElement(
                    'div',
                    { className: 'rpi_field rpi_options' },
                    createElement('span', { className: 'rpi_label' }, '选项'),
                    createElement(
                      'div',
                      { className: 'rpi_switchRow' },
                      createElement('span', { className: 'rpi_hint' }, '停用（保留文件但不注入）'),
                      createElement(Switch, {
                        checked: eff.disabled,
                        onChange: (checked: boolean) => patchOverride(item, { disabled: checked }),
                        'aria-label': `停用 ${item.path}`,
                      }),
                    ),
                    createElement(
                      'div',
                      { className: 'rpi_switchRow' },
                      createElement('span', { className: 'rpi_hint' }, '加文件来源标注框'),
                      createElement(Switch, {
                        checked: eff.frame,
                        onChange: (checked: boolean) => patchOverride(item, { frame: checked }),
                        'aria-label': `为 ${item.path} 加标注框`,
                      }),
                    ),
                    createElement(
                      'div',
                      { className: 'rpi_switchRow' },
                      createElement('span', { className: 'rpi_hint' }, '允许代理编辑（prompt_inject_edit）'),
                      createElement(Switch, {
                        checked: eff.agentEditable,
                        onChange: (checked: boolean) => patchOverride(item, { agentEditable: checked }),
                        'aria-label': `允许代理编辑 ${item.path}`,
                      }),
                    ),
                  ),
                ),
              )
            }),
          ),
    ),

    // ── Advanced settings ─────────────────────────────────────────────────
    createElement(
      'section',
      { className: 'rpi_card' },
      createElement('h3', { className: 'rpi_cardTitle' }, '高级'),
      createElement(
        'div',
        { className: 'rpi_grid' },
        createElement(
          'label',
          { className: 'rpi_field' },
          createElement('span', { className: 'rpi_label' }, '默认注入位置'),
          createElement(
            'select',
            {
              className: 'rpi_select',
              value: draft.defaultPlacement,
              onChange: (e: { target: { value: string } }) => patch({ defaultPlacement: e.target.value as Placement }),
            },
            PLACEMENTS.map((p) => createElement('option', { key: p, value: p }, p)),
          ),
        ),
        createElement(
          'label',
          { className: 'rpi_field' },
          createElement('span', { className: 'rpi_label' }, '防抖（毫秒）'),
          createElement(Input, {
            type: 'number',
            min: 0,
            value: String(draft.debounceMs),
            onChange: (e: { target: { value: string } }) => patch({ debounceMs: Number(e.target.value) || 0 }),
          }),
        ),
        createElement(
          'label',
          { className: 'rpi_field' },
          createElement('span', { className: 'rpi_label' }, '单文件字节上限'),
          createElement(Input, {
            type: 'number',
            min: 1,
            value: String(draft.maxBytes),
            onChange: (e: { target: { value: string } }) => patch({ maxBytes: Number(e.target.value) || 1 }),
          }),
          createElement('span', { className: 'rpi_hint' }, '超出后保留头部并标注截断。'),
        ),
        createElement(
          'div',
          { className: 'rpi_field' },
          createElement(
            'div',
            { className: 'rpi_switchRow' },
            createElement('span', { className: 'rpi_switchText' },
              createElement('span', { className: 'rpi_label' }, '注册代理工具'),
              createElement('span', { className: 'rpi_hint' }, 'prompt_inject_status / write / reload')),
            createElement(Switch, {
              checked: draft.registerTools,
              onChange: (checked: boolean) => patch({ registerTools: checked }),
              'aria-label': '注册代理工具',
            }),
          ),
          createElement(
            'div',
            { className: 'rpi_switchRow' },
            createElement('span', { className: 'rpi_switchText' },
              createElement('span', { className: 'rpi_label' }, '提供状态 API'),
              createElement('span', { className: 'rpi_hint' }, '供面板轮询的只读状态端点')),
            createElement(Switch, {
              checked: draft.serveStatus,
              onChange: (checked: boolean) => patch({ serveStatus: checked }),
              'aria-label': '提供状态 API',
            }),
          ),
        ),
      ),
    ),

    // ── Live status ───────────────────────────────────────────────────────
    createElement(
      'section',
      { className: 'rpi_card' },
      createElement('h3', { className: 'rpi_cardTitle' }, '当前来源状态'),
      status.length === 0
        ? createElement('p', { className: 'rpi_empty' }, '暂无已加载来源。')
        : createElement(
            'div',
            { className: 'rpi_live' },
            status.map((s) =>
              createElement(
                'div',
                { className: 'rpi_liveRow', key: s.absolutePath },
                createElement(StateDot, { state: s.exists && !s.error ? 'done' : 'error' }),
                createElement('span', { className: 'rpi_livePath', title: s.absolutePath }, s.path),
                createElement(Tag, { tone: s.exists ? 'success' : 'neutral' }, s.placement),
                createElement(
                  'span',
                  { className: 'rpi_hint' },
                  s.exists ? `${s.injectedBytes}/${s.rawBytes}B${s.truncated ? ' · 已截断' : ''}` : '缺失',
                ),
              ),
            ),
          ),
    ),

    createElement(
      'div',
      { className: 'rpi_footer' },
      createElement(Button, {
        variant: 'primary',
        size: 'md',
        icon: createElement(IconSaveOutlineRegular, { size: 14 }),
        onClick: save,
        disabled: busy || !dirty,
      }, busy ? '保存中…' : '保存并热应用'),
      createElement(Button, { variant: 'ghost', size: 'md', onClick: () => setDraft(cloneConfig(config)), disabled: busy || !dirty }, '还原修改'),
      configPath
        ? createElement('code', { className: 'rpi_path', title: configPath }, configPath)
        : null,
    ),
    note
      ? createElement('pre', {
          className: 'rpi_note ' + (note.isErr ? 'rpi_noteError' : 'rpi_noteOk'),
          role: note.isErr ? 'alert' : 'status',
        }, note.text)
      : null,
  )
}

/**
 * Composer toggle: one session's injection switch, next to the model controls.
 *
 * The slot supplies `sessionId`; the host keeps only exceptions (sessions that
 * are off), so the pill reads its state from the API and writes on click. When
 * the master switch is off the pill is inert and says so, because a session
 * switch cannot turn injection back on.
 */
function ComposerToggle(props: { sessionId?: unknown }): JSX.Element {
  const sessionId = typeof props.sessionId === 'string' ? props.sessionId : ''
  const [state, setState] = useState<SessionState | null>(null)
  const [busy, setBusy] = useState(false)

  const load = useCallback((): void => {
    if (sessionId.length === 0) return
    fetchJson(`/session?id=${encodeURIComponent(sessionId)}`)
      .then((body: SessionState & { ok?: boolean }) => {
        if (body?.ok) setState({ enabled: body.enabled !== false, globalEnabled: body.globalEnabled !== false })
      })
      .catch(() => {})
  }, [sessionId])

  useEffect(() => {
    load()
  }, [load])

  const toggle = (): void => {
    if (sessionId.length === 0 || busy) return
    if (state === null) {
      load()
      return
    }
    if (!state.globalEnabled) return
    setBusy(true)
    fetchJson('/session', { method: 'POST', body: JSON.stringify({ sessionId, enabled: !state.enabled }) })
      .then((body: SessionState & { ok?: boolean }) => {
        if (body?.ok) setState({ enabled: body.enabled !== false, globalEnabled: body.globalEnabled !== false })
      })
      .catch(() => {})
      .finally(() => setBusy(false))
  }

  const enabled = state?.enabled ?? true
  const globalEnabled = state?.globalEnabled ?? true
  const off = !globalEnabled || !enabled
  const label = state === null
    ? '注入：读取中…'
    : !globalEnabled
      ? '注入：已在设置中全局关闭'
      : `运行时提示词注入：${enabled ? '开' : '关'}（仅本会话）`

  return createElement(
    'button',
    {
      type: 'button',
      className: 'rpi_pill',
      'data-off': off ? 'true' : 'false',
      title: label,
      'aria-label': label,
      'aria-pressed': enabled && globalEnabled ? 'true' : 'false',
      disabled: busy || !globalEnabled || sessionId.length === 0,
      onClick: toggle,
    },
    createElement('span', { className: 'rpi_pillDot', 'data-off': off ? 'true' : 'false', 'aria-hidden': 'true' }),
    createElement('span', null, '注入'),
    createElement('span', null, globalEnabled ? (enabled ? '开' : '关') : '全局关'),
  )
}

export function apply(ctx: ClientContext): void {
  // Inject CSS at module activation: both the Settings page and the composer
  // pill depend on it, and the pill mounts without the page ever opening.
  ensureStyles()
  ctx.effect(
    () =>
      ctx.slots.inject('settings.section', () =>
        ctx.slots.register({
          name: 'settings.section',
          id: 'runtime-prompt-injector-settings',
          order: 55,
          label: () => 'Prompt injector',
        }, ConfigPanel),
      ),
    `${PLUGIN_ID}: settings page`,
  )
  ctx.effect(
    () =>
      ctx.slots.inject('conversation.input.left', () =>
        ctx.slots.register({
          name: 'conversation.input.left',
          id: 'runtime-prompt-injector-toggle',
          order: 30,
          label: () => 'Prompt injection',
        }, ComposerToggle),
      ),
    `${PLUGIN_ID}: composer toggle`,
  )
}
