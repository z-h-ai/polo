/**
 * BRFE-02 — 真实 files RPC 的旧分支回退：真实 WsRpcServer + 生产 files
 * handlers（file:read 走 validateFilePathWithBranchFallback），真实
 * WsRpcClient 从主进程走 WebSocket 调用：
 *  - 分支自有文件直读（不涉及回退）；
 *  - 删掉分支里一个 data 文件（模拟 POO-359 修复前的旧分支）→ 回退读到
 *    祖先（branchFromSessionPath）同相对路径内容；
 *  - 两边都删 → 保持原始 ENOENT 文案（Failed to read file: … ENOENT）；
 *  - 敏感 .env（拼写在祖先侧存在）→ 拒绝，回退永不放宽授权。
 */
import { rmSync, writeFileSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Scenario } from './types'
import { makeStandardBranchPair, FILE_READ } from './helpers'

export const brfe02: Scenario = {
  id: 'BRFE-02',
  title: '真实 files RPC 旧分支回退：祖先回退读 / ENOENT 文案 / 敏感拒绝',
  unit: 'BRF-05/06 (RPC 面)',
  status: 'implemented',
  async run(ctx) {
    const { branch } = await makeStandardBranchPair(ctx, '02')
    const branchDir = branch.branchDir
    const ancestorFile = join(branch.sourceDir, 'data', '报告.md')
    const branchFile = join(branchDir, 'data', '报告.md')
    const ancestorContent = readFileSync(ancestorFile, 'utf8')

    // 1. 分支自有文件：直读，不涉及回退。
    const direct = await ctx.rpc(FILE_READ, branchFile)
    ctx.check('file:read 分支自有文件直读成功', typeof direct === 'string' && direct.length > 0, typeof direct)

    // 2. 删掉分支里的 data 文件（旧分支形状）→ 回退读到祖先内容。
    rmSync(branchFile)
    const viaAncestor = await ctx.rpc(FILE_READ, branchFile)
    ctx.check('分支缺文件 → 回退读到祖先同相对路径内容', viaAncestor === ancestorContent, { length: typeof viaAncestor === 'string' ? viaAncestor.length : String(viaAncestor) })

    // 3. 两边都删 → 原始 ENOENT 文案。
    rmSync(ancestorFile)
    let enoentError = ''
    try {
      await ctx.rpc(FILE_READ, branchFile)
    } catch (error) {
      enoentError = String((error as Error)?.message ?? error)
    }
    ctx.check('全部缺失 → 保持 Failed to read file: … ENOENT 文案',
      /Failed to read file:/i.test(enoentError) && enoentError.includes('ENOENT'), enoentError)

    // 4. 敏感 .env（祖先侧存在）→ 拒绝。
    writeFileSync(join(branch.sourceDir, 'data', '.env'), 'SECRET=1\n')
    let sensitiveError = ''
    try {
      await ctx.rpc(FILE_READ, join(branchDir, 'data', '.env'))
    } catch (error) {
      sensitiveError = String((error as Error)?.message ?? error)
    }
    ctx.check('敏感 .env 回退被拒绝（cannot read sensitive files）',
      sensitiveError.includes('cannot read sensitive files') && !sensitiveError.includes('SECRET=1'), sensitiveError)

    await ctx.evidence('BRFE-02', {
      branchDir,
      ancestorFile,
      channel: FILE_READ,
      directRead: typeof direct === 'string' ? `${direct.length} bytes` : String(direct),
      enoentError,
      sensitiveError,
    })
  },
}
