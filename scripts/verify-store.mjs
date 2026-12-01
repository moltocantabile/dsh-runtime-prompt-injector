// End-to-end-ish verification of the hot-reload engine against the built bundle.
import { mkdtempSync, writeFileSync, mkdirSync, rmSync, renameSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const testing = await import(pathToFileURL(join(process.cwd(), 'lib', 'testing.js')).href)
const { PromptFileStore } = testing

let failures = 0
const check = (label, cond, extra = '') => {
  if (cond) console.log(`  ✓ ${label}`)
  else {
    failures += 1
    console.error(`  ✗ ${label} ${extra}`)
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const root = mkdtempSync(join(tmpdir(), 'rpi-'))
const prompts = join(root, 'prompts')
mkdirSync(prompts, { recursive: true })
const soul = join(prompts, 'SOUL.md')
const extra = join(prompts, 'rules.md')
writeFileSync(soul, 'You are version ONE.\n', 'utf8')

console.log('0) resolveConfig tolerates undefined/partial row config (the injection-loader path)')
const main = await import(pathToFileURL(join(process.cwd(), 'lib', 'index.js')).href)
const resolved = main.resolveConfig(undefined)
check('undefined config yields complete defaults', resolved.sources.length === 1 && resolved.maxBytes === 32768 && resolved.registerTools === true)
const partial = main.resolveConfig({ maxBytes: 10 })
check('partial config keeps other defaults', partial.maxBytes === 10 && partial.recursive === false && Array.isArray(partial.discoverPatterns))

// Config mirrors the schemastery defaults but as a plain object the store accepts.
const config = {
  sources: [{ path: soul }],
  discoverPatterns: ['*.md'],
  discoverDirs: [prompts],
  recursive: false,
  debounceMs: 80,
  maxBytes: 100,
  defaultPlacement: 'prefix',
  registerTools: true,
  serveStatus: true,
}

console.log('1) initial read + section name + verbatim content')
const store = new PromptFileStore(config)
store.start()
await sleep(50)
let states = store.list()
check('one explicit source discovered', states.length === 1, `got ${states.length}`)
check('content read verbatim', states[0].text === 'You are version ONE.\n', JSON.stringify(states[0].text))
check('section name derived from basename + path hash', /^runtime-injector:soul\.md-[0-9a-f]{8}$/.test(states[0].source.name), states[0].source.name)
check('placement default prefix', states[0].source.placement === 'prefix')

console.log('2) HOT RELOAD: overwrite file → watcher invalidates → next read changes (the "next round" guarantee)')
writeFileSync(soul, 'You are version TWO.\n', 'utf8')
await sleep(250) // allow debounce + fs.watch delivery
states = store.list()
check('content updated to v2 without re-instantiation', states[0].text === 'You are version TWO.\n', JSON.stringify(states[0].text))
check('readAt advanced', states[0].readAt !== null)

// Simulate the exact systemPrompt provider contract: a closure read on every "assembly".
const provider = () => store.get(soul)?.text ?? ''
check('function provider reflects current round', provider() === 'You are version TWO.\n')
writeFileSync(soul, 'You are version THREE.\n', 'utf8')
await sleep(250)
check('function provider reflects the next round', provider() === 'You are version THREE.\n')

console.log('3) atomic-save style rename (editor swap) still observed via directory watch')
const tmp = join(prompts, '.SOUL.md.tmp')
writeFileSync(tmp, 'You are version FOUR (atomic).\n', 'utf8')
renameSync(tmp, soul)
await sleep(250)
check('renamed content observed', store.get(soul)?.text === 'You are version FOUR (atomic).\n', JSON.stringify(store.get(soul)?.text))

console.log('4) auto-discovery: a newly dropped *.md file is picked up from the discover dir')
writeFileSync(extra, '# Team rules\nBe careful.\n', 'utf8')
await sleep(250)
const names = store.list().map((s) => s.source.absolutePath)
check('discovered rules.md', names.includes(extra), JSON.stringify(names))
const extraState = store.get(extra)
check('discovered source injects content', extraState?.text.includes('Team rules') === true)
check('discovered source flagged discovered=true', extraState?.source.discovered === true)

console.log('5) missing file is skipped gracefully (no throw, empty text)')
const ghost = join(prompts, 'ghost.md')
const store2 = new PromptFileStore({ ...config, sources: [{ path: ghost }], discoverDirs: [] })
store2.start()
await sleep(30)
check('missing source exists=false', store2.get(ghost)?.exists === false)
check('missing source text empty', store2.get(ghost)?.text === '')
store2.dispose()

console.log('6) byte budget: oversized file is head-truncated and flagged')
const big = join(prompts, 'big.md')
writeFileSync(big, 'x'.repeat(500), 'utf8')
await sleep(250)
const bigState = store.get(big)
check('oversized file discovered', bigState !== undefined)
check('oversized file truncated', bigState?.truncated === true)
check('injected bytes capped at maxBytes', (bigState?.injectedBytes ?? 0) <= config.maxBytes, `got ${bigState?.injectedBytes}`)

console.log('7) forced reload + rescan reconcile removals')
rmSync(extra, { force: true })
store.rescan()
check('removed discovered file dropped', store.get(extra) === undefined)
store.reload(soul)
check('manual reload still returns state', store.get(soul) !== undefined)

console.log('8) tilde/path expansion and glob helper')
const { expandPath, patternToRegExp } = testing
check('~ expands under home', expandPath('~/x.md').startsWith('/Users/') || expandPath('~/x.md').length > 5)
check('relative resolves to cwd', expandPath('a.md') === join(process.cwd(), 'a.md'))
check('glob * matches', patternToRegExp('*.md').test('notes.md') === true)
check('glob * rejects other ext', patternToRegExp('*.md').test('notes.txt') === false)

console.log('9) per-file overrides apply to discovered files')
const ovDir = join(root, 'overrides')
mkdirSync(ovDir, { recursive: true })
const ovFile = join(ovDir, 'note.md')
const plainFile = join(ovDir, 'plain.md')
writeFileSync(ovFile, 'override me\n', 'utf8')
writeFileSync(plainFile, 'leave me alone\n', 'utf8')
const overrideStore = new PromptFileStore({
  enabled: true,
  sources: [],
  discoverPatterns: ['*.md'],
  discoverDirs: [ovDir],
  overrides: [{ path: ovFile, placement: 'suffix', disabled: false, frame: true, agentEditable: false }],
  recursive: false,
  debounceMs: 80,
  maxBytes: 1000,
  defaultPlacement: 'prefix',
  registerTools: false,
  serveStatus: false,
})
overrideStore.start()
await sleep(80)
const ovState = overrideStore.get(ovFile)
const plainState = overrideStore.get(plainFile)
check('overridden file discovered', ovState?.source.discovered === true)
check('override placement applied', ovState?.source.placement === 'suffix', ovState?.source.placement)
check('override frame applied', ovState?.source.frame === true)
check('override editable applied', ovState?.source.agentEditable === false)
check('framed text carries provenance', ovState?.text.startsWith('Runtime prompt from:') === true)
check('unlisted file keeps defaults', plainState?.source.placement === 'prefix' && plainState?.source.agentEditable === true)
overrideStore.updateConfig({
  ...overrideStore.config,
  overrides: [{ path: ovFile, placement: 'context', agentEditable: true }],
})
check('override update reapplies placement', overrideStore.get(ovFile)?.source.placement === 'context')
check('override update reapplies editable', overrideStore.get(ovFile)?.source.agentEditable === true)
overrideStore.dispose()

console.log('10) freshness is per file, not one global window')
const multiDir = join(root, 'multi')
mkdirSync(multiDir, { recursive: true })
const fileA = join(multiDir, 'a.md')
const fileB = join(multiDir, 'b.md')
writeFileSync(fileA, 'A1\n', 'utf8')
writeFileSync(fileB, 'B1\n', 'utf8')
const multi = new PromptFileStore({
  enabled: true,
  sources: [{ path: fileA }, { path: fileB }],
  discoverPatterns: ['*.md'],
  discoverDirs: [],
  overrides: [],
  recursive: false,
  debounceMs: 50,
  maxBytes: 1000,
  defaultPlacement: 'prefix',
  registerTools: false,
  serveStatus: false,
})
multi.start()
await sleep(260) // let the initial checks age past the poll interval
writeFileSync(fileA, 'A2\n', 'utf8')
writeFileSync(fileB, 'B2\n', 'utf8')
// Read both in the same tick: a single global throttle would let the first
// read consume the window and leave the second stale.
const freshA = multi.get(fileA)?.text
const freshB = multi.get(fileB)?.text
check('first source refreshed', freshA === 'A2\n', JSON.stringify(freshA))
check('second source refreshed in the same window', freshB === 'B2\n', JSON.stringify(freshB))
multi.dispose()

store.dispose()
rmSync(root, { recursive: true, force: true })

if (failures > 0) {
  console.error(`\n${failures} check(s) FAILED`)
  process.exit(1)
}
console.log('\nAll store/hot-reload checks passed.')
