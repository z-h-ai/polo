/**
 * BRFE-08 — 分支的分支（BRF-06）：S0 →(真分支)→ S1 →(真分支)→ S2，两跳
 * 回退命中 S0 文件。S1/S2 都是 POO-359 修复后的新分支（各自拥有五目录
 * 副本）；把目标文件从 S2 和 S1 两层都删掉（模拟两层旧分支缺失），file:read
 * 沿 branchFromSessionPath 链走两跳在 S0 命中。
 */
import { rmSync, existsSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { readSessionHeader } from '@polo-ai/shared/sessions'
import type { Scenario } from './types'
import {
  writeStandardSource,
  stampHeaderSdkSessionId,
  headerStamps,
  FILE_READ,
} from './helpers'

export const brfe08: Scenario = {
  id: 'BRFE-08',
  title: '分支的分支：S0→S1→S2 两跳回退命中 S0 文件',
  unit: 'BRF-06',
  status: 'implemented',
  async run(ctx) {
    // S0：手写源会话；S0 的 data/方案.md 是「祖传」目标文件（在 S1 分支
    // 创建前写入，随拷贝进入两层副本）。
    const workspaceRoot = ctx.makeTestRoot('ws08')
    const { sessionDir: s0Dir } = writeStandardSource(ctx, { workspaceRoot, sessionId: 'sess-src-08' })
    writeFileSync(join(s0Dir, 'data', '方案.md'), 'S0-祖传内容\n')
    const s0AncestorFile = join(s0Dir, 'data', '方案.md')
    ctx.check('前置：S0 有 data/方案.md（两跳回退的目标）', existsSync(s0AncestorFile), s0AncestorFile)

    // S1：S0 的真分支（自带五目录副本）。
    const s1 = await ctx.branch({ workspaceRoot, sourceSessionId: 'sess-src-08', branchFromMessageId: 'm2' })
    ctx.check('S1 落地（真分支，五目录副本）', existsSync(join(s1.branchDir, 'data', '方案.md')), s1.branchDir)
    // S1 还没有过真实 agent 轮次 —— 用「父会话已发过一轮」的等价物：给 S1
    // 的持久头补 sdkSessionId（真路径里第一轮消息后由后端写入）。
    stampHeaderSdkSessionId(s1.branchDir, `sdk-s1-${s1.sessionId}`)

    // S2：S1 的真分支（分支的分支）。
    const s2 = await ctx.branch({ workspaceRoot, sourceSessionId: s1.sessionId, branchFromMessageId: 'm2' })
    ctx.check('S2 落地（S1 的分支）', existsSync(join(s2.branchDir, 'session.jsonl')), s2.branchDir)
    ctx.check('S2 自带五目录副本（新分支拷贝同样生效）', existsSync(join(s2.branchDir, 'data', '报告.md')), null)

    const s2Header = readSessionHeader(join(s2.branchDir, 'session.jsonl')) as unknown as Record<string, unknown>
    const s1Header = readSessionHeader(join(s1.branchDir, 'session.jsonl')) as unknown as Record<string, unknown>
    ctx.check('S2.branchFromSessionPath = S1 目录（第一跳）', s2Header.branchFromSessionPath === s1.branchDir, s2Header.branchFromSessionPath)
    ctx.check('S1.branchFromSessionPath = S0 目录（第二跳）', s1Header.branchFromSessionPath === s0Dir, s1Header.branchFromSessionPath)
    ctx.check('S2.branchFromSdkSessionId 继承 S1 的 sdk 会话',
      s2Header.branchFromSdkSessionId === `sdk-s1-${s1.sessionId}`, s2Header.branchFromSdkSessionId)

    // 两层都删目标文件 → 回退链 S2→S1(miss)→S0(hit)。
    rmSync(join(s2.branchDir, 'data', '方案.md'))
    rmSync(join(s1.branchDir, 'data', '方案.md'))
    ctx.check('前置：S2 与 S1 两层的目标文件都已删除',
      !existsSync(join(s2.branchDir, 'data', '方案.md')) && !existsSync(join(s1.branchDir, 'data', '方案.md')), null)

    const viaTwoHops = await ctx.rpc(FILE_READ, join(s2.branchDir, 'data', '方案.md'))
    ctx.check('file:read 两跳回退命中 S0 内容', typeof viaTwoHops === 'string' && viaTwoHops.length > 0, typeof viaTwoHops)

    // 对照：S2 自己仍持有的文件直读（不回退）。
    const ownCopy = await ctx.rpc(FILE_READ, join(s2.branchDir, 'data', '报告.md'))
    ctx.check('对照：S2 自有副本直读成功（不回退）', typeof ownCopy === 'string' && ownCopy.length > 0, typeof ownCopy)

    const stamps = {
      s0: headerStamps(s0Dir).branchFromSessionPath,
      s1: s1Header.branchFromSessionPath,
      s2: s2Header.branchFromSessionPath,
    }
    ctx.check('链形状：S2→S1→S0（S0 无上游）', stamps.s0 === undefined && stamps.s1 === s0Dir && stamps.s2 === s1.branchDir, stamps)

    await ctx.evidence('BRFE-08', {
      workspaceRoot,
      s0Dir,
      s1Dir: s1.branchDir,
      s2Dir: s2.branchDir,
      chain: stamps,
      twoHopRead: typeof viaTwoHops === 'string' ? `${viaTwoHops.length} bytes` : String(viaTwoHops),
    })
  },
}
