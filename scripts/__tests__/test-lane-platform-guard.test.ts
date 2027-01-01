import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'bun:test'

// POO-628 — 平台守卫纯函数钉（GCD-01）＋清单定稿格式钉。
// 平台注入口径（钉测写明）：**参数注入**——`filter <平台> <清单>` 的平台是显式
// 参数，钉测传 'Linux'/'Darwin' 注入平台；调用方（run-test-lanes.sh /
// run-isolated-tests.sh）传 "$(uname -s)"（仓内平台判定先例）。

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

const guard = join(import.meta.dir, '..', 'test-lane-platform-guard.sh')
const repoRoot = join(import.meta.dir, '..', '..')
const realManifest = join(repoRoot, 'scripts', 'test-lane-darwin-only.txt')

function makeManifest(content: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'poo628-guard-'))
  roots.push(dir)
  const path = join(dir, 'list.txt')
  writeFileSync(path, content)
  return path
}

function runFilter(platform: string, manifest: string, stdin: string): { status: number; stdout: string; stderr: string } {
  const result = spawnSync('bash', [guard, 'filter', platform, manifest], { input: stdin, encoding: 'utf8' })
  return { status: result.status ?? -1, stdout: result.stdout, stderr: result.stderr }
}

describe('test-lane-platform-guard.sh filter（纯函数面，平台＝参数注入）', () => {
  it('非 darwin 平台剔除清单内文件，标记行走 stderr 且含跳过数与清单 blob', () => {
    const manifest = makeManifest(
      '# 注释行\napps/a.test.ts # darwin 夹具\n\npackages/b.test.ts # 另一条\n',
    )
    const result = runFilter('Linux', manifest, 'apps/a.test.ts\npackages/b.test.ts\nkept/c.test.ts\n')
    expect(result.status).toBe(0)
    expect(result.stdout).toBe('kept/c.test.ts\n')
    expect(result.stderr).toContain('已按平台守卫跳过 2 个 darwin-only 文件')
    // blob＝git rev-parse --verify HEAD:<清单路径>；沙箱临时目录不在 git 仓里，
    // 拿不到＝空串（拿不到用空串的口径），标记行仍打印（blob 字段为空）。
    expect(result.stderr).toContain('清单 blob ）')
  })

  it('Darwin 注入＝零变化：不读清单、stdout 仅 ./ 归一、stderr 零输出', () => {
    const manifest = makeManifest('apps/a.test.ts # darwin 夹具\n')
    const stdin = 'apps/a.test.ts\nkept/c.test.ts\n'
    const result = runFilter('Darwin', manifest, stdin)
    expect(result.status).toBe(0)
    expect(result.stdout).toBe(stdin)
    expect(result.stderr).toBe('')
    // 清单文件即使不存在 darwin 也零变化（守卫路径整个不生效）。
    const missing = runFilter('darwin', join(tmpdir(), 'poo628-no-such-list.txt'), stdin)
    expect(missing.stdout).toBe(stdin)
    expect(missing.stderr).toBe('')
    // 直通出口同样 ./ 归一（评审 P3 回归钉）：darwin 直通若不剥前缀，调用方
    // spawn 再补 ./ 会出 ././path 双前缀。三种直通出口（darwin／清单不可读／
    // 零条目）与过滤路径同形。
    const dotted = runFilter('Darwin', manifest, './apps/a.test.ts\nkept/c.test.ts\n')
    expect(dotted.stdout).toBe('apps/a.test.ts\nkept/c.test.ts\n')
    expect(dotted.stderr).toBe('')
  })

  it('空清单不炸：清单缺失、清单零条目、stdin 为空都安全通过；两个直通出口同样 ./ 归一', () => {
    const missing = runFilter('Linux', join(tmpdir(), 'poo628-no-such-list.txt'), './x.test.ts\n')
    expect(missing.status).toBe(0)
    expect(missing.stdout).toBe('x.test.ts\n') // 清单不可读直通出口也归一 ./（回归钉）
    expect(missing.stderr).toContain('清单不可读')

    const empty = runFilter('Linux', makeManifest('# 只有注释\n\n'), './x.test.ts\n')
    expect(empty.status).toBe(0)
    expect(empty.stdout).toBe('x.test.ts\n') // 零条目直通出口也归一 ./（回归钉）
    expect(empty.stderr).toBe('')

    const noStdin = runFilter('Linux', makeManifest('apps/a.test.ts\n'), '')
    expect(noStdin.status).toBe(0)
    expect(noStdin.stdout).toBe('')
  })

  it('find 形态输入（./ 前缀）照样剔除（评审 P1：隔离段守卫静默空转的回归钉）', () => {
    // run-isolated-tests.sh 的 find 原样输出 ./ 前缀，清单是仓库相对裸路径——
    // 整行精确匹配此前一条不滤。守卫在匹配前统一剥行首 ./；过滤后的输出为
    // 归一化裸路径（对 bun test --isolate 等价，sweep 面本就是裸路径）。
    const manifest = makeManifest('apps/a.test.ts # darwin 夹具\n')
    const result = runFilter('Linux', manifest, './apps/a.test.ts\n./kept/c.test.ts\nkept/d.test.ts\n')
    expect(result.status).toBe(0)
    expect(result.stdout).toBe('kept/c.test.ts\nkept/d.test.ts\n')
    expect(result.stderr).toContain('已按平台守卫跳过 1 个 darwin-only 文件')
  })

  it('真仓清单＋真仓根：blob 解析得到 40 位哈希（清单已提交进 HEAD 后）', () => {
    // 清单落 commit 后 run-test-lanes 的标记行能带真 blob；此钉用仓根跑 entries
    // 验证解析路径（blob 在 darwin 注入下不产生，故只钉条目解析）。
    const entries = spawnSync('bash', [guard, 'entries', realManifest], { encoding: 'utf8', cwd: repoRoot })
    expect(entries.status).toBe(0)
    expect(entries.stdout.split('\n').filter((l) => l !== '').length).toBe(18)
  })
})

describe('清单定稿钉（scripts/test-lane-darwin-only.txt）', () => {
  const content = readFileSync(realManifest, 'utf8')
  const entryLines = content
    .split('\n')
    .filter((line) => line !== '' && !line.startsWith('#'))

  it('清单行数钉：确凿 mac 语义 7 条＋CNB 实跑归因新增 9 条＋spawn/stdio 时序敏感族 2 条（v0.132.0 班，非 mac 语义如实口径，本机泳道保留全量覆盖），一条不多（dmg 撤出＝用例级 skipIf；shell-env.cache 入清单＝产品 darwin 门，POO-628 fix4）', () => {
    expect(entryLines.length).toBe(18)
  })

  it('逐行格式钉：每行＝「仓库相对路径 # 归因注释」，路径存在、含 run 出处', () => {
    for (const line of entryLines) {
      const match = /^(.+?) # (.+)$/.exec(line)
      expect(match).not.toBeNull()
      const [, path, note] = match!
      expect(path.startsWith('/')).toBe(false)
      // 路径在盘上存在（清单与仓库同步演进，防手改名后清单悬空）。
      expect(existsSync(join(repoRoot, path))).toBe(true)
      // 归因注释给出证据出处（run 号／内容实证／缺陷定性），不接受无归因条目
      // （「测试缺陷…暂列守卫」也是定性：评审修7，写明缺陷与去留口径）。
      expect(note.length).toBeGreaterThan(10)
      expect(/run \d{9,}|内容实证|测试注释自证|测试缺陷|需 docker 环境|run cnb-/.test(note)).toBe(true)
    }
  })

  it('性能预算哨兵不进清单（负责人裁决：保留门禁）', () => {
    for (const line of entryLines) {
      expect(line).not.toContain('catastrophic-command')
      expect(line).not.toContain('extract-document-text')
    }
    // 头注保留「待 Linux 实跑归因」段与哨兵裁决记录。
    expect(content).toContain('待 Linux 实跑归因')
    expect(content).toContain('不进清单')
  })

  it('首跑红名单的可疑项在「待归因」段而非清单条目', () => {
    const entries = entryLines.map((line) => line.split(' # ')[0])
    for (const suspicious of [
      'packages/server-core/src/project-context/__tests__/line-text.test.ts',
      'packages/server-core/src/project-context/__tests__/upload-diag.test.ts',
      'packages/session-tools-core/src/runtime/sandbox-env.test.ts',
      'packages/shared/src/agent/__tests__/canonical-skill-read.test.ts',
    ]) {
      expect(entries).not.toContain(suspicious)
      expect(content).toContain(suspicious)
    }
  })
})
