// Render smoke test for the settings.section client bundle.
//
// React is not installed in this Node environment (the shell supplies it as a
// platform seed module), so this harness provides a minimal hook runtime that
// mirrors what the component uses (useState/useEffect/useMemo/useCallback +
// createElement), loads the REAL built bundle through its
// window.__ModuleLoader__ wrapper, captures the registered component from
// apply(ctx), and renders it against the LIVE host API.
//
// It asserts the page renders the expected controls without throwing, which is
// what a blank slot entry would otherwise hide.

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'

let failures = 0
const check = (label, cond, extra = '') => {
  if (cond) console.log(`  ✓ ${label}`)
  else { failures++; console.error(`  ✗ ${label} ${extra}`) }
}

const BUNDLE = join(process.cwd(), 'lib', 'client.js')
/** Dev fixtures ship inside the package (excluded from the npm tarball). */
const FIXTURES = fileURLToPath(new URL('../fixtures/prompts/', import.meta.url)).replace(/\/$/, '')
const API = 'http://127.0.0.1:3080/runtime-prompt-injector/api'

// ── minimal React (hooks + createElement) ────────────────────────────────
const hooks = { states: [], index: 0, effects: [], mounted: false, pending: false }
let currentNode = null

function createElement(type, props, ...children) {
  return { type, props: props ?? {}, children: children.flat(Infinity).filter((c) => c !== null && c !== undefined && c !== false) }
}
function useState(initial) {
  const i = hooks.index++
  if (!(i in hooks.states)) hooks.states[i] = typeof initial === 'function' ? initial() : initial
  return [hooks.states[i], (next) => {
    hooks.states[i] = typeof next === 'function' ? next(hooks.states[i]) : next
    hooks.pending = true
  }]
}
function useMemo(fn) { return fn() }
function useCallback(fn) { return fn }
function useEffect(fn) { if (!hooks.mounted) hooks.effects.push(fn) }
const React = { createElement, useState, useEffect, useMemo, useCallback }

// ── platform seed primitives (stand-ins that record usage) ───────────────
const primitiveUses = new Set()
const primitive = (name) => (props) => {
  primitiveUses.add(name)
  const { children, ...rest } = props ?? {}
  return { type: `primitive:${name}`, props: rest, children: children === undefined ? [] : [].concat(children) }
}
const primitives = {
  Button: primitive('Button'), Input: primitive('Input'), Tag: primitive('Tag'),
  StateDot: primitive('StateDot'), Switch: primitive('Switch'), Checkbox: primitive('Checkbox'),
  Badge: primitive('Badge'), Tooltip: primitive('Tooltip'),
  IconPlusOutlineRegular: primitive('IconPlusOutlineRegular'),
  IconRefreshOutlineRegular: primitive('IconRefreshOutlineRegular'),
  IconSaveOutlineRegular: primitive('IconSaveOutlineRegular'),
  IconTrashOutlineRegular: primitive('IconTrashOutlineRegular'),
  IconWarningOutlineRegular: primitive('IconWarningOutlineRegular'),
  IconEditOutlineRegular: primitive('IconEditOutlineRegular'),
}

// ── fake DOM for the style-injection guard ───────────────────────────────
const styleTags = []
const fakeDocument = {
  // Real lookup by data-plugin-css so duplicate/refresh behaviour is observable.
  querySelector: (selector) => {
    const match = /^style\[data-plugin-css="(.*)"\]$/.exec(selector)
    if (match === null) return null
    return styleTags.find((tag) => tag.dataset.pluginCss === match[1]) ?? null
  },
  createElement: () => {
    const tag = { dataset: {} }
    Object.defineProperty(tag, 'textContent', {
      get: () => tag._text ?? '',
      set: (value) => { tag._text = value },
    })
    return tag
  },
  head: { appendChild: (tag) => styleTags.push(tag) },
}

// ── load the real bundle through its module-loader wrapper ───────────────
// A browser resolves the component's relative API paths against the page
// origin; Node's fetch requires absolute URLs, so mirror the browser here.
const ORIGIN = new URL(API).origin
let definition = null
const sandbox = {
  window: { __ModuleLoader__: { load: (def) => { definition = def } } },
  document: fakeDocument,
  fetch: (url, init) => fetch(new URL(url, ORIGIN), init),
  console,
  setTimeout,
  clearTimeout,
  setInterval: () => 0,
  clearInterval: () => {},
  Request, Response, URL, AbortController, process,
}
vm.runInNewContext(readFileSync(BUNDLE, 'utf8'), sandbox, { filename: 'client.js' })
if (definition === null) throw new Error('bundle did not call window.__ModuleLoader__.load')
if (definition.id !== '@dsh-external/dsh-runtime-prompt-injector') throw new Error('unexpected plugin id: ' + definition.id)

const requireShim = (spec) => {
  if (spec === 'react') return React
  if (spec === '@deepseek-ai/dsh-client-ui-primitives') return primitives
  if (spec === '@deepseek-ai/dsh-client-ui-slots') return {}
  throw new Error('unexpected require: ' + spec)
}
const mod = definition.factory(requireShim)

// ── capture the slot registrations from apply(ctx) ───────────────────────
const registrations = new Map()
const fakeCtx = {
  effect: (fn) => { const d = fn(); return d },
  slots: {
    inject: (name, fn) => { fn(); return () => {} },
    register: (options, Component) => { registrations.set(options.name, { options, Component }); return () => {} },
  },
}
mod.apply(fakeCtx)
check('styles injected on activation (composer needs no Settings visit)', styleTags.length === 1, String(styleTags.length))
check('pill styles present in the stylesheet', String(styleTags[0]?.textContent ?? '').includes('.rpi_pill'))
const settingsEntry = registrations.get('settings.section')
const composerEntry = registrations.get('conversation.input.left')
if (!settingsEntry) throw new Error('apply() registered no settings.section component')
if (!composerEntry) throw new Error('apply() registered no conversation.input.left component')

// ── render loop: run component, flush effects + microtasks, re-render ────
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
/** Hooks are module-global in the stub, so each component gets a clean slate. */
function resetHooks() {
  hooks.states = []
  hooks.index = 0
  hooks.effects = []
  hooks.mounted = false
  hooks.pending = false
}
async function renderSettled(Component, props) {
  let tree = null
  for (let round = 0; round < 25; round++) {
    hooks.index = 0
    hooks.pending = false
    tree = Component(props ?? {})
    const firstMount = !hooks.mounted
    hooks.mounted = true
    const effects = hooks.effects
    hooks.effects = []
    if (firstMount) for (const fn of effects) fn()
    await sleep(250) // let fetch-driven state updates settle
    if (!hooks.pending) break
  }
  return tree
}

function textOf(node, out = []) {
  if (node === null || node === undefined || node === false) return out
  if (typeof node === 'string' || typeof node === 'number') { out.push(String(node)); return out }
  if (Array.isArray(node)) { for (const n of node) textOf(n, out); return out }
  if (typeof node === 'object') {
    if (typeof node.type === 'function') return textOf(node.type({ ...node.props, children: node.children }), out)
    out.push(`<${String(node.type)}>`)
    for (const c of node.children ?? []) textOf(c, out)
    out.push(`</${String(node.type)}>`)
    return out
  }
  return out
}

console.log('render smoke test (live API: ' + API + ')')
resetHooks()
let tree
try { tree = await renderSettled(settingsEntry.Component) } catch (e) { console.error('  ✗ component threw:', e?.stack ?? e); process.exit(1) }
const text = textOf(tree).join(' ')
const flat = JSON.stringify(tree, (k, v) => typeof v === 'function' ? '[fn]' : v)

console.log('1) page structure')
check('heading rendered', text.includes('运行时提示词注入'))
check('intro mentions hot reload', /热应用|下一次模型调用/.test(text))
check('sources card', text.includes('注入来源'))
check('discovery card', text.includes('自动发现'))
check('advanced card', text.includes('高级'))
check('live status card', text.includes('当前来源状态'))
check('save button', text.includes('保存并热应用'))
check('add source button', text.includes('添加来源'))
check('reload button', text.includes('重读文件'))
check('master enable switch', text.includes('启用注入'))

console.log('2) data from the live API reached the form')
check('SOUL.md path rendered', flat.includes('SOUL.md'), 'no SOUL.md in props/text')
check('config path shown', flat.includes('runtime-prompt-injector/config.json') || flat.includes('config.json'))
check('placement select rendered', flat.includes('prefix'))

console.log('3) platform primitives used (not hand-rolled controls)')
for (const name of ['Button', 'Input', 'Tag', 'StateDot', 'Switch']) {
  check(`${name} used`, primitiveUses.has(name), [...primitiveUses].join(','))
}

console.log('4) no crash / no error note')
check('no thrown error', true)
check('no error banner', !flat.includes('加载失败') && !flat.includes('rpi_noteError'))

console.log('5) UI interaction reaches the host API')
function findByLabel(node, needle, hits = []) {
  if (!node || typeof node !== 'object') return hits
  if (Array.isArray(node)) { for (const n of node) findByLabel(n, needle, hits); return hits }
  // Expand function components (the platform primitives) before matching.
  if (typeof node.type === 'function') {
    return findByLabel(node.type({ ...node.props, children: node.children }), needle, hits)
  }
  const label = (node.children ?? []).map((c) => (typeof c === 'string' ? c : '')).join(' ')
  if (label.includes(needle) && node.props?.onClick) hits.push(node)
  for (const c of node.children ?? []) findByLabel(c, needle, hits)
  return hits
}
const reloadButtons = findByLabel(tree, '重读文件')
check('reload button found with onClick', reloadButtons.length === 1)
if (reloadButtons.length === 1) {
  reloadButtons[0].props.onClick()
  const after = await renderSettled(settingsEntry.Component)
  const afterText = textOf(after).join(' ')
  check('success note after reload', afterText.includes('已强制重读全部来源'), afterText.slice(-160))
  check('no error note after reload', !JSON.stringify(after, (k, v) => typeof v === 'function' ? '[fn]' : v).includes('重读失败'))
}

console.log('6) save flow: edit -> dirty -> Save persists to the host')
// The user's live config is not assumed: install one temporary source, drive the
// page against it, then restore the exact original config.
const originalConfig = await (await fetch(API + '/config')).json()
const TEST_SOURCE = FIXTURES + '/SOUL.md'
const restore = async () => {
  if (!originalConfig?.config) return
  await fetch(API + '/config', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify(originalConfig.config),
  })
}
try {
  await fetch(API + '/config', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ ...originalConfig.config, sources: [{ path: TEST_SOURCE }] }),
  })
  resetHooks()
  const formTree = await renderSettled(settingsEntry.Component)
  const formFlat = JSON.stringify(formTree, (k, v) => typeof v === 'function' ? '[fn]' : v)
  check('test source rendered in form', formFlat.includes(TEST_SOURCE))
  check('options block spans the card', formFlat.includes('rpi_options'))

  const switches = []
  const collectSwitches = (node) => {
    if (!node || typeof node !== 'object') return
    if (Array.isArray(node)) { node.forEach(collectSwitches); return }
    if (typeof node.type === 'function') { collectSwitches(node.type({ ...node.props, children: node.children })); return }
    if (node.type === 'primitive:Switch') switches.push(node)
    for (const c of node.children ?? []) collectSwitches(c)
  }
  collectSwitches(formTree)
  const disableSwitch = switches.find((s) => s.props?.['aria-label'] === '停用此来源')
  check('disable switch found', !!disableSwitch, JSON.stringify(switches.map((s) => s.props?.['aria-label'] ?? null)))
  if (disableSwitch) {
    disableSwitch.props.onChange(true)
    const dirtyTree = await renderSettled(settingsEntry.Component)
    const dirtyText = textOf(dirtyTree).join(' ')
    check('dirty state shown', dirtyText.includes('有未保存的修改'), dirtyText.slice(0, 120))
    const saveButtons = findByLabel(dirtyTree, '保存并热应用')
    check('save button rendered', saveButtons.length === 1)
    saveButtons[0].props.onClick()
    const savedTree = await renderSettled(settingsEntry.Component)
    const savedText = textOf(savedTree).join(' ')
    check('save success note', savedText.includes('已保存并热应用'), savedText.slice(-160))
    const persisted = await (await fetch(API + '/config')).json()
    check('persisted to sidecar', persisted?.config?.sources?.[0]?.disabled === true, JSON.stringify(persisted?.config?.sources))
  }
} finally {
  await restore()
  const restored = await (await fetch(API + '/config')).json()
  const same = JSON.stringify(restored?.config) === JSON.stringify(originalConfig?.config)
  check('original config restored', same, JSON.stringify(restored?.config))
}

// ── discovered files are configurable like sources ───────────────────────
console.log('7) discovered files get the same per-file options')
const DISCOVER_DIR = FIXTURES
const DISCOVERED_FILE = DISCOVER_DIR + '/rules.md'
const originalConfig2 = await (await fetch(API + '/config')).json()
try {
  await fetch(API + '/config', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      ...originalConfig2.config,
      sources: [],
      discoverDirs: [DISCOVER_DIR],
      discoverPatterns: ['*.md'],
      overrides: [],
    }),
  })
  resetHooks()
  const discoTree = await renderSettled(settingsEntry.Component)
  const discoText = textOf(discoTree).join(' ')
  check('discovered section lists files', /已发现 \d+ 个文件/.test(discoText), discoText.slice(0, 120))
  check('discovered file path shown', discoText.includes('rules.md'))
  check('discovered options block spans the card', JSON.stringify(discoTree, (k, v) => typeof v === 'function' ? '[fn]' : v).includes('rpi_options'))
  const discoSwitches = []
  const collectDisco = (node) => {
    if (!node || typeof node !== 'object') return
    if (Array.isArray(node)) { node.forEach(collectDisco); return }
    if (typeof node.type === 'function') { collectDisco(node.type({ ...node.props, children: node.children })); return }
    if (node.type === 'primitive:Switch') discoSwitches.push(node)
    for (const c of node.children ?? []) collectDisco(c)
  }
  collectDisco(discoTree)
  const labels = discoSwitches.map((s) => s.props?.['aria-label'])
  const disableDiscovered = discoSwitches.find((s) => s.props?.['aria-label'] === `停用 ${DISCOVERED_FILE}`)
  const editDiscovered = discoSwitches.find((s) => s.props?.['aria-label'] === `允许代理编辑 ${DISCOVERED_FILE}`)
  check('discovered file has disable switch', !!disableDiscovered, JSON.stringify(labels))
  check('discovered file has editable switch', !!editDiscovered)
  if (disableDiscovered) {
    disableDiscovered.props.onChange(true)
    const dirty = await renderSettled(settingsEntry.Component)
    const saveButtons = findByLabel(dirty, '保存并热应用')
    saveButtons[0].props.onClick()
    await renderSettled(settingsEntry.Component)
    const persisted = await (await fetch(API + '/config')).json()
    const ov = (persisted?.config?.overrides ?? []).find((o) => o.path === DISCOVERED_FILE)
    check('discovered override persisted', ov?.disabled === true, JSON.stringify(persisted?.config?.overrides))
  }
} finally {
  await fetch(API + '/config', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify(originalConfig2.config),
  })
  const back = await (await fetch(API + '/config')).json()
  check('config restored after discovery test', JSON.stringify(back?.config) === JSON.stringify(originalConfig2?.config))
}

if (failures > 0) { console.error(`\n${failures} check(s) FAILED`); process.exit(1) }

// ── composer toggle (per-session switch) ─────────────────────────────────
console.log('8) composer pill toggles one session')
function findAll(node, predicate, hits = []) {
  if (node === null || node === undefined || node === false) return hits
  if (Array.isArray(node)) { for (const n of node) findAll(n, predicate, hits); return hits }
  if (typeof node !== 'object') return hits
  if (typeof node.type === 'function') return findAll(node.type({ ...node.props, children: node.children }), predicate, hits)
  if (predicate(node)) hits.push(node)
  for (const c of node.children ?? []) findAll(c, predicate, hits)
  return hits
}
const TEST_SESSION = 'render-check-session'
const setSession = (enabled) => fetch(API + '/session', {
  method: 'POST', headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ sessionId: TEST_SESSION, enabled }),
}).then((r) => r.json())

try {
  await setSession(true) // start from a known state
  resetHooks()
  let pillTree = await renderSettled(composerEntry.Component, { sessionId: TEST_SESSION })
  const pills = () => findAll(pillTree, (n) => n.type === 'button' && n.props?.className === 'rpi_pill')
  check('pill rendered', pills().length === 1, String(pills().length))
  check('pill starts enabled', textOf(pillTree).join(' ').includes('开'), textOf(pillTree).join(' '))
  pills()[0].props.onClick()
  pillTree = await renderSettled(composerEntry.Component, { sessionId: TEST_SESSION })
  const afterOff = textOf(pillTree).join(' ')
  check('pill shows off after click', afterOff.includes('注入') && afterOff.includes('关'), afterOff)
  const apiOff = await (await fetch(API + '/session?id=' + TEST_SESSION)).json()
  check('host recorded the session as off', apiOff.enabled === false, JSON.stringify(apiOff))
  pills()[0].props.onClick()
  pillTree = await renderSettled(composerEntry.Component, { sessionId: TEST_SESSION })
  check('pill shows on after second click', textOf(pillTree).join(' ').includes('开'), textOf(pillTree).join(' '))
  const apiOn = await (await fetch(API + '/session?id=' + TEST_SESSION)).json()
  check('host recorded the session as on', apiOn.enabled === true, JSON.stringify(apiOn))
} finally {
  await setSession(true)
}
styleTags[0].textContent = 'stale rules'
mod.apply(fakeCtx)
check('stale stylesheet refreshed in place', styleTags.length === 1 && String(styleTags[0].textContent).includes('.rpi_pill'), String(styleTags.length))

if (failures > 0) { console.error(`\n${failures} check(s) FAILED`); process.exit(1) }
console.log('\nRender smoke test passed.')
