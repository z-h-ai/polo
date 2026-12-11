/**
 * Environment closure for question-edit-popover-scope.test.ts (POO-333 组E).
 *
 * Imported as the FIRST module of that test file: ES module evaluation is
 * depth-first in declaration order, so this body runs before every product
 * import of the test file and `config/paths.ts` captures THIS sandbox as
 * CONFIG_DIR. Without it the config storage falls back to the process HOME
 * (`~/.polo-ai`), which only works on a developer machine that already ran
 * the app — a plain `env -i` run fails with "config-defaults.json not found".
 *
 * The sandbox mirrors the app's own first-launch layout: the repo's bundled
 * config-defaults.json is copied in, exactly like the existing
 * assistant-scoped-connection.isolated.ts closure does.
 */
import { copyFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll } from 'bun:test'

const sandboxConfigDir = mkdtempSync(join(tmpdir(), 'rpc-question-scope-config-'))
const previousConfigDir = process.env.POLO_AI_CONFIG_DIR

process.env.POLO_AI_CONFIG_DIR = sandboxConfigDir
mkdirSync(sandboxConfigDir, { recursive: true })
// Import.meta.dir = packages/server-core/src/handlers/rpc/__tests__ → repo root is 6 up.
const repoConfigDefaults = join(import.meta.dir, '../../../../../../', 'apps', 'electron', 'resources', 'config-defaults.json')
copyFileSync(repoConfigDefaults, join(sandboxConfigDir, 'config-defaults.json'))

afterAll(() => {
  if (previousConfigDir === undefined) delete process.env.POLO_AI_CONFIG_DIR
  else process.env.POLO_AI_CONFIG_DIR = previousConfigDir
  rmSync(sandboxConfigDir, { recursive: true, force: true })
})

export const rpcQuestionScopeConfigDir = sandboxConfigDir
