/**
 * POO-484 — dmg-auto-install 并发锁真实多进程压测（点验三实例认领竞态收口）。
 *
 * isolated.ts 里的锁并发用例都是同进程串行交错模拟：没有真实的并行执行点，
 * 「迟到方 acquire」命中的是普通活持有者分支，对认领窗口竞态没有分辨力。
 * 本文件起真实 bun 子进程（每轮 4 个），经文件握手同时放行，对同一把陈旧锁
 * （持有 pid 确实已死）并发 acquireInstallLock；赢家保持存活（轮询父进程的
 * release 文件）直到父进程收齐全部结果才放行释放 —— 统计窗口内锁名绝不空出，
 * 「恰好一个 acquired」因此不会被慢启动的迟到者污染。断言每轮恰好一个
 * acquired、其余 held；多轮累计；并检查锁目录无残留（锁 / 认领快照 / 认领
 * 互斥量）。
 *
 * 运行：cd apps/electron && bun test ./src/main/dmg-auto-install/__tests__/dmg-auto-install.multiprocess.ts
 */
import { expect, it } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { acquireInstallLock, defaultIsPidAlive, installLockPathFor } from '../process-lock'

/** 每轮并发子进程数（点验者实测 3 实例 90 轮 / 4 实例 80 轮能命中旧竞态）。 */
const INSTANCES = 8
/** 压测轮数（≥20 稳定）。 */
const ROUNDS = 30
/** 子进程等 go / release 文件的超时上限（防机器卡死把测试挂死）。 */
const CHILD_WAIT_MS = 20_000

interface ChildOutcome {
  index: number
  status: string
  pid?: number
  holderPid?: number | null
  message?: string
}

/** 等一组文件全部出现（轮询），超时抛出并列出缺失项。 */
async function waitForFiles(paths: string[], what: string): Promise<void> {
  const deadline = Date.now() + CHILD_WAIT_MS
  for (;;) {
    const missing = paths.filter(path => !existsSync(path))
    if (missing.length === 0) return
    if (Date.now() > deadline) throw new Error(`timeout waiting for ${what}: ${missing.join(', ')}`)
    await Bun.sleep(2)
  }
}

it(`真实多进程抢陈旧锁：${INSTANCES} 个 bun 子进程 × ${ROUNDS} 轮并发 acquireInstallLock，每轮恰好一个 acquired`, async () => {
  if (process.platform !== 'darwin') return

  // 造一个确实已死的持有者 pid：起一个瞬时子进程等它退出，pid 不会再被误判存活。
  const deadHolder = Bun.spawnSync([process.execPath, '-e', 'process.exit(0)'])
  const deadPid = deadHolder.pid
  expect(defaultIsPidAlive(deadPid)).toBe(false)

  // 子进程脚本：写 ready → 等 go（与同轮对手同时放行）→ 抢锁 → 赢家等父进程
  // 的 release 文件再释放 → 写 result。导入路径用 JSON.stringify 注入（路径含空格）。
  const lockModule = join(import.meta.dir, '..', 'process-lock.ts')
  const root = mkdtempSync(join(tmpdir(), 'poo484-mp-'))
  const childScriptPath = join(root, 'child.ts')
  writeFileSync(childScriptPath, `
    import { existsSync, writeFileSync } from 'node:fs'
    import { join } from 'node:path'
    import { acquireInstallLock } from ${JSON.stringify(lockModule)}
    const [lockDir, syncDir, indexArg] = process.argv.slice(2)
    const index = Number(indexArg)
    const sync = name => join(syncDir, name)
    writeFileSync(sync('ready-' + index), 'x')
    const goDeadline = Date.now() + ${JSON.stringify(CHILD_WAIT_MS)}
    while (!existsSync(sync('go'))) {
      if (Date.now() > goDeadline) process.exit(2)
      await Bun.sleep(1)
    }
    let outcome
    let release
    try {
      // 放行后先随机抖动 0-5ms：让各实例在认领窗口的相位随机错开，
      // 覆盖「判陈旧 → rename → 写新锁」各交错，而不是四实例步调完全一致。
      await Bun.sleep(Math.random() * 5)
      const result = acquireInstallLock({ lockDir })
      outcome = { index, status: result.status, pid: process.pid }
      if (result.status === 'acquired') release = result.release
      else outcome.holderPid = result.holderPid ?? null
    } catch (error) {
      outcome = { index, status: 'thrown', message: String(error), pid: process.pid }
    }
    // result 必须在「保持存活」之前落盘：父进程收齐全部结果才放行 release，
    // 赢家若后写结果会与父进程互等。
    writeFileSync(sync('result-' + index + '.json'), JSON.stringify(outcome))
    if (release) {
      // 持有者保持存活：等父进程放行再释放，保证收结果期间锁不空出。
      const releaseDeadline = Date.now() + ${JSON.stringify(CHILD_WAIT_MS)}
      while (!existsSync(sync('release'))) {
        if (Date.now() > releaseDeadline) break
        await Bun.sleep(2)
      }
      release()
    }
    process.exit(outcome.status === 'thrown' ? 1 : 0)
  `)

  const doubleAcquiredRounds: string[][] = []
  let acquiredTotal = 0
  let heldViaAliveHolder = 0

  try {
    for (let round = 0; round < ROUNDS; round++) {
      const roundDir = join(root, `round-${round}`)
      const syncDir = join(roundDir, 'sync')
      const lockDir = join(roundDir, 'lock')
      mkdirSync(syncDir, { recursive: true })
      mkdirSync(lockDir)
      // 陈旧锁：phase=installing、持有 pid 已死 → 每个子进程都会进认领路径。
      writeFileSync(
        installLockPathFor('Polo AI', lockDir),
        JSON.stringify({ pid: deadPid, phase: 'installing', installedPath: null, at: Date.now() }),
      )

      const children = Array.from({ length: INSTANCES }, (_, index) =>
        Bun.spawn([process.execPath, childScriptPath, lockDir, syncDir, String(index)], {
          stdout: 'inherit',
          stderr: 'inherit',
        }))
      try {
        await waitForFiles(Array.from({ length: INSTANCES }, (_, i) => join(syncDir, `ready-${i}`)), 'ready')
        writeFileSync(join(syncDir, 'go'), 'x')
        await waitForFiles(Array.from({ length: INSTANCES }, (_, i) => join(syncDir, `result-${i}.json`)), 'results')

        const outcomes = Array.from({ length: INSTANCES }, (_, i) =>
          JSON.parse(readFileSync(join(syncDir, `result-${i}.json`), 'utf8')) as ChildOutcome)
        const acquired = outcomes.filter(outcome => outcome.status === 'acquired')
        acquiredTotal += acquired.length
        if (acquired.length !== 1) doubleAcquiredRounds.push(outcomes.map(outcome => outcome.status))
        const winnerPid = acquired[0]?.pid
        for (const outcome of outcomes) {
          if (outcome.status === 'held' && outcome.holderPid != null && outcome.holderPid === winnerPid) heldViaAliveHolder++
        }

        // 放行持有者（保持存活到此刻），等子进程自然退出且干净退出。
        writeFileSync(join(syncDir, 'release'), 'x')
        const exitCodes = await Promise.all(children.map(child => child.exited))
        expect(exitCodes, `round ${round} child exit codes`).toEqual(Array.from({ length: INSTANCES }, () => 0))

        // 锁目录无残留：锁已释放、认领快照与认领互斥量都被 finally 清掉。
        expect(readdirSync(lockDir).filter(name => name.includes('.lock') || name.includes('.claim'))).toEqual([])
      } finally {
        for (const child of children) {
          if (child.exitCode === null) child.kill()
        }
        rmSync(roundDir, { recursive: true, force: true })
      }
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }

  expect(doubleAcquiredRounds, `double acquired in rounds: ${JSON.stringify(doubleAcquiredRounds)}`).toEqual([])
  expect(acquiredTotal).toBe(ROUNDS)
  // 分辨力自证：至少有一轮的输家是经由「活持有者」分支拿到 held（赢家锁已
  // 写入且存活），说明竞态窗口确实被多进程并发踩到，而非人人串行。
  expect(heldViaAliveHolder).toBeGreaterThan(0)
}, 240_000)
