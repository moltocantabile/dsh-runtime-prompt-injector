import type { UserConfig } from 'tsdown'

const PLUGIN_ID = "@dsh-external/dsh-runtime-prompt-injector"

// 宿主自包含打包：@deepseek-ai/* 全部打进 lib/index.js，node: 内置保持 external
//
// 每个配置只保留**一个** entry：多 entry 会让 rolldown 产出带 hash 的共享 chunk，
// 清理它要么开 clean（会连带删掉 lib/client.js，让运行中的 client-HMR 换包失败），
// 要么留陈旧文件。拆成独立配置后产物固定为 index.js / testing.js / client.js，三者
// 都只是「原地覆盖」，不会产生共享 chunk。clean 必须保持 false。
const HOST_DEPS = {
  deps: { alwaysBundle: (id: string) => !id.startsWith('node:') },
} as const

const hostBundle: UserConfig = {
  entry: { index: 'src/index.ts' },
  outDir: 'lib',
  format: 'esm',
  platform: 'node',
  dts: false,
  sourcemap: true,
  clean: false,
  ...HOST_DEPS,
  outputOptions: {
    entryFileNames: '[name].js',
  },
}

// 验证脚本专用 barrel（不参与插件运行，也不在发布 manifest 的 exports 里）。
const testBundle: UserConfig = {
  entry: { testing: 'src/testing.ts' },
  outDir: 'lib',
  format: 'esm',
  platform: 'node',
  dts: false,
  sourcemap: true,
  clean: false,
  ...HOST_DEPS,
  outputOptions: {
    entryFileNames: '[name].js',
  },
}

const CLIENT_EXTERNALS = [
  'react', 'react/jsx-runtime', 'react-dom', 'react-dom/client',
  '@deepseek-ai/cordis',
  '@deepseek-ai/dsh-client-ui-slots',
  // Platform seed modules: absent on disk, supplied by the shell's static module
  // table at runtime. Bundling them would fork the host design system and drift.
  '@deepseek-ai/dsh-client-ui-primitives',
  '@deepseek-ai/dsh-client-runtime/client',
]

// UI 产物保持 CJS + window.__ModuleLoader__.load 包装（0.2.x 客户端契约）
const clientBundle: UserConfig = {
  entry: { client: 'src/client/index.ts' },
  outDir: 'lib',
  format: 'cjs',
  platform: 'browser',
  dts: false,
  sourcemap: true,
  clean: false, // host bundle already cleans the dir; the client build must not wipe its output
  define: {
    'process.env.NODE_ENV': JSON.stringify(process.env.NODE_ENV ?? 'production'),
  },
  deps: {
    neverBundle: [...CLIENT_EXTERNALS],
    alwaysBundle: (id: string) => !CLIENT_EXTERNALS.includes(id),
  },
  outputOptions: {
    entryFileNames: 'client.js',
    banner: 'window.__ModuleLoader__.load({ id: ' + JSON.stringify(PLUGIN_ID) + ', factory: (require) => {',
    footer: 'return module.exports; } });',
    intro: 'var module = { exports: {} }; var exports = module.exports;',
    codeSplitting: false,
  },
}

export default [hostBundle, testBundle, clientBundle] satisfies UserConfig[]
