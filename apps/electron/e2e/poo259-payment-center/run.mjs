/**
 * Entry point: builds the harness (build.mjs), picks two FREE loopback ports
 * (admin stub + outside origin), writes the isolated config dir with
 * config.json { adminUrl: http://127.0.0.1:<adminPort> }, then spawns Electron
 * against the compiled main.cjs with POLO_AI_CONFIG_DIR /
 * POLO_AI_SHARED_CREDENTIALS_DIR isolated into the build dir. Exit code 0 =
 * every check passed (minimal scenario + spike assertions). Evidence:
 * $POO259_EVIDENCE_DIR (default /tmp/poo259-payment-center/evidence).
 */
import { createRequire } from 'node:module'
import { spawn, execSync } from 'node:child_process'
import { join, dirname } from 'node:path'
import { mkdirSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import net from 'node:net'

const here = dirname(fileURLToPath(import.meta.url))
const repo = join(here, '..', '..', '..', '..')
const require = createRequire(join(repo, 'package.json'))
const build = process.env.POO259_BUILD_DIR || '/tmp/poo259-payment-center/build'
const evidence = process.env.POO259_EVIDENCE_DIR || '/tmp/poo259-payment-center/evidence'
mkdirSync(evidence, { recursive: true })

await import('./build.mjs')

/** Dynamically pick a free loopback port (never clash with other harnesses). */
function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer()
    server.on('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address()
      server.close(() => resolve(port))
    })
  })
}

const adminPort = await freePort()
const outsidePort = await freePort()
if (adminPort === outsidePort) throw new Error('port collision inside harness')

// Isolated config dir read by packages/shared config/paths.ts via
// POLO_AI_CONFIG_DIR; config.adminUrl is read by getAdminUrl() (config/storage.ts).
const configDir = join(build, 'config')
writeFileSync(join(configDir, 'config.json'), JSON.stringify({ adminUrl: `http://127.0.0.1:${adminPort}` }, null, 2))
writeFileSync(join(configDir, 'config-defaults.json'), JSON.stringify({ defaults: { adminUrl: `http://127.0.0.1:${adminPort}` } }, null, 2))

let sourceRef = process.env.POO259_SOURCE_REF || 'unknown'
try {
  if (!process.env.POO259_SOURCE_REF) sourceRef = execSync('git rev-parse HEAD', { cwd: repo, stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim()
} catch {}

const exe = require('electron')
const child = spawn(exe, [join(build, 'main.cjs')], {
  cwd: build,
  stdio: 'inherit',
  env: {
    ...process.env,
    POO259_BUILD_DIR: build,
    POO259_EVIDENCE_DIR: evidence,
    POO259_SOURCE_REF: sourceRef,
    POO259_REPO_ROOT: repo,
    POO259_ADMIN_PORT: String(adminPort),
    POO259_OUTSIDE_PORT: String(outsidePort),
    POLO_AI_CONFIG_DIR: configDir,
    POLO_AI_SHARED_CREDENTIALS_DIR: join(build, 'credentials'),
    ELECTRON_ENABLE_LOGGING: '1',
  },
})
child.on('exit', (code, signal) => {
  console.log(`[poo259-payment-center] electron exit code=${code} signal=${signal} (admin :${adminPort}, outside :${outsidePort})`)
  process.exit(code ?? 1)
})
