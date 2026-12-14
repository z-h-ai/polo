/**
 * BRFE-05 — 分支副本独立性（BRF-07）：
 *  - 分支副本被改写后，源目录逐字节不变；
 *  - 删除整个源目录后，分支自有副本仍可读（RPC file:read 直读分支文件，
 *    不需要祖先在盘上）。
 */
import { rmSync, writeFileSync, readFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import type { Scenario } from './types'
import { makeStandardBranchPair, FILE_READ } from './helpers'

export const brfe05: Scenario = {
  id: 'BRFE-05',
  title: '分支副本独立性：改写分支不动源；删源后分支可读',
  unit: 'BRF-07',
  status: 'implemented',
  async run(ctx) {
    const { workspaceRoot, sourceDir, branch } = await makeStandardBranchPair(ctx, '05')
    const branchDir = branch.branchDir
    const branchFile = join(branchDir, 'data', '报告.md')
    const sourceFile = join(sourceDir, 'data', '报告.md')
    const sourceBytesBefore = readFileSync(sourceFile)

    // 1. 改写分支副本 → 源不变。
    const rewritten = '# BRFE05 分支改写后的内容\n'
    writeFileSync(branchFile, rewritten)
    ctx.check('分支副本已改写', readFileSync(branchFile, 'utf8') === rewritten, null)
    ctx.check('源文件逐字节不变（改写分支不回写源）', readFileSync(sourceFile).equals(sourceBytesBefore), null)
    ctx.check('源其余内容文件原样（plans/ 计划-主.md）', existsSync(join(sourceDir, 'plans', '计划-主.md')), null)

    // 2. 删除整个源目录 → 分支自有副本仍可读（自有优先，不依赖祖先）。
    rmSync(sourceDir, { recursive: true, force: true })
    ctx.check('前置：源目录已删除', !existsSync(sourceDir), sourceDir)
    const local = readFileSync(branchFile, 'utf8')
    ctx.check('删源后分支自有文件直接可读（fs 面）', local === rewritten, null)
    const viaRpc = await ctx.rpc(FILE_READ, branchFile)
    ctx.check('删源后 file:read 直读分支副本（RPC 面，自有优先）', viaRpc === rewritten, typeof viaRpc)
    ctx.check('分支 session.jsonl 仍在（分支是独立会话目录）', existsSync(join(branchDir, 'session.jsonl')), null)

    await ctx.evidence('BRFE-05', {
      workspaceRoot,
      sourceDir,
      branchDir,
      rewrittenBytes: rewritten.length,
      sourceBytesBefore: sourceBytesBefore.length,
    })
  },
}
