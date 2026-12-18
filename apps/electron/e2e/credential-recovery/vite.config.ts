/**
 * Production renderer build (apps/electron/vite.config.ts) for the E2E, plus a
 * resolver that keeps `@polo-ai/*` imports on THIS tree's workspace packages
 * (see workspace-packages.ts). Output stays apps/electron/dist/renderer.
 */
import { join } from 'node:path'
import { defineConfig, type Plugin, type UserConfig } from 'vite'
import baseConfig from '../../vite.config'
import { resolveWorkspacePackage } from './workspace-packages'

const repositoryRoot = join(__dirname, '../../../..')

const resolveWorkspacePackages: Plugin = {
  name: 'polo-workspace-packages-from-this-tree',
  enforce: 'pre',
  resolveId(source) {
    return resolveWorkspacePackage(repositoryRoot, source) ?? null
  },
}

// The base config is the function form (defineConfig(({ command }) => …)),
// so it must be RESOLVED before it can be spread — spreading the function
// itself yields no `plugins` and the build dies with "plugins is not
// iterable" (POO-420: the error-reporting e2e renderer build never ran since
// the base config grew its `command` argument). Resolved as the build the
// harness runs (`vite build`).
const baseResolved: UserConfig = typeof baseConfig === 'function'
  ? (baseConfig as (env: { command: 'build' | 'serve'; mode?: string }) => UserConfig)({ command: 'build', mode: 'production' })
  : baseConfig

export default defineConfig({
  ...baseResolved,
  plugins: [resolveWorkspacePackages, ...(baseResolved.plugins as Plugin[])],
})
