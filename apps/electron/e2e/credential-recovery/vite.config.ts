/**
 * Production renderer build (apps/electron/vite.config.ts) for the E2E, plus a
 * resolver that keeps `@polo-ai/*` imports on THIS tree's workspace packages
 * (see workspace-packages.ts). Output stays apps/electron/dist/renderer.
 */
import { join } from 'node:path'
import { defineConfig, type Plugin } from 'vite'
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

export default defineConfig({
  ...baseConfig,
  plugins: [resolveWorkspacePackages, ...(baseConfig.plugins as Plugin[])],
})
