import { realpathSync } from 'node:fs'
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
    // fixture root and as the `-v ${root}` mount source. (superseded by
    // POO-634: the mount source may now be the realpath physical form — see
    // the two-form mount canary below.) Local Docker Desktop
    // (dev machines) mounts BOTH forms either way — only colima gate machines
    // are form-sensitive. Known-issue (recorded, not fixed here): POO-535
    // (claude-delegate.test.ts:941) by design NEEDS the RAW /var-form TMPDIR
    // (it asserts non-canonical absolute paths are rewritten to the real
    // boundary), so the wow2 gate recipe must keep the native TMPDIR
    // (superseded by POO-634: release-gate.sh self-pins TMPDIR and this
    // test's canary adapts the mount form per machine — no manual recipe
    // needed), and POO-535 itself goes latent-red on machines whose TMPDIR
    // is already canonical — cross-machine candidate card.
    //
    // POO-634 根因更新（2026-12-30，wow2 一手探针实证）：上面「哪代 colima 哪种
    // 形态能挂」的真根因＝colima VM 只挂 /private/* 与 ~，而 macOS 侧 tmpdir()
    // 可能给出符号/非规范路径形态（/tmp、/var/folders），该形态在 VM 内无视图，
    // 容器内挂载点落空 → 夹具挂载为空目录 → 满窗 404。colima 挂载代际已两次翻转
    // （/var 通 ↔ /private 通），任何单一静态形态都跨代际不稳，故上面「REVERTED
    // 归还原值」再进一步：起容器前先跑双形态挂载 canary——tmpdir() 原值挂 /p/a、
    // realpath 物理形态挂 /p/b，release-contract.json 在哪侧可见就选哪侧作真
    // 运行的挂载源；两侧都不可见（none）或 docker 报错一律显式红，不 fail-open。
    // Docker Desktop 两形态都通 → canary 恒选 a（原值），本机行为零变化。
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
      // POO-634 双形态挂载 canary（复用 docker() helper）：tmpdir() 原值与 realpath
      // 物理形态各挂一签，探测夹具真实文件 electron/latest/release-contract.json
      // 在容器内哪侧可见。canary 的 docker 调用报错（镜像缺失/daemon 故障/挂载规格
      // 被拒）与 none 同走显式红路径（throw 文本区分病因），绝不 fail-open 拿空挂载
      // 去满窗 404。
      const rootPhys = realpathSync(root)
      let mountSource = ''
      let canaryError = ''
      try {
        const side = await docker([
          'run', '--rm', '--entrypoint', '/bin/sh',
          '-v', `${root}:/p/a:ro`, '-v', `${rootPhys}:/p/b:ro`,
          'caddy:2.10-alpine', '-c',
          '[ -f /p/a/electron/latest/release-contract.json ] && printf a || { [ -f /p/b/electron/latest/release-contract.json ] && printf b || printf none; }',
        ])
        if (side === 'a') mountSource = root
        else if (side === 'b') mountSource = rootPhys
      } catch (err) {
        // docker 报错 → mountSource 保持空串，走下方显式红路径；但保留错误原文
        // （滤掉镜像平台 WARNING 前置行再截断，防真病因被头部截断吃掉——
        // 审查 R2 nit：挂载源被拒报错 396 字里 WARNING 行占 141 字前置），
        // 与真 none 区分开，泳道日志 grep [MOUNT-FORM] 直接可判病因。
        canaryError = (err instanceof Error ? err.message : String(err))
          .split('\n')
          .filter((line) => !line.includes("WARNING: The requested image's platform"))
          .join('\n')
      }
      if (!mountSource) {
        if (canaryError) {
          throw new Error(
            `[MOUNT-FORM] canary docker 调用失败：${canaryError.slice(0, 200)}` +
            '（镜像未拉取/daemon 故障/挂载规格被拒都会走这里；' +
            'docker info / docker pull caddy:2.10-alpine 先查）',
          )
        }
        throw new Error(
          `[MOUNT-FORM] 挂载形态 canary 两侧都不通（none）：tmpdir() 原值 ${root} 与 realpath 物理形态 ${rootPhys} ` +
          '在容器内都看不到 electron/latest/release-contract.json（判据＝caddy:2.10-alpine 探针 [ -f ... ]）。' +
          '请检查 Docker 挂载配置：colima 需共享 /private/var/folders 与 /private/tmp（colima.yaml 可核），' +
          'Docker Desktop 需 File Sharing 覆盖上述路径。',
        )
      }
      console.log(`[MOUNT-FORM] ${mountSource === root ? 'tmpdir() 原值' : 'realpath 物理形态'} → ${mountSource}`)
      containerId = await docker([
        'run', '-d', '--rm', '-p', '127.0.0.1::8080',
        '-v', `${mountSource}:/data/releases:ro`,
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
