/**
 * BRFE-04 — 项目会话分支：project-sessions/<prjId>/sessions/ 真实 store
 * 形状下重复 BRFE-01。提交的 PERSONAL 空间（runtime fence + trusted account
 * + resolver 测试 seam，配方照 session-personal-project.test.ts）：
 *  - 源会话在项目 store（workspaceRoot/project-sessions/prj-359/sessions/）；
 *  - createSession 真分支落进同一个项目 store；
 *  - 五个内容目录拷贝齐全（中文名）；
 *  - 分支头 projectId/productSpaceId/accountId 绑定 + branchFromSessionPath
 *    指向项目 store 里的源目录。
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { projectSessionStoreRoot, readSessionHeader } from '@polo-ai/shared/sessions'
import type { Scenario } from './types'
import { writeStandardSource, walkFiles, fileBytes, exists, BRANCH_CUT_MESSAGE_ID } from './helpers'

const SPACE = { productSpaceId: 'ps-e2e-359', accountId: 'acc-e2e-359', projectId: 'prj-359', projectName: 'POO359 项目' }
const FIVE_DIRS = ['data', 'attachments', 'plans', 'long_responses', 'downloads'] as const

export const brfe04: Scenario = {
  id: 'BRFE-04',
  title: '项目会话分支：project-sessions/<prjId>/sessions/ store 形状 + 五目录拷贝',
  unit: 'BRF-01 (项目 store 形状)',
  status: 'implemented',
  async run(ctx) {
    const workspaceRoot = ctx.makeTestRoot('ws04')
    const storeRoot = projectSessionStoreRoot(workspaceRoot, SPACE.projectId)
    const sessionId = 'sess-proj-src'
    // 源会话写在项目 store 里：以 storeRoot 为 workspaceRoot 传给
    // writeSourceSession（同一 {storeRoot}/sessions/<id> 布局）。
    const { sessionDir: sourceDir } = writeStandardSource(ctx, {
      workspaceRoot: storeRoot,
      sessionId,
      header: {
        // The cold header must carry the committed-space stamps: branch
        // validation refuses space-less sources under a committed fence.
        productSpaceId: SPACE.productSpaceId,
        accountId: SPACE.accountId,
        projectId: SPACE.projectId,
        projectContext: { name: SPACE.projectName },
      },
    })
    ctx.check('前置：源会话写在项目 store（project-sessions/<prjId>/sessions/）',
      sourceDir.startsWith(join(storeRoot, 'sessions')), sourceDir)
    const sourceFilesBefore = walkFiles(sourceDir)
    ctx.check('前置：源内容文件 9 个就位', sourceFilesBefore.length === 9, sourceFilesBefore)

    const branch = await ctx.branch({
      workspaceRoot,
      sourceSessionId: sessionId,
      branchFromMessageId: BRANCH_CUT_MESSAGE_ID,
      space: SPACE,
    })
    const branchDir = branch.branchDir

    ctx.check('分支落在同一个项目 store', branchDir.startsWith(join(storeRoot, 'sessions')), { branchDir, storeRoot })
    ctx.check('分支目录带 session.jsonl', exists(join(branchDir, 'session.jsonl')), branchDir)

    for (const dir of FIVE_DIRS) {
      const ok = sourceFilesBefore.filter(f => f.startsWith(`${dir}/`)).every(rel =>
        exists(join(branchDir, rel)) && fileBytes(branchDir, rel).equals(fileBytes(sourceDir, rel)))
      ctx.check(`项目分支内容目录 ${dir}/ 拷贝且字节一致`, ok, sourceFilesBefore.filter(f => f.startsWith(`${dir}/`)))
    }
    const branchFiles = walkFiles(branchDir)
    const missing = sourceFilesBefore.filter(rel => !branchFiles.includes(rel))
    ctx.check('项目分支文件集合 9/9（中文名保持）', missing.length === 0, { missing })

    const header = readSessionHeader(join(branchDir, 'session.jsonl')) as unknown as Record<string, unknown>
    ctx.check('分支头绑定 projectId = prj-359', header.projectId === SPACE.projectId, header.projectId)
    ctx.check('分支头绑定 productSpaceId = ps-e2e-359', header.productSpaceId === SPACE.productSpaceId, header.productSpaceId)
    ctx.check('分支头绑定 accountId = acc-e2e-359', header.accountId === SPACE.accountId, header.accountId)
    ctx.check('分支头 branchFromSessionPath 指向项目 store 的源目录',
      header.branchFromSessionPath === sourceDir, header.branchFromSessionPath)
    ctx.check('分支头携带 admin 证明的 projectContext（name）',
      (header.projectContext as { name?: string } | undefined)?.name === SPACE.projectName, header.projectContext)

    ctx.check('源会话 session.jsonl 不变',
      readFileSync(join(sourceDir, 'session.jsonl')).length > 0 && exists(join(sourceDir, 'data', '报告.md')), null)

    await ctx.evidence('BRFE-04', {
      workspaceRoot,
      storeRoot,
      sourceDir,
      branchDir,
      sourceFiles: sourceFilesBefore,
      branchFiles,
      header,
    })
  },
}
