/**
 * POO-551：terminal-integration 状态文件路径的默认分支（不传 homeDir）。
 *
 * 该文件的现有测试全部注入了 homeDir；这里在子进程里只设 POLO_AI_CONFIG_DIR
 * （并确保 POLO_AI_TERMINAL_HOME 不在），保证 config/paths.ts 在环境变量设好
 * 之后才被求值，断言状态文件读写都落在配置目录下，绝不碰本机真实档案。
 *
 * 覆盖面说明：导出的轻量读写入口只有 promptStatePath 一对
 * （setTerminalSetupDismissed / wasTerminalSetupDismissed，terminal-setup.json）。
 * 写 terminal-integration.json 的 writeState 只在安装链路内部调用、没有轻量
 * 导出入口（安装链路会改真实 shell profile，不能在无 homeDir 注入下调用），
 * 因此用「配置目录里不出现 terminal-integration.json」断言默认分支不乱写，
 * 该文件的完整读写行为仍由注入 homeDir 的现有测试覆盖。
 *
 * Run per-file: `bun test apps/electron/src/main/__tests__/terminal-integration.config-dir.test.ts`
 */
import { describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const TERMINAL_INTEGRATION_URL = pathToFileURL(
  join(import.meta.dir, '..', 'terminal-integration.ts'),
).href
const REPO_ROOT = join(import.meta.dir, '..', '..', '..', '..', '..')

describe('terminal-integration state paths follow POLO_AI_CONFIG_DIR (POO-551)', () => {
  it('默认分支（不传 homeDir）：terminal-setup.json 读写都落在配置目录下', () => {
    const configDir = mkdtempSync(join(tmpdir(), 'polo-terminal-cfgdir-'))
    // POO-551 复审：HOME/USERPROFILE 也指到一次性目录——默认分支若回归
    // homedir()，写入先落在临时档案里，断言失败时也绝不碰本机真实 ~/.polo-ai。
    const fakeHome = mkdtempSync(join(tmpdir(), 'polo-terminal-home-'))
    try {
      const env: Record<string, string | undefined> = {
        ...process.env,
        POLO_AI_CONFIG_DIR: configDir,
        HOME: fakeHome,
        USERPROFILE: fakeHome,
      }
      delete env.POLO_AI_TERMINAL_HOME
      const run = Bun.spawnSync(
        [
          process.execPath,
          '--eval',
          `
            const { existsSync, readFileSync } = await import('node:fs');
            const { join } = await import('node:path');
            const mod = await import('${TERMINAL_INTEGRATION_URL}');
            const before = mod.wasTerminalSetupDismissed({});
            mod.setTerminalSetupDismissed({}, true);
            const setupFile = join(process.env.POLO_AI_CONFIG_DIR, 'terminal-setup.json');
            console.log(JSON.stringify({
              before,
              after: mod.wasTerminalSetupDismissed({}),
              setupFileExists: existsSync(setupFile),
              setupFileDismissed: JSON.parse(readFileSync(setupFile, 'utf8')).dismissed,
              stateFileExists: existsSync(join(process.env.POLO_AI_CONFIG_DIR, 'terminal-integration.json')),
            }));
          `,
        ],
        { env, cwd: REPO_ROOT, stdout: 'pipe', stderr: 'pipe' },
      )
      expect(run.exitCode, run.stderr.toString()).toBe(0)
      const parsed = JSON.parse(run.stdout.toString().trim()) as {
        before: boolean
        after: boolean
        setupFileExists: boolean
        setupFileDismissed: boolean
        stateFileExists: boolean
      }
      // 写之前读：文件不存在，返回 false（不抛错）。
      expect(parsed.before).toBe(false)
      // 写之后读：写进的是配置目录里的那份。
      expect(parsed.after).toBe(true)
      expect(parsed.setupFileExists).toBe(true)
      expect(parsed.setupFileDismissed).toBe(true)
      // 另一个状态文件（terminal-integration.json）不该被轻量入口碰出来。
      expect(parsed.stateFileExists).toBe(false)
    } finally {
      rmSync(configDir, { recursive: true, force: true })
      rmSync(fakeHome, { recursive: true, force: true })
    }
  })
})
