import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'bun:test'
import { execFileSync } from 'node:child_process'

// docker CLI 不可用的环境（CNB runner 容器无 docker，POO-628 run cnb-0vb 实录）
// 显式跳过整个套件（GHA ubuntu 与 darwin 桌面有 docker 照跑）。
// fail-open 缓解标记（审查 P2-9）：跳过是本套件唯一一条 fail-open 面——Caddyfile
// 契约在跳过环境零验证，故落机读标记行 [SKIP-REASON]，泳道日志 grep 可见，
// 与静默跳过区分。
const dockerAvailable = (() => {
  try { execFileSync('docker', ['info'], { stdio: 'pipe', timeout: 15_000 }); return true } catch { return false }
})()
if (!dockerAvailable) console.error('[SKIP-REASON] docker unavailable — updates-static Caddy cache contract skipped (fail-open mitigated marker)')

async function docker(args: string[]): Promise<string> {
  const process = Bun.spawn(['docker', ...args], { stdout: 'pipe', stderr: 'pipe' })
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(process.stdout).text(),
    new Response(process.stderr).text(),
    process.exited,
  ])
  if (exitCode !== 0) throw new Error(`docker ${args[0]} failed: ${stderr}`)
  return stdout.trim()
}

describe.skipIf(!dockerAvailable)('updates-static Caddy cache contract', () => {
  it('revalidates every latest resource, caches only published releases, and hides publisher state', async () => {
    // POO-629 final round (wow2 colima evidence REVERSAL, 2026-12-30): colima
    // volume mounts are sensitive to the macOS /var ↔ /private/var TMPDIR
    // form, and WHICH form mounts correctly flipped across colima rebuilds.
    // Before the rebuild the RAW /var-form TMPDIR mounted an EMPTY directory
    // (every request 404 until the poll window exhausted) and a realpathSync
    // normalization to /private/var made it green; AFTER the rebuild the same
    // normalization went red (12.9 s, full poll window, all 404) while the
    // pre-normalization code ran green with the RAW confstr TMPDIR (76
    // expects) on the same machine — /var-form mounts, /private-form does
    // not. No single canonical form is safe across colima generations, so the
    // normalization is REVERTED: the mkdtemp value is used verbatim as the
    // fixture root and as the `-v ${root}` mount source. Local Docker Desktop
    // (dev machines) mounts BOTH forms either way — only colima gate machines
    // are form-sensitive. Known-issue (recorded, not fixed here): POO-535
    // (claude-delegate.test.ts:941) by design NEEDS the RAW /var-form TMPDIR
    // (it asserts non-canonical absolute paths are rewritten to the real
    // boundary), so the wow2 gate recipe must keep the native TMPDIR, and
    // POO-535 itself goes latent-red on machines whose TMPDIR is already
    // canonical — cross-machine candidate card.
    const root = await mkdtemp(join(tmpdir(), 'polo-updates-caddy-'))
    const latest = join(root, 'electron', 'latest')
    const incoming = join(root, 'electron', '.incoming', '1.0.0')
    const staging = join(root, 'electron', 'releases', '.1.0.0.staging-123')
    const published = join(root, 'electron', 'releases', '1.0.0')
    const invalidRelease = join(root, 'electron', 'releases', 'not-a-version')
    const temporaryLatest = join(root, 'electron', '.latest-123')
    const releaseJob = join(root, 'electron', '.jobs', '1.0.0')
    const caddyfile = join(process.cwd(), 'infra/updates-static/PoloCaddyfile')
    let containerId = ''
    try {
      await Promise.all([
        mkdir(latest, { recursive: true }),
        mkdir(incoming, { recursive: true }),
        mkdir(staging, { recursive: true }),
        mkdir(published, { recursive: true }),
        mkdir(invalidRelease, { recursive: true }),
        mkdir(temporaryLatest, { recursive: true }),
        mkdir(releaseJob, { recursive: true }),
        mkdir(join(root, 'electron', '.publisher.lock'), { recursive: true }),
        mkdir(join(temporaryLatest, 'nested'), { recursive: true }),
        mkdir(join(latest, '.publisher-state'), { recursive: true }),
        mkdir(join(published, '.publisher-state'), { recursive: true }),
        mkdir(join(published, 'nested', '.publisher-state'), { recursive: true }),
      ])
      await Promise.all([
        writeFile(join(latest, 'install-app.sh'), '#!/bin/sh\n'),
        writeFile(join(latest, 'latest-mac.yml'), 'version: 1.0.0\n'),
        writeFile(join(latest, 'latest.yml'), 'version: 1.0.0\n'),
        writeFile(join(latest, 'latest-linux.yml'), 'version: 1.0.0\n'),
        writeFile(join(latest, 'release-contract.json'), '{}\n'),
        writeFile(join(latest, 'Polo-AI-x64.zip'), 'macOS update ZIP'),
        writeFile(join(latest, 'Polo-AI-x64.dmg'), 'macOS installer'),
        writeFile(join(latest, 'Polo-AI-x64.exe'), 'windows installer'),
        writeFile(join(latest, 'Polo-AI-x64.AppImage'), 'linux installer'),
        writeFile(join(incoming, 'release-contract.json'), 'private incoming'),
        writeFile(join(staging, 'Polo-AI-x64.exe'), 'private staging'),
        writeFile(join(published, 'Polo-AI-x64.zip'), 'published macOS update ZIP'),
        writeFile(join(invalidRelease, 'Polo-AI-x64.zip'), 'unpublished release-like directory'),
        writeFile(join(root, 'electron', '.publisher.lock', 'owner.json'), 'private lock owner'),
        writeFile(join(temporaryLatest, 'release-contract.json'), 'private temporary latest'),
        writeFile(join(temporaryLatest, 'nested', 'state.json'), 'private temporary latest child'),
        writeFile(join(latest, '.publisher-state', 'state.json'), 'private latest child'),
        writeFile(join(published, '.publisher-state', 'state.json'), 'private release child'),
        writeFile(join(published, 'nested', '.publisher-state', 'state.json'), 'private nested release child'),
        writeFile(join(root, 'electron', '.rollback-1.0.0.json'), 'private rollback'),
        writeFile(join(root, 'electron', '.confirmed-1.0.0.json'), 'private confirmation'),
        writeFile(join(releaseJob, 'state.json'), 'private job state'),
      ])
      containerId = await docker([
        'run', '-d', '--rm', '-p', '127.0.0.1::8080',
        '-v', `${root}:/data/releases:ro`,
        '-v', `${caddyfile}:/etc/caddy/Caddyfile:ro`,
        'caddy:2.10-alpine',
      ])
      const port = (await docker(['port', containerId, '8080/tcp'])).split(':').at(-1)
      if (!port) throw new Error('Docker did not expose Caddy port 8080')
      const baseUrl = `http://127.0.0.1:${port}/electron/latest`
      let response: Response | undefined
      // POO-595 (2026-12-30): poll budget raised 20×50ms → 120×100ms. Under
      // ambient CPU contention (Docker resident on the gate machine) the
      // caddy:2.10-alpine image pull/start exceeded the old 1s poll window and
      // the readiness check went undefined (gate-blocking flake, GT-RN-05
      // adjudication); the contract assertions themselves are unchanged.
      for (let attempt = 0; attempt < 120; attempt += 1) {
        try {
          response = await fetch(`${baseUrl}/release-contract.json`, { method: 'HEAD' })
          if (response.ok) break
        } catch {
          // Caddy may still be starting (or the image is still being pulled).
        }
        await Bun.sleep(100)
      }
      expect(response?.ok).toBe(true)
      const serviceRoot = `http://127.0.0.1:${port}`
      for (const name of [
        'install-app.sh',
        'latest-mac.yml',
        'latest.yml',
        'latest-linux.yml',
        'release-contract.json',
        'Polo-AI-x64.zip',
        'Polo-AI-x64.dmg',
        'Polo-AI-x64.exe',
        'Polo-AI-x64.AppImage',
      ]) {
        for (const method of ['GET', 'HEAD']) {
          const response = await fetch(`${baseUrl}/${name}`, { method })
          expect(response.ok).toBe(true)
          expect(response.headers.get('cache-control')).toContain('no-cache')
        }
      }
      for (const method of ['GET', 'HEAD']) {
        const response = await fetch(
          `${serviceRoot}/electron/releases/1.0.0/Polo-AI-x64.zip`,
          { method },
        )
        expect(response.ok).toBe(true)
        expect(response.headers.get('cache-control')).toContain('public, max-age=31536000, immutable')
      }
      for (const path of [
        '/electron/.incoming/1.0.0/release-contract.json',
        '/electron/releases/.1.0.0.staging-123/Polo-AI-x64.exe',
        '/electron/.publisher.lock',
        '/electron/.publisher.lock/owner.json',
        '/electron/.latest-123/release-contract.json',
        '/electron/.latest-123/nested/state.json',
        '/electron/latest/.publisher-state/state.json',
        '/electron/.rollback-1.0.0.json',
        '/electron/.jobs/1.0.0/state.json',
        '/electron/.confirmed-1.0.0.json',
        '/electron/releases/1.0.0/.publisher-state/state.json',
        '/electron/releases/1.0.0/nested/.publisher-state/state.json',
        '/electron/releases/not-a-version/Polo-AI-x64.zip',
      ]) {
        for (const method of ['GET', 'HEAD']) {
          const response = await fetch(`${serviceRoot}${path}`, { method })
          expect(response.status).toBe(404)
        }
      }
      for (const method of ['POST', 'PUT', 'DELETE']) {
        expect((await fetch(`${baseUrl}/install-app.sh`, { method })).status).toBe(405)
        expect((await fetch(
          `${serviceRoot}/electron/releases/1.0.0/Polo-AI-x64.zip`,
          { method },
        )).status).toBe(405)
        expect((await fetch(
          `${serviceRoot}/electron/.jobs/1.0.0/state.json`,
          { method },
        )).status).toBe(404)
      }
    } finally {
      if (containerId) await docker(['rm', '-f', containerId])
      await rm(root, { recursive: true, force: true })
    }
  }, 60_000)
})
