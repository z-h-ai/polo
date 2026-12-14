/**
 * BRFE-01 — 真实 SessionManager 真分支（POO-359 主体行为）：
 * 临时 workspace（realpath(home) 下 poo359-e2e- 前缀）里手写源会话
 * session.jsonl + 五个内容目录（中文名、嵌套子目录、genui-apps 布局），
 * SessionManager.createSession 走 branchFromSessionId/branchFromMessageId
 * 真分支 → 断言：
 *  - 分支目录五个内容子目录文件齐全且字节一致；
 *  - 消息内嵌路径已从源目录重写为分支目录，且每个内嵌文件真实存在；
 *  - 分支点之后的消息（m3）留在源里，不进分支；
 *  - 分支头带 branchFrom* 印记（branchFromSessionPath 指向源目录）；
 *  - 源会话 session.jsonl 与内容文件逐字节不变。
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { readSessionJsonl } from '@polo-ai/shared/sessions'
import type { Scenario } from './types'
import {
  writeStandardSource,
  walkFiles,
  fileBytes,
  headerStamps,
  scanEmbeddedPaths,
  exists,
  BRANCH_CUT_MESSAGE_ID,
} from './helpers'

const FIVE_DIRS = ['data', 'attachments', 'plans', 'long_responses', 'downloads'] as const

export const brfe01: Scenario = {
  id: 'BRFE-01',
  title: '真实 SessionManager 分支：五个内容目录拷贝齐全 + 内嵌路径重写且文件存在',
  unit: 'BRF-01/02',
  status: 'implemented',
  async run(ctx) {
    const workspaceRoot = ctx.makeTestRoot('ws01')
    const sessionId = 'sess-src01'
    const { sessionDir: sourceDir } = writeStandardSource(ctx, { workspaceRoot, sessionId })
    const sourceJsonlPath = join(sourceDir, 'session.jsonl')
    const sourceJsonlBefore = readFileSync(sourceJsonlPath)
    const sourceFilesBefore = walkFiles(sourceDir)
    ctx.check('前置：源会话五个内容目录文件已就位（9 个文件）', sourceFilesBefore.length === 9, sourceFilesBefore)

    const branch = await ctx.branch({ workspaceRoot, sourceSessionId: sessionId, branchFromMessageId: BRANCH_CUT_MESSAGE_ID })
    const branchDir = branch.branchDir
    ctx.check('分支目录已创建且带 session.jsonl', exists(join(branchDir, 'session.jsonl')), branchDir)
    ctx.check('分支 id 与源不同（真实新会话）', branch.sessionId !== sessionId, { source: sessionId, branch: branch.sessionId })

    // 1. 五个内容子目录文件齐全且字节一致。
    for (const dir of FIVE_DIRS) {
      const ok = sourceFilesBefore.filter(f => f.startsWith(`${dir}/`)).every(rel =>
        exists(join(branchDir, rel)) && fileBytes(branchDir, rel).equals(fileBytes(sourceDir, rel)))
      ctx.check(`内容目录 ${dir}/ 全部拷贝且字节一致`, ok, {
        files: sourceFilesBefore.filter(f => f.startsWith(`${dir}/`)),
      })
    }
    const branchFiles = walkFiles(branchDir)
    const missing = sourceFilesBefore.filter(rel => !branchFiles.includes(rel))
    ctx.check('分支文件集合 = 源文件集合（9/9，无缺漏）', missing.length === 0, { missing })
    ctx.check('中文与嵌套文件名保持原样（含 genui-apps 布局）', [
      'data/报告.md', 'data/图片 一.png', 'data/sub/嵌套/深層.md', 'data/genui-apps/gapp-359/index.html',
      'attachments/附件-说明.txt', 'plans/计划-主.md', 'long_responses/lr-001.md', 'downloads/下载 包.zip',
    ].every(rel => branchFiles.includes(rel)), branchFiles)

    // 2. 消息内嵌路径已重写为分支目录，且文件真实存在。（头一行合法携带
    // branchFromSessionPath = 源目录——回退链靠它，因此只看消息行。）
    const rawBranchJsonlLines = readFileSync(join(branchDir, 'session.jsonl'), 'utf8').split('\n')
    const rawMessageLines = rawBranchJsonlLines.slice(1).join('\n')
    ctx.check('分支 session.jsonl 消息行不再包含源目录绝对路径（头行 branchFromSessionPath 除外）',
      !rawMessageLines.includes(sourceDir), null)
    const branchedStored = readSessionJsonl(join(branchDir, 'session.jsonl'))
    const branchedJson = JSON.stringify(branchedStored?.messages ?? [])
    ctx.check('加载后的分支消息包含分支目录路径（已重写）', branchedJson.includes(branchDir), null)
    ctx.check('加载后的分支消息不再引用源目录', !branchedJson.includes(sourceDir), null)
    const embedded = scanEmbeddedPaths(branchedJson, branchDir)
    ctx.check('内嵌路径扫描到 ≥2 条（m1 文本 + m2 工具内容）', embedded.length >= 2, embedded)
    // 正文自由文本没法用正则可靠断尾（中文散文紧随路径），存在性断言走
    // 已知的内嵌清单；扫描结果仅入证据。
    const expectedEmbedded = [
      join(branchDir, 'data', '报告.md'),
      join(branchDir, 'data', '图片 一.png'),
      join(branchDir, 'data', 'genui-apps', 'gapp-359', 'index.html'),
    ]
    ctx.check('已知内嵌清单（3 条）全部出现在分支消息 JSON 中',
      expectedEmbedded.every(p => branchedJson.includes(p)), expectedEmbedded)
    const allExist = expectedEmbedded.every(p => exists(p))
    ctx.check('每条内嵌分支路径在磁盘上真实存在', allExist, expectedEmbedded.map(p => ({ p, ok: exists(p) })))

    // 3. 分支点语义：m2 截断，m3 不进分支。
    const branchMessageIds = (branchedStored?.messages ?? []).map(m => (m as { id?: string }).id)
    ctx.check('分支只拷贝到分支点（m1、m2；m3 留在源）',
      branchMessageIds.includes('m1') && branchMessageIds.includes('m2') && !branchMessageIds.includes('m3'),
      branchMessageIds)

    // 4. 分支头印记。
    const stamps = headerStamps(branchDir)
    ctx.check('branchFromSessionPath 指向源目录', stamps.branchFromSessionPath === sourceDir, stamps.branchFromSessionPath)
    ctx.check('branchFromMessageId = 分支点消息', stamps.branchFromMessageId === BRANCH_CUT_MESSAGE_ID, stamps.branchFromMessageId)
    ctx.check('branchFromSdkSessionId 继承源 sdk 会话', stamps.branchFromSdkSessionId === `sdk-${sessionId}`, stamps.branchFromSdkSessionId)

    // 5. 源会话不变（独立性前提）。
    ctx.check('源 session.jsonl 逐字节不变', readFileSync(sourceJsonlPath).equals(sourceJsonlBefore), null)
    const sourceFilesAfter = walkFiles(sourceDir)
    ctx.check('源文件集合不变', JSON.stringify(sourceFilesAfter.sort()) === JSON.stringify(sourceFilesBefore.sort()), { before: sourceFilesBefore, after: sourceFilesAfter })

    await ctx.evidence('BRFE-01', {
      workspaceRoot,
      sourceDir,
      branchDir,
      sourceFiles: sourceFilesBefore,
      branchFiles,
      embeddedBranchPaths: embedded,
      branchMessageIds,
      stamps,
    })
  },
}
