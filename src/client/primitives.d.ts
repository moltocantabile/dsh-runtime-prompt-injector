/**
 * `@deepseek-ai/dsh-client-ui-primitives` is a platform seed module: the shell's
 * static module table supplies it at runtime. It has neither on-disk JS nor
 * published .d.ts, so only the members this plugin uses are declared here,
 * loosely — the real props are owned by the host implementation. tsdown does
 * not typecheck the client bundle, and the host tsconfig excludes src/client.
 *
 * The declarations mirror the primitive set proven in ~/dsh-routing-suite.
 */
declare module '@deepseek-ai/dsh-client-ui-primitives' {
  /* eslint-disable @typescript-eslint/no-explicit-any */
  import type { ComponentType } from 'react'

  export const Button: ComponentType<any>
  export const Input: ComponentType<any>
  export const Tag: ComponentType<any>
  export const StateDot: ComponentType<any>
  export const Tooltip: ComponentType<any>
  export const Switch: ComponentType<any>
  export const Checkbox: ComponentType<any>
  export const Badge: ComponentType<any>
  export const IconPlusOutlineRegular: ComponentType<{ size?: number; className?: string }>
  export const IconTrashOutlineRegular: ComponentType<{ size?: number; className?: string }>
  export const IconRefreshOutlineRegular: ComponentType<{ size?: number; className?: string }>
  export const IconSaveOutlineRegular: ComponentType<{ size?: number; className?: string }>
  export const IconEditOutlineRegular: ComponentType<{ size?: number; className?: string }>
  export const IconWarningOutlineRegular: ComponentType<{ size?: number; className?: string }>
}
