import { afterEach, describe, expect, it } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'

const roots: string[] = []

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

const REPO_SCRIPTS = join(import.meta.dir, '..')

/**
 * POO-595 假泳道解释器：调用记录写 FAKE_BUN_LOG（一行一次调用，含完整参数）；
 * 按被测文件名分支出挂死/恒红/flaky/慢/杀父进程等行为（PFR 夹具）。
 */
const FAKE_BUN_BODY = [
  '#!/bin/bash',
  'echo "invoked: $*" >> "$FAKE_BUN_LOG"',
  // POO-595 PFR-10：模拟会读 stdin 的测试子进程（CLI/驱动交互类）。
  'if [ -n "${FAKE_SLURP_STDIN:-}" ]; then cat > /dev/null 2>/dev/null; fi',
  'case "$*" in',
  '  *zz-hang*)',
  '    [ -n "${FAKE_HANG_IGNORE_TERM:-}" ] && trap \'\' TERM',
  '    "$FAKE_HANG_CHILD" &',
  '    sleep 600',
  '    ;;',
  '  *zz-red*)',
  '    exit 1',
  '    ;;',
  '  *zz-flaky*)',
  '    n="$(cat "$FAKE_FLAKY_COUNT" 2>/dev/null || echo 0)"',
  '    n=$((n + 1))',
  '    echo "$n" > "$FAKE_FLAKY_COUNT"',
  '    [ "$n" -ge "${FAKE_FLAKY_GREEN_AT:-2}" ] && exit 0',
  '    exit 1',
  '    ;;',
  '  *zz-slow*)',
  '    sleep "${FAKE_SLOW_SECS:-1}"',
  '    exit 0',
  '    ;;',
  '  *zz-killparent*)',
  '    # R5 不变量：bun 是执行器 worker 子 shell 的直接子进程；不符 exit 3 显式失败',
  // 父进程核验跨平台：ps（darwin/GHA）缺失时回退 /proc/$PPID/cmdline
  // （linux；CNB runner 镜像 node:22-bookworm-slim 无 procps，CNB run cnb-2bo-1kb41jlt4）。
  '    parent_cmd="$(ps -o command= -p "$PPID" 2>/dev/null || tr "\0" " " < "/proc/$PPID/cmdline" 2>/dev/null || echo "")"',
  '    if ! printf "%s" "$parent_cmd" | grep -q "run-tests-per-file.sh"; then',
  '      echo "PFR-06 invariant broken: parent=$parent_cmd" >> "$FAKE_BUN_LOG"',
  '      exit 3',
  '    fi',
  '    kill -9 "$PPID"',
  '    exit 0',
  '    ;;',
  '  *)',
  '    exit 0',
  '    ;;',
  'esac',
  '',
].join('\n')

/** 挂死子进程夹具：sleep 600，cmdline 含唯一路径（pgrep -f 残留检查的锚点）。 */
const HANG_CHILD_BODY = '#!/bin/bash\nsleep 600\n'

interface PfrSandbox {
  root: string
  script: string
  fakeBun: string
  hangChild: string
  fakeLog: string
}

/** 沙箱：mkdtemp + 拷执行器 + 假 bun + 挂死夹具（手法沿用 gate-cache.test.ts）。 */
function makeSandbox(label: string): PfrSandbox {
  const root = mkdtempSync(join(tmpdir(), 'pfr-' + label + '-'))
  roots.push(root)
  const scripts = join(root, 'scripts')
  mkdirSync(scripts, { recursive: true })
  const script = join(scripts, 'run-tests-per-file.sh')
  copyFileSync(join(REPO_SCRIPTS, 'run-tests-per-file.sh'), script)
  const fakebin = join(root, 'fakebin')
  mkdirSync(fakebin, { recursive: true })
  const fakeBun = join(fakebin, 'poo-fake-bun')
  writeFileSync(fakeBun, FAKE_BUN_BODY)
  chmodSync(fakeBun, 0o755)
  const hangChild = join(fakebin, 'poo595-hang')
  writeFileSync(hangChild, HANG_CHILD_BODY)
  chmodSync(hangChild, 0o755)
  return { root, script, fakeBun, hangChild, fakeLog: join(root, 'fake-invocations.log') }
}

interface ExecResult {
  status: number | null
  stdout: string
  stderr: string
  invocations: string[]
}

function runExecutor(
  sandbox: PfrSandbox,
  manifest: string | { stdin: string },
  extraEnv: Record<string, string> = {},
  timeoutMs = 120_000,
): ExecResult {
  const fakeLog = sandbox.fakeLog
  rmSync(fakeLog, { force: true })
  const logDir = join(sandbox.root, 'logs')
  rmSync(logDir, { recursive: true, force: true })
  let listArg: string
  let stdinArg: string | undefined
  if (typeof manifest === 'string') {
    listArg = join(sandbox.root, 'manifest.txt')
    writeFileSync(listArg, manifest)
  } else {
    listArg = '-'
    stdinArg = manifest.stdin
  }
  const res = spawnSync(
    'bash',
    [sandbox.script, '--list', listArg, '--worktree', sandbox.root, '--log-dir', logDir],
    {
      encoding: 'utf8',
      timeout: timeoutMs,
      killSignal: 'SIGTERM',
      input: stdinArg,
      env: {
        ...process.env,
        POO_LANE_TEST_BIN: sandbox.fakeBun,
        FAKE_BUN_LOG: fakeLog,
        FAKE_HANG_CHILD: sandbox.hangChild,
        ...extraEnv,
      },
    },
  )
  const invocations = existsSync(fakeLog)
    ? readFileSync(fakeLog, 'utf8').trim().split('\n').filter(Boolean)
    : []
  return { status: res.status, stdout: res.stdout ?? '', stderr: res.stderr ?? '', invocations }
}

function readResults(sandbox: PfrSandbox): Array<Record<string, string>> {
  const tsv = readFileSync(join(sandbox.root, 'logs', 'results.tsv'), 'utf8')
  return tsv
    .split('\n')
    .filter((line) => line !== '' && !line.startsWith('#'))
    .map((line) => {
      const [seq, path, final, attempts, first, last] = line.split('\t')
      return { seq: seq ?? '', path: path ?? '', final: final ?? '', attempts: attempts ?? '', first: first ?? '', last: last ?? '' }
    })
}

/** 残留检查：pgrep -f 唯一路径（沙箱根），不按进程名杀也不按进程名查全机。 */
function pgrepResiduals(sandbox: PfrSandbox): string {
  const res = spawnSync('pgrep', ['-f', sandbox.root], { encoding: 'utf8' })
  return (res.stdout ?? '').trim()
}

/** 取汇总块里某个分类块的内容行（下一个 `── ` 标题行之前）。 */
function summaryBlock(stdout: string, label: string): string[] {
  const lines = stdout.split('\n')
  const out: string[] = []
  let active = false
  for (const line of lines) {
    if (line.startsWith(label)) {
      active = true
      continue
    }
    if (active) {
      if (line.startsWith('── ')) break
      out.push(line)
    }
  }
  return out
}

describe('POO-595 每文件独立进程执行器', () => {
  it(
    'PFR-01: 挂死文件被单独组杀并重试，其余文件照常出结果，无进程组残留',
    () => {
      const sandbox = makeSandbox('hang-isolated')
      const files = ['ok1.test.ts', 'ok2.test.ts', 'ok3.test.ts', 'zz-hang.test.ts', 'ok4.test.ts', 'ok5.test.ts']
      const res = runExecutor(sandbox, files.join('\n') + '\n', { FAST_TEST_TIMEOUT_SECS: '2' })
      expect(res.status).toBe(1)
      const rows = readResults(sandbox)
      expect(rows).toHaveLength(6)
      const hangRow = rows.find((r) => r.path === 'zz-hang.test.ts')!
      expect(hangRow.final).toBe('timeout')
      expect(hangRow.attempts).toBe('2')
      for (const row of rows.filter((r) => r.path !== 'zz-hang.test.ts')) {
        expect(row.final).toBe('ok')
        expect(row.attempts).toBe('1')
      }
      // 挂死文件被调 2 次（首跑 + 串行重试）
      const hangCalls = res.invocations.filter((line) => line.includes('zz-hang.test.ts'))
      expect(hangCalls).toHaveLength(2)
      // stdout 有 TIMEOUT 块，且只含挂死文件
      expect(res.stdout).toContain('── TIMEOUT:')
      expect(res.stdout).toContain('zz-hang.test.ts')
      // 每文件独立日志
      expect(readdirSync(join(sandbox.root, 'logs', 'files')).filter((name) => !name.startsWith('.'))).toHaveLength(6)
      // 退出后按唯一路径查残留：无
      expect(pgrepResiduals(sandbox)).toBe('')
    },
    { timeout: 120_000 },
  )

  it(
    'PFR-01b: TERM 被忽略时看门狗升级组 KILL，同样无残留',
    () => {
      const sandbox = makeSandbox('hang-ignore-term')
      const files = ['ok1.test.ts', 'zz-hang.test.ts', 'ok2.test.ts']
      const res = runExecutor(
        sandbox,
        files.join('\n') + '\n',
        { FAST_TEST_TIMEOUT_SECS: '2', FAKE_HANG_IGNORE_TERM: '1' },
        60_000,
      )
      expect(res.status).toBe(1)
      const rows = readResults(sandbox)
      const hangRow = rows.find((r) => r.path === 'zz-hang.test.ts')!
      expect(hangRow.final).toBe('timeout')
      expect(hangRow.attempts).toBe('2')
      expect(pgrepResiduals(sandbox)).toBe('')
    },
    { timeout: 60_000 },
  )

  it('PFR-02: 失败与计时如实清单——FAILED 只列红文件（首末两次耗时），ok 有独立日志', () => {
    const sandbox = makeSandbox('honest-list')
    const res = runExecutor(sandbox, 'zz-slow.test.ts\nzz-red.test.ts\n', { FAKE_SLOW_SECS: '1' })
    expect(res.status).toBe(1)
    const rows = readResults(sandbox)
    const slowRow = rows.find((r) => r.path === 'zz-slow.test.ts')!
    const redRow = rows.find((r) => r.path === 'zz-red.test.ts')!
    expect(slowRow.final).toBe('ok')
    expect(slowRow.attempts).toBe('1')
    expect(Number(slowRow.last.split('/')[2])).toBeGreaterThanOrEqual(1)
    expect(redRow.final).toBe('failed')
    expect(redRow.attempts).toBe('2')
    // 两次耗时都在 first/last 两列，且是两次独立计时
    expect(redRow.first.startsWith('failed/1/')).toBe(true)
    expect(redRow.last.startsWith('failed/1/')).toBe(true)
    // FAILED 块只有红文件（带首末两次耗时）
    const failedBlock = summaryBlock(res.stdout, '── FAILED:').join('\n')
    expect(failedBlock).toContain('zz-red.test.ts')
    expect(failedBlock).not.toContain('zz-slow.test.ts')
    expect(failedBlock).toContain('first=failed/1/')
    expect(failedBlock).toContain('last=failed/1/')
    expect(existsSync(join(sandbox.root, 'logs', 'files', `1-${basename('zz-slow.test.ts')}.log`))).toBe(true)
    expect(existsSync(join(sandbox.root, 'logs', 'files', `2-${basename('zz-red.test.ts')}.log`))).toBe(true)
    expect(pgrepResiduals(sandbox)).toBe('')
  })

  it('PFR-03: 首跑红、串行重试翻绿——final=ok attempts=2，记「重试后通过」，泳道绿', () => {
    const sandbox = makeSandbox('flaky-retry')
    const res = runExecutor(sandbox, 'zz-flaky.test.ts\nok1.test.ts\n', {
      FAKE_FLAKY_GREEN_AT: '2',
      FAKE_FLAKY_COUNT: join(sandbox.root, 'flaky-count'),
    })
    expect(res.status).toBe(0)
    const rows = readResults(sandbox)
    const flakyRow = rows.find((r) => r.path === 'zz-flaky.test.ts')!
    expect(flakyRow.final).toBe('ok')
    expect(flakyRow.attempts).toBe('2')
    expect(flakyRow.first.startsWith('failed/1/')).toBe(true)
    expect(res.stdout).toContain('── 重试后通过:')
    expect(res.stdout).toContain('zz-flaky.test.ts')
    expect(res.stdout).toContain('retry ok')
    expect(pgrepResiduals(sandbox)).toBe('')
  })

  it('PFR-04: 退出码与配置校验——空清单 1、相对解释器名 2、非法超时回落、未知参数 2', () => {
    const empty = makeSandbox('empty-list')
    const emptyRes = runExecutor(empty, '\n\n')
    expect(emptyRes.status).toBe(1)
    expect(emptyRes.stderr).toContain('清单为空')

    const relBin = makeSandbox('rel-bin')
    const relRes = runExecutor(relBin, 'ok1.test.ts\n', { POO_LANE_TEST_BIN: 'poo-fake-bun' })
    expect(relRes.status).toBe(2)
    expect(relRes.stderr).toContain('绝对路径')

    const badTimeout = makeSandbox('bad-timeout')
    const badRes = runExecutor(badTimeout, 'ok1.test.ts\n', { FAST_TEST_TIMEOUT_SECS: 'abc' })
    expect(badRes.status).toBe(0)
    expect(badRes.stderr).toContain('FAST_TEST_TIMEOUT_SECS')
    expect(badRes.stderr).toContain('回落 180')

    const badJobs = makeSandbox('bad-jobs')
    const jobsRes = runExecutor(badJobs, 'ok1.test.ts\n', { FAST_TEST_JOBS: '0' })
    expect(jobsRes.status).toBe(0)
    expect(jobsRes.stderr).toContain('FAST_TEST_JOBS')
    expect(jobsRes.stderr).toContain('回落 3')

    // 0 与前导零形态（00）三个既有旋钮一并回落（POO-629 终轮必修）：`00` 是
    // 全数字会穿过旧 `0` 分支——JOBS=00 分片当 0 → 零 worker → $((block % JOBS))
    // 除零脚本当场死（exit 1 无汇总）；TIMEOUT/BUDGET=00 落到 `sleep 00`＝
    // sleep 0 → 看门狗/预算立刻开火。修复后 warning 走 stderr 且正常跑完
    // （假 bun 秒过 → exit 0、调用数不变）。
    for (const [knob, fallback] of [
      ['FAST_TEST_JOBS', '回落 3'],
      ['FAST_TEST_TIMEOUT_SECS', '回落 180'],
      ['FAST_TEST_BUDGET_SECS', '回落 5400'],
    ] as const) {
      for (const zero of ['0', '00'] as const) {
        const zeroSandbox = makeSandbox(`zero-${knob}-${zero}`)
        // FAST_TEST_PER_TEST_TIMEOUT_MS 显式传空串闭掉父环境（沿 SLOW-01 缺省
        // 钉先例）：invocations 是逐字断言，父环境带该旋钮会改写 --timeout。
        const zeroRes = runExecutor(zeroSandbox, 'ok1.test.ts\n', {
          [knob]: zero,
          FAST_TEST_PER_TEST_TIMEOUT_MS: '',
        })
        expect(zeroRes.status).toBe(0)
        expect(zeroRes.stderr).toContain(`${knob}='${zero}'`)
        expect(zeroRes.stderr).toContain(fallback)
        expect(zeroRes.invocations).toEqual(['invoked: test --isolate --timeout=30000 ok1.test.ts'])
      }
    }

    const unknown = makeSandbox('unknown-arg')
    const res = spawnSync('bash', [unknown.script, '--list', '-', '--bogus'], {
      encoding: 'utf8',
      input: 'ok1.test.ts\n',
      env: { ...process.env, POO_LANE_TEST_BIN: unknown.fakeBun, FAKE_BUN_LOG: unknown.fakeLog, FAKE_HANG_CHILD: unknown.hangChild },
    })
    expect(res.status).toBe(2)
    expect(res.stderr).toContain('未知参数')
  }, { timeout: 60_000 })

  it('PFR-05: 清单格式守恒——空行跳过、重复保留首次、顺序保持，文件与 stdin 两种来源一致', () => {
    const manifest = ['a.test.ts', '', 'b.test.ts', 'a.test.ts', './a.test.ts', ''].join('\n')
    const viaFile = makeSandbox('list-file')
    const resFile = runExecutor(viaFile, manifest)
    expect(resFile.status).toBe(0)
    const rowsFile = readResults(viaFile)
    expect(rowsFile.map((r) => r.path)).toEqual(['a.test.ts', 'b.test.ts'])
    expect(rowsFile.map((r) => r.seq)).toEqual(['1', '2'])

    const viaStdin = makeSandbox('list-stdin')
    const resStdin = runExecutor(viaStdin, { stdin: manifest })
    expect(resStdin.status).toBe(0)
    expect(readResults(viaStdin).map((r) => r.path)).toEqual(['a.test.ts', 'b.test.ts'])

    // R4：绝对路径或含 .. 的条目 → exit 2
    const badEntry = makeSandbox('list-bad')
    const resBad = runExecutor(badEntry, '/etc/passwd\n')
    expect(resBad.status).toBe(2)
    const resDotDot = runExecutor(badEntry, 'a.test.ts\n../b.test.ts\n')
    expect(resDotDot.status).toBe(2)
  })

  it(
    'PFR-06: worker 异常退出显性化——分片余下文件按未执行记录，其余 worker 照常，无残留',
    () => {
      const sandbox = makeSandbox('kill-parent')
      const files = ['zz-killparent.test.ts']
      for (let i = 2; i <= 12; i += 1) files.push(`ok${i}.test.ts`)
      const res = runExecutor(sandbox, files.join('\n') + '\n')
      expect(res.status).toBe(1)
      // R5 不变量未被破坏（假 bun 的父进程自检通过）
      expect(res.invocations.join('\n')).not.toContain('PFR-06 invariant broken')
      // killparent 只被调一次（worker 死后该分片按未执行，不重试）
      expect(res.invocations.filter((line) => line.includes('zz-killparent'))).toHaveLength(1)
      expect(res.stderr).toContain('worker')
      const rows = readResults(sandbox)
      expect(rows).toHaveLength(12)
      const notrun = rows.filter((r) => r.final === 'notrun')
      // 杀父文件是第 1 块（文件 1-10，worker 1）；worker 死在第一个文件 → 10 个未执行
      expect(notrun.map((r) => r.path)).toEqual(files.slice(0, 10))
      // 第 2 块（文件 11-12，worker 2）照常执行
      for (const row of rows.filter((r) => r.final === 'ok')) {
        expect(['ok11.test.ts', 'ok12.test.ts']).toContain(row.path)
      }
      expect(res.stdout).toContain('── 未执行:')
      expect(pgrepResiduals(sandbox)).toBe('')
    },
    { timeout: 120_000 },
  )

  it('PFR-07: 预算超限——中断已有部分写出，汇总带预算超限，无残留', () => {
    const sandbox = makeSandbox('budget')
    const res = runExecutor(
      sandbox,
      'zz-slow1.test.ts\nzz-slow2.test.ts\nzz-slow3.test.ts\n',
      { FAST_TEST_BUDGET_SECS: '1', FAKE_SLOW_SECS: '3' },
      60_000,
    )
    expect(res.status).toBe(1)
    expect(res.stdout).toContain('预算超限 1s')
    expect(res.stdout).toContain('── per-file summary:')
    // 部分结果已写出（中断也写 tsv）
    const rows = readResults(sandbox)
    expect(rows).toHaveLength(3)
    expect(pgrepResiduals(sandbox)).toBe('')
  })

  it('PFR-08: 配方防漂移——两份脚本的 WATCHDOG_SH 正文逐字一致', () => {
    const extract = (content: string): string => {
      const match = content.match(/WATCHDOG_SH='([^']*)'/)
      expect(match).not.toBeNull()
      return match![1]!
    }
    const perFile = extract(readFileSync(join(REPO_SCRIPTS, 'run-tests-per-file.sh'), 'utf8'))
    const isolated = extract(readFileSync(join(REPO_SCRIPTS, 'run-isolated-tests.sh'), 'utf8'))
    expect(perFile).toBe(isolated)
    // 先例正文的关键动作都在：TERM 组杀 → 宽限 → KILL 组杀
    expect(perFile).toContain('kill -TERM "-$3"')
    expect(perFile).toContain('sleep 10')
    expect(perFile).toContain('kill -KILL "-$3"')
  })

  it('PFR-09: 组杀防全域信号——登记表读内容而非文件名，所有 kill -SIG -pgid 经 kill_group 守卫', () => {
    // 2026-12-29 事故：sweep_registry 用 ls 的文件名(seq=1)当 pgid → kill -TERM -1 →
    // 向本用户全部进程发 SIGTERM。此测试纯静态文本断言，不执行脚本。
    const script = readFileSync(join(REPO_SCRIPTS, 'run-tests-per-file.sh'), 'utf8')
    // 1) 登记表遍历必须读文件内容，绝不能再出现 ls 文件名当 pgid
    expect(script).not.toMatch(/for g in \$\(ls -1 "\$PGID_DIR"/)
    expect(script).toMatch(/registry_pgids\(\)/)
    expect(script).toMatch(/head -n 1 "\$f"/)
    // 2) 守卫函数存在且拒绝 ≤1
    expect(script).toMatch(/kill_group\(\)/)
    expect(script).toMatch(/\[ "\$pgid" -le 1 \]/)
    // 3) 除 WATCHDOG_SH 正文（独立 sh -c 内跑、$3 来自 $!）外，脚本不得裸写组杀
    const body = script.replace(/WATCHDOG_SH='[^']*'/, '')
    expect(body).not.toMatch(/kill -(TERM|KILL) -"\$/)
    // 4) 六处组杀全部走守卫
    expect(body.match(/kill_group (TERM|KILL) "\$/g)).toHaveLength(6)
  })

  it(
    'PFR-10: 测试子进程读 stdin 不啃 worker 配对流——30 文件全执行（GT-RN-05 实证回归）',
    () => {
      // 2026-12-29 GT-RN-05 实证：真 bun 测试子进程继承 worker 的 herestring
      // stdin，交互类测试把 worker 尚未消费的配对行吃掉 → 被啃文件整段「未执行」
      // （1187 文件被啃走 393 个）。修复 = 测试子进程 stdin 一律 /dev/null。
      // 本用例的假 bun 在每次调用前先 slurp 干 stdin（最坏情形）。
      const sandbox = makeSandbox('stdin-starve')
      const files = Array.from({ length: 30 }, (_, i) => `zz-t${String(i + 1).padStart(2, '0')}.test.ts`)
      // POO-629：spawn/用例预算 120s → 300s（wow2 同款 30 文件夹具实测破 120s，
      // 2026-12-30）。实证注记：本夹具本机整跑实测 1.56s——破 120s 需稳定 77×
      // 慢，wow2 的超时更像瞬时争用（扫描/磁盘抖动），不是稳定慢机；门禁路径
      // 真正生效的是每文件看门狗 FAST_TEST_TIMEOUT_SECS（默认 180s，wow2 实测
      // 破掉后用 300 抬过），此内部 300s 只是余量，不改变门禁路径行为。
      // 不选夹具瘦身（30→10）：30 文件保住 GT-RN-05 场景实际走到的
      // 三个 10 文件 worker 分片形态；放宽预算不动任何断言，只放慢时钟包络。
      const res = runExecutor(sandbox, files.join('\n') + '\n', { FAKE_SLURP_STDIN: '1' }, 300_000)
      expect(res.status).toBe(0)
      const rows = readResults(sandbox)
      expect(rows).toHaveLength(30)
      for (const row of rows) {
        expect(row.final).toBe('ok')
        expect(row.attempts).toBe('1')
      }
      expect(pgrepResiduals(sandbox)).toBe('')
    },
    { timeout: 300_000 },
  )

  it(
    'SLOW-01: 单测试断言超时可配（POO-629）——缺省 30000 逐字同旧、旋钮生效、非法值回落',
    () => {
      // 缺省零变化钉：不设 FAST_TEST_PER_TEST_TIMEOUT_MS 时，spawn 出的命令与
      // POO-629 之前的硬编码逐字相同（`test --isolate --timeout=30000 <path>`）。
      // 显式传空串钉闭父环境：runExecutor 透传 ...process.env，父进程若带着该
      // 旋钮（慢机自己设了 90000 跑门禁），缺省子用例必红。空串经脚本的
      // `${VAR:-30000}` 视同未设，落回 30000（对真实脚本验证：命令仍
      // `--timeout=30000`，2026-12-30 审查实证）。
      const def = makeSandbox('per-test-timeout-default')
      const defRes = runExecutor(def, 'ok1.test.ts\n', { FAST_TEST_PER_TEST_TIMEOUT_MS: '' })
      expect(defRes.status).toBe(0)
      expect(defRes.invocations).toEqual(['invoked: test --isolate --timeout=30000 ok1.test.ts'])

      // 旋钮生效：慢机场景设 90000。它管的是没有显式超时的慢用例——用例内
      // `{ timeout: ... }` 压过 CLI --timeout（审查实证），gate-cache GATE-09
      // 自带显式 `{ timeout: 90_000 }`，不受本旋钮管（只引测试编号不引行号：
      // re-pin 后行号漂移，POO-629 终轮）。
      const knob = makeSandbox('per-test-timeout-knob')
      const knobRes = runExecutor(knob, 'ok1.test.ts\n', { FAST_TEST_PER_TEST_TIMEOUT_MS: '90000' })
      expect(knobRes.status).toBe(0)
      expect(knobRes.invocations).toEqual(['invoked: test --isolate --timeout=90000 ok1.test.ts'])

      // 非法值回落 30000，warning 走 stderr（与 JOBS/TIMEOUT_SECS/BUDGET_SECS 同规）。
      const bad = makeSandbox('per-test-timeout-bad')
      const badRes = runExecutor(bad, 'ok1.test.ts\n', { FAST_TEST_PER_TEST_TIMEOUT_MS: 'abc' })
      expect(badRes.status).toBe(0)
      expect(badRes.stderr).toContain('FAST_TEST_PER_TEST_TIMEOUT_MS')
      expect(badRes.stderr).toContain('回落 30000')
      expect(badRes.invocations).toEqual(['invoked: test --isolate --timeout=30000 ok1.test.ts'])

      // 0 与前导零形态（00）一并回落 30000（POO-629 审查 P3-4）：bun 把
      // --timeout=0 当无上限＝静默关掉单测试超时，`00`/`000` 会穿透 `0` 分支，
      // 校验按 0[0-9]* 拒掉（沿 PFR-04 对 JOBS 测 0 的先例）。
      for (const zero of ['0', '00'] as const) {
        const zeroSandbox = makeSandbox(`per-test-timeout-zero-${zero}`)
        const zeroRes = runExecutor(zeroSandbox, 'ok1.test.ts\n', { FAST_TEST_PER_TEST_TIMEOUT_MS: zero })
        expect(zeroRes.status).toBe(0)
        expect(zeroRes.stderr).toContain(`FAST_TEST_PER_TEST_TIMEOUT_MS='${zero}'`)
        expect(zeroRes.stderr).toContain('回落 30000')
        expect(zeroRes.invocations).toEqual(['invoked: test --isolate --timeout=30000 ok1.test.ts'])
      }
    },
    { timeout: 60_000 },
  )
})
