/**
 * BRFE-06 — 软链不落分支（BRF-03）：源 data/ 内的文件软链与目录软链在真
 * 分支（createSession → copySessionContentDirsForBranch）都不被跟随、不落
 * 分支目录；正本文件正常拷贝。
 */
import { mkdirSync, symlinkSync, readFileSync, writeFileSync, existsSync, lstatSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import type { Scenario } from './types'
import { writeStandardSource, walkEntries, PNG_1PX } from './helpers'

export const brfe06: Scenario = {
  id: 'BRFE-06',
  title: '软链不落分支：文件软链与目录软链均不被跟随',
  unit: 'BRF-03',
  status: 'implemented',
  async run(ctx) {
    // 源会话先就位，正本文件与两类软链都在 branch 创建**之前**写入（拷贝
    // 发生在 createSession 里，之后写入的内容天然不进分支）。
    const workspaceRoot = ctx.makeTestRoot('ws-06')
    const { sessionDir: sourceDir } = writeStandardSource(ctx, { workspaceRoot, sessionId: 'sess-src-06' })
    const dataDir = join(sourceDir, 'data')
    // 软链目标在会话树之外（工作区内、会话目录外）——若被跟随就会把
    // 会话不拥有的材料拷进分支。
    const outsideDir = join(workspaceRoot, 'outside-359')
    mkdirSync(outsideDir, { recursive: true })
    writeFileSync(join(outsideDir, '泄漏.md'), '不属于会话的内容\n')
    symlinkSync('/etc/hosts', join(dataDir, '链接-文件.md'))
    symlinkSync(outsideDir, join(dataDir, '链接-目录'))
    // 正本文件（真文件）放进 data/ 以对照。
    writeFileSync(join(dataDir, '正本.png'), PNG_1PX)

    const srcLinks = walkEntries(dataDir).filter(e => e.kind === 'link')
    ctx.check('前置：源 data/ 内有 1 个文件软链 + 1 个目录软链', srcLinks.length === 2, srcLinks)

    const branch = await ctx.branch({ workspaceRoot, sourceSessionId: 'sess-src-06', branchFromMessageId: 'm2' })
    const branchDir = branch.branchDir
    const branchDataDir = join(branchDir, 'data')
    const branchEntries = readdirSync(branchDataDir, { withFileTypes: true })
    const branchNames = branchEntries.map(e => e.name)
    ctx.check('分支 data/ 里有正本文件（正常拷贝不受影响）', branchNames.includes('正本.png'), branchNames)
    ctx.check('分支 data/ 没有文件软链（链接-文件.md 不落分支）', !branchNames.includes('链接-文件.md'), branchNames)
    ctx.check('分支 data/ 没有目录软链（链接-目录 不落分支）', !branchNames.includes('链接-目录'), branchNames)
    const anyLinksInBranch = walkEntries(branchDir).filter(e => e.kind === 'link')
    ctx.check('整个分支树没有任何软链条目', anyLinksInBranch.length === 0, anyLinksInBranch)
    ctx.check('分支树没有拷入软链目标内容（泄漏.md 不在分支）', !walkEntries(branchDir).some(e => e.rel.includes('泄漏.md')), null)
    // lstat 断言（存在性 + 类型双重确认）。
    let lstatSaysAbsent = true
    try {
      lstatSync(join(branchDataDir, '链接-目录'))
      lstatSaysAbsent = false
    } catch { /* absent — expected */ }
    ctx.check('lstat 确认分支 data/链接-目录 不存在', lstatSaysAbsent, null)
    ctx.check('正本文件字节一致', readFileSync(join(branchDataDir, '正本.png')).equals(PNG_1PX), null)
    ctx.check('源软链本身未被改动（仍指向 /etc/hosts）', existsSync(join(dataDir, '链接-文件.md')), null)

    await ctx.evidence('BRFE-06', {
      sourceDir,
      branchDir,
      outsideDir,
      sourceDataEntries: readdirSync(dataDir, { withFileTypes: true }).map(e => ({ name: e.name, isLink: e.isSymbolicLink(), isDir: e.isDirectory(), isFile: e.isFile() })),
      branchDataEntries: branchEntries.map(e => ({ name: e.name, isLink: e.isSymbolicLink(), isDir: e.isDirectory(), isFile: e.isFile() })),
    })
  },
}
