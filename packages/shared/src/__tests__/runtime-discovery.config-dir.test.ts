/**
 * POO-551：getElectronRuntimeDiscoveryPath 的两个分支。
 *
 * - 默认分支（不传 homeDir）跟随 POLO_AI_CONFIG_DIR：子进程里先把环境变量设好
 *   再求值模块（config/paths.ts 在加载瞬间绑定），断言返回
 *   <配置目录>/runtime/electron.json；
 * - 显式 homeDir 分支保持原行为：返回 <homeDir>/.polo-ai/runtime/electron.json
 *   （homeDir 是主目录语义，带 .polo-ai 一层；验收/测试注入用）。
 *
 * 写法参考 config-dir-derivation.test.ts 的 Bun.spawnSync(--eval) 用法。
 */
import { describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const RUNTIME_DISCOVERY_URL = pathToFileURL(
  join(import.meta.dir, '..', 'runtime-discovery.ts'),
).href

describe('getElectronRuntimeDiscoveryPath branches (POO-551)', () => {
  it('传 homeDir 时返回 <homeDir>/.polo-ai/runtime/electron.json（原行为原样保留）', async () => {
    const { getElectronRuntimeDiscoveryPath } = await import(RUNTIME_DISCOVERY_URL)
    expect(getElectronRuntimeDiscoveryPath({ homeDir: '/tmp/injected-home' })).toBe(
      join('/tmp/injected-home', '.polo-ai', 'runtime', 'electron.json'),
    )
  })

  it('默认分支（不传 homeDir）跟随 POLO_AI_CONFIG_DIR：子进程里设好后求值', () => {
    const configDir = mkdtempSync(join(tmpdir(), 'polo-runtime-discovery-'))
    try {
      const env: Record<string, string | undefined> = {
        ...process.env,
        POLO_AI_CONFIG_DIR: configDir,
      }
      delete env.POLO_AI_RUNTIME_DISCOVERY_FILE
      const run = Bun.spawnSync(
        [
          process.execPath,
          '--eval',
          `
            const { getElectronRuntimeDiscoveryPath } = await import('${RUNTIME_DISCOVERY_URL}');
            console.log(JSON.stringify({
              defaultPath: getElectronRuntimeDiscoveryPath(),
              homeDirPath: getElectronRuntimeDiscoveryPath({ homeDir: '/tmp/injected-home' }),
            }));
          `,
        ],
        { env, cwd: join(import.meta.dir, '..', '..', '..', '..'), stdout: 'pipe', stderr: 'pipe' },
      )
      expect(run.exitCode, run.stderr.toString()).toBe(0)
      const parsed = JSON.parse(run.stdout.toString().trim()) as {
        defaultPath: string
        homeDirPath: string
      }
      expect(parsed.defaultPath).toBe(join(configDir, 'runtime', 'electron.json'))
      expect(parsed.homeDirPath).toBe(join('/tmp/injected-home', '.polo-ai', 'runtime', 'electron.json'))
    } finally {
      rmSync(configDir, { recursive: true, force: true })
    }
  })
})
