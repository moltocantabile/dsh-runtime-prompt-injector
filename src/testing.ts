/**
 * Test-only barrel: exposes internals for the standalone verification script.
 * Not referenced by the plugin entry or packaged manifest.
 */
export { PromptFileStore } from './store.ts'
export { expandPath, patternToRegExp, type ResolvedSource } from './config.ts'
