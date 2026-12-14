/**
 * BRFE-07 — 拷贝上限（BRF-04）：opts 面不可从 UI 直达，用导出面
 * copySessionContentDirsForBranch 直调验证 truncated 行为。当前实现（fix-2
 * 语义）：超预算的文件被跳过、扫描继续；`truncated` 只在预算真的拒绝过
 * 至少一个文件时为 true；被拒文件计入 skippedFiles。默认上限常量 500MB。
 * （maxBytes=3500、6×1000B → 拷 3、拒 3：a4/a5/a6 依次被拒。）
 */
import { join } from 'node:path'
import { copySessionContentDirsForBranch, BRANCH_COPY_MAX_BYTES } from '../../../../../packages/server-core/src/sessions/branch-session-files'
import type { Scenario } from './types'
import { seedFiles, fileSize, walkFiles } from './helpers'

export const brfe07: Scenario = {
  id: 'BRFE-07',
  title: '拷贝上限：maxBytes 触发 truncated（导出面直调，UI 不可达）',
  unit: 'BRF-04',
  status: 'implemented',
  async run(ctx) {
    ctx.check('导出常量 BRANCH_COPY_MAX_BYTES = 500MB（默认面）', BRANCH_COPY_MAX_BYTES === 500 * 1024 * 1024, BRANCH_COPY_MAX_BYTES)

    const workspaceRoot = ctx.makeTestRoot('ws07')
    const sourceDir = join(workspaceRoot, 'sessions', 'sess-src07')
    const six = ['a1', 'a2', 'a3', 'a4', 'a5', 'a6']
    seedFiles(sourceDir, six.map(name => ({ path: `data/${name}.md`, content: 'x'.repeat(1000) })))
    const branchDir = join(workspaceRoot, 'sessions', 'sess-branch07-cap')

    const stats = await copySessionContentDirsForBranch(sourceDir, branchDir, { maxBytes: 3500 })
    ctx.check('truncated = true（预算真的拒绝了文件）', stats.truncated === true, stats)
    ctx.check('totalBytes ≤ maxBytes（3500）', stats.totalBytes <= 3500 && stats.totalBytes > 0, stats.totalBytes)
    ctx.check('拷了至少 1 个但未拷满 6 个（截断生效）', stats.copiedFiles >= 1 && stats.copiedFiles < 6, stats.copiedFiles)
    ctx.check('被预算拒绝的文件计入 skippedFiles（fix-2 语义：拒 3）', stats.skippedFiles === 6 - stats.copiedFiles, { skippedFiles: stats.skippedFiles, copiedFiles: stats.copiedFiles })
    const copiedOnDisk = walkFiles(branchDir).length
    ctx.check('盘上拷贝数与 stats.copiedFiles 一致', copiedOnDisk === stats.copiedFiles, { copiedOnDisk, stats })
    const copiedRels = walkFiles(branchDir)
    ctx.check('已拷文件字节完整（1000B each）', copiedRels.every(rel => fileSize(join(branchDir, rel)) === 1000), copiedRels)
    // fix-2：超预算文件被跳过后扫描继续——被拒的是排序靠后的 a4/a5/a6。
    ctx.check('跳过的是预算装不下的后续文件（a4/a5/a6 缺席，a1..a3 在）',
      ['a1', 'a2', 'a3'].every(n => copiedRels.includes(`data/${n}.md`))
      && ['a4', 'a5', 'a6'].every(n => !copiedRels.includes(`data/${n}.md`)), copiedRels)

    // 对照：默认上限下全部拷贝、truncated=false。
    const branchDirFull = join(workspaceRoot, 'sessions', 'sess-branch07-full')
    const statsFull = await copySessionContentDirsForBranch(sourceDir, branchDirFull)
    ctx.check('对照：默认上限下 6/6 全拷、truncated=false',
      statsFull.copiedFiles === 6 && statsFull.truncated === false && statsFull.totalBytes === 6000, statsFull)

    await ctx.evidence('BRFE-07', {
      sourceDir,
      branchDir,
      branchDirFull,
      stats,
      statsFull,
      defaultMaxBytes: BRANCH_COPY_MAX_BYTES,
    })
  },
}
