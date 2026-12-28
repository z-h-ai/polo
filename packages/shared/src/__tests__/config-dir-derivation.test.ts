/**
 * POO-551 / HCP-04：配置目录派生的行为验证（文件内自算的拦截器模块）。
 *
 * - interceptor-common.ts 在子进程里随 POLO_AI_CONFIG_DIR 派生 CONFIG_FILE /
 *   LOG_DIR（它必须与 config/paths.ts 保持一致）；
 * - 未设置 POLO_AI_CONFIG_DIR 时，config/paths.ts 的默认值仍是
 *   join(homedir(), '.polo-ai')——纯字符串比较，不访问本机真实档案。该子进程
 *   只导入 config/paths.ts（无副作用的叶子模块），绝不导入
 *   interceptor-common.ts（它在模块加载时会创建日志目录）。
 *
 * 写法参考 home-quick-access.test.ts 的 Bun.spawnSync(--eval) 用法。
 */
import { describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const INTERCEPTOR_COMMON_URL = pathToFileURL(
  join(import.meta.dir, '..', 'interceptor-common.ts'),
).href
const CONFIG_PATHS_URL = pathToFileURL(
  join(import.meta.dir, '..', 'config', 'paths.ts'),
).href

describe('config dir derivation (POO-551 HCP-04)', () => {
  it('interceptor-common 随 POLO_AI_CONFIG_DIR 派生 CONFIG_FILE 与 LOG_DIR', () => {
    const configDir = mkdtempSync(join(tmpdir(), 'polo-config-derive-'))
    try {
      const run = Bun.spawnSync(
        [
          process.execPath,
          '--eval',
          `
            const mod = await import('${INTERCEPTOR_COMMON_URL}');
            console.log(JSON.stringify({ configFile: mod.CONFIG_FILE, logDir: mod.LOG_DIR }));
          `,
        ],
        {
          env: {
            ...process.env,
            POLO_AI_CONFIG_DIR: configDir,
            // HOME/USERPROFILE 也指到同一个临时目录：将来若模块回归成用
            // homedir() 自算，子进程加载时创建日志目录也不会碰到真实档案。
            HOME: configDir,
            USERPROFILE: configDir,
          },
          stdout: 'pipe',
          stderr: 'pipe',
        },
      )
      expect(run.exitCode, run.stderr.toString()).toBe(0)
      const parsed = JSON.parse(run.stdout.toString().trim()) as {
        configFile: string
        logDir: string
      }
      expect(parsed.configFile).toBe(join(configDir, 'config.json'))
      expect(parsed.logDir).toBe(join(configDir, 'logs'))
    } finally {
      rmSync(configDir, { recursive: true, force: true })
    }
  })

  it('未设置 POLO_AI_CONFIG_DIR 时 config/paths.ts 的默认值仍是 ~/.polo-ai（纯字符串比较）', () => {
    const env = { ...process.env }
    delete env.POLO_AI_CONFIG_DIR
    // POO-579 U1：这个探针断言的是产品进程的默认值公式。摘掉测试链路标记——
    // 带标记的进程解析到真实默认目录会按机器闸拒绝（这正是 U1 的行为），不该
    // 由纯字符串比较的探针来扛。
    delete env.POLO_AI_REAL_CONFIG_GUARD
    const run = Bun.spawnSync(
      [
        process.execPath,
        '--eval',
        `
          const { CONFIG_DIR } = await import('${CONFIG_PATHS_URL}');
          console.log(CONFIG_DIR);
        `,
      ],
      {
        env,
        stdout: 'pipe',
        stderr: 'pipe',
      },
    )
    expect(run.exitCode, run.stderr.toString()).toBe(0)
    expect(run.stdout.toString().trim()).toBe(join(homedir(), '.polo-ai'))
  })
})
