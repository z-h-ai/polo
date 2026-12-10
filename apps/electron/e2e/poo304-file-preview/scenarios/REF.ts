/**
 * REF-01/02/03 — 项目文件参考页签（生产 openFile ref wire + 下载编排）：
 *
 * - REF-01：点击生产「参考了」行（ProjectReferencesRow × parseProjectRefs）
 *   → openFile wire 带 ref（productSpaceId/projectId/refVersion/version +
 *   title）→ 页签先 `polo-ref://project/<id>` 且 file.state='project' →
 *   pcFetchProjectFile（夹具 admin：getAsset/getDownload，grant 带
 *   sizeBytes）落盘 `<测试根>/Polo/项目文件/<空间>/<项目>/` → 绑定后
 *   url=本机副本、office-preview 渲染；
 * - REF-02：>50 MB（真实 PC_FETCH_CONFIRM_BYTES 门）→ browser-area-file-
 *   large-confirm 对话框；下载面 spinner-only 文本为空；取消 → 页签关闭
 *   （closeTab）；确认 → 第二次 pcFetchProjectFile 带 largeFileConfirmed:true
 *   并绑定渲染；
 * - REF-03：绑定后 >100 MB 渲染门 → browser-area-file-project-too-large 面；
 *   下载期间 browser-area-file-project-downloading 文本为空（无百分比无文案）。
 *
 * 60s 复查去重是模块级按 tab id —— 每个场景用不同 asset（不同 tab），重跑
 * 场景靠 resetBetweenScenarios 的 area 销毁保证 tab id 不复用。
 * 实现单元：U3（REF-01..03，Plan Proof 表）。
 */
import type { Scenario } from './types'
import { awaitOfficeReady, harness, until, closeAllTabs, delay, sessionTabs } from './helpers'

const PROJECT_DIR = `Polo/项目文件/Apollo 项目空间/APO 大屏`
const REF_LINE = 'polo-ref://project/'

async function clickRef(ctx: Parameters<Scenario['run']>[0], assetId: string): Promise<void> {
  const { hostJs } = harness(ctx.host)
  const expanded = await hostJs<boolean>('window.__harness.expandPcRefs()')
  if (!expanded) throw new Error('the 「参考了」 row did not render')
  const clicked = await hostJs<boolean>(`window.__harness.clickPcRefItem(${JSON.stringify(assetId)})`)
  if (!clicked) throw new Error(`the reference item ${assetId} did not render`)
}

export const ref01: Scenario = {
  id: 'REF-01',
  title: '参考行点击 → wire 带 ref → polo-ref 页签 → 下载绑定本机副本并渲染',
  unit: 'U3',
  status: 'implemented',
  async run(ctx) {
    const { hostJs } = harness(ctx.host)
    ctx.configurePcAssets([{ id: 'as-p304-doc', name: '设计文档.docx', version: 3, grantBytes: 39_225, source: 'probe-docx' }])
    ctx.check('前置：参考行渲染（生产 ProjectReferencesRow）', await hostJs<boolean>('window.__harness.pcRefsRowPresent()'))

    await clickRef(ctx, 'as-p304-doc')
    await until(async () => ctx.openFileWires().length > 0, 15000)
    const wire = ctx.openFileWires()[0]!
    const ref = wire.input.ref as Record<string, unknown> | undefined
    ctx.check('openFile wire 携带 ref.type=project-file + id', ref?.type === 'project-file' && ref?.id === 'as-p304-doc', wire.input)
    ctx.check('wire.ref 带版本（version=3 + refVersion=3）', ref?.version === 3 && ref?.refVersion === 3, ref)
    ctx.check('wire.ref 带项目范围（productSpaceId + projectId）', ref?.productSpaceId === 'ps-apollo-01' && ref?.projectId === 'pj-apollo-screen', ref)
    ctx.check('wire 带 title（item.name 途经）', wire.input.title === '设计文档.docx', wire.input)

    // The tab starts UNBOUND: marker URL + file.state='project'.
    await until(async () => (await sessionTabs(ctx)).some(tab => tab.url.startsWith(REF_LINE)), 15000)
    const tabBefore = (await sessionTabs(ctx)).find(tab => tab.url.startsWith(REF_LINE))!
    ctx.check('页签先携带 polo-ref://project/<id>', tabBefore.url === `${REF_LINE}as-p304-doc`, tabBefore)
    const fileBefore = tabBefore.file
    ctx.check('file.state=project + refVersion=3', fileBefore?.state === 'project' && fileBefore.refVersion === 3, fileBefore)

    // The download binds the local copy under the production folder layout.
    const boundPath = `${ctx.workspace}/${PROJECT_DIR}/设计文档.docx`
    await until(async () => {
      const tab = (await sessionTabs(ctx)).find(t => t.id === tabBefore.id)
      return Boolean(tab) && tab!.url === boundPath
    }, 40000)
    const tabAfter = (await sessionTabs(ctx)).find(t => t.id === tabBefore.id)!
    ctx.check('绑定后 url=本机副本（~/Polo/项目文件/ 布局的测试根）', tabAfter.url === boundPath, tabAfter)
    const fileAfter = tabAfter.file
    ctx.check('绑定后 file.state 仍为 project、version=3', fileAfter?.state === 'project' && fileAfter.version === 3, fileAfter)
    const pcCalls = ctx.pcCalls().filter(c => c.method === 'pcFetchProjectFile')
    ctx.check('pcFetchProjectFile 恰好一次（无 confirmed）', pcCalls.length === 1 && (pcCalls[0]!.input as Record<string, unknown>).largeFileConfirmed === undefined, pcCalls)

    const dom = await awaitOfficeReady(ctx.host, 40000)
    ctx.check('绑定后 office-preview 渲染（docx）', dom.content.docx === 1, dom)

    await ctx.capture('REF-01-ref-bound-and-rendered', 'host')
    await ctx.evidence('REF-01', { wire: wire.input, tabBefore, tabAfter, pcCalls })
    await closeAllTabs(ctx)
  },
}

export const ref02: Scenario = {
  id: 'REF-02',
  title: '>50MB：large-confirm 对话框 + spinner-only；取消关页签；确认后二次 fetch 带 largeFileConfirmed',
  unit: 'U3',
  status: 'implemented',
  async run(ctx) {
    const { hostJs, state } = harness(ctx.host)
    ctx.configurePcAssets([{ id: 'as-p304-big', name: '超大包.docx', version: 2, grantBytes: 60_000_000, source: 'probe-docx' }])

    // 1. First click → needsConfirm → the dialog floats over the spinner.
    await clickRef(ctx, 'as-p304-big')
    await until(async () => (await hostJs<boolean>('window.__harness.fileDom().largeConfirmPresent')), 20000)
    const domConfirm = await hostJs<{ largeConfirmPresent: boolean; largeConfirmText: string | null; downloadingText: string | null }>('window.__harness.fileDom()')
    ctx.check('browser-area-file-large-confirm 对话框出现', domConfirm.largeConfirmPresent, domConfirm)
    ctx.check('对话框文案带 60 MB', (domConfirm.largeConfirmText ?? '').includes('60'), domConfirm.largeConfirmText)
    ctx.check('下载面 browser-area-file-project-downloading 文本为空（spinner-only）', domConfirm.downloadingText === '', domConfirm.downloadingText)
    await ctx.capture('REF-02-large-confirm-dialog', 'host')

    // 2. Cancel → the tab closes (closeTab; nothing was shown yet).
    await hostJs('window.__harness.clickLargeConfirm(false)')
    await until(async () => (await state()).tabs.length === 0, 15000)
    ctx.check('取消 → 页签被 closeTab 关闭（area 清空）', (await state()).tabs.length === 0, await state())

    // 3. Second click → confirm → the SECOND pcFetchProjectFile carries
    //    largeFileConfirmed:true → binds and renders.
    await clickRef(ctx, 'as-p304-big')
    await until(async () => (await hostJs<boolean>('window.__harness.fileDom().largeConfirmPresent')), 20000)
    await hostJs('window.__harness.clickLargeConfirm(true)')
    await until(async () => {
      const calls = ctx.pcCalls().filter(c => c.method === 'pcFetchProjectFile')
      return calls.length >= 2
    }, 20000)
    const fetches = ctx.pcCalls().filter(c => c.method === 'pcFetchProjectFile')
    // Call history: (1) the cancelled first flow — no confirmation; (2) the
    // second click's first ask — no confirmation (needsConfirm answered);
    // (3) the CONFIRMED re-ask. Exactly one confirmed call, and it is last.
    const confirmedCalls = fetches.filter(c => (c.input as Record<string, unknown>).largeFileConfirmed === true)
    const unconfirmedBefore = fetches.slice(0, -1).every(c => (c.input as Record<string, unknown>).largeFileConfirmed === undefined)
    ctx.check('确认后的 pcFetchProjectFile 带 largeFileConfirmed:true（且仅一次、最后发生）', fetches.length === 3 && confirmedCalls.length === 1 && confirmedCalls[0] === fetches.at(-1) && unconfirmedBefore, fetches.map(c => ({ input: c.input, note: c.note })))

    const boundPath = `${ctx.workspace}/${PROJECT_DIR}/超大包.docx`
    await until(async () => (await sessionTabs(ctx)).some(tab => tab.url === boundPath), 40000)
    const dom = await awaitOfficeReady(ctx.host, 40000)
    ctx.check('确认后绑定本机副本并渲染 office-preview', dom.content.docx === 1, dom)

    await ctx.capture('REF-02-confirmed-bound-rendered', 'host')
    await ctx.evidence('REF-02', { domConfirm, fetches: fetches.map(c => ({ input: c.input, note: c.note })), tabs: (await state()).tabs })
    await closeAllTabs(ctx)
  },
}

export const ref03: Scenario = {
  id: 'REF-03',
  title: '下载转圈文本为空；绑定后 >100MB 渲染门 → too-large 面',
  unit: 'U3',
  status: 'implemented',
  async run(ctx) {
    const { hostJs } = harness(ctx.host)
    ctx.configurePcAssets([
      { id: 'as-p304-slow', name: '慢速文档.docx', version: 1, grantBytes: 1_000_000, source: 'probe-docx' },
      { id: 'as-p304-huge', name: '超大镜像.docx', version: 1, grantBytes: 150_000_000, source: 'sparse' },
    ])
    ctx.setPcFetchDelay(600)

    // 1. The downloading face is SPINNER-ONLY: no percent, no text.
    await clickRef(ctx, 'as-p304-slow')
    await until(async () => {
      const dom = await hostJs<{ downloadingText: string | null }>('window.__harness.fileDom()')
      return dom.downloadingText !== null
    }, 15000)
    // Sample twice across the 600ms fixture delay — the face must stay empty.
    const sampleA = await hostJs<string | null>('window.__harness.fileDom().downloadingText')
    await delay(150)
    const sampleB = await hostJs<string | null>('window.__harness.fileDom().downloadingText')
    ctx.check('browser-area-file-project-downloading 文本为空（两次采样）', sampleA === '' && sampleB === '', { sampleA, sampleB })
    await ctx.capture('REF-03-downloading-spinner-only', 'host')

    // Let the small download finish, then close its tab before the next leg.
    await until(async () => (await sessionTabs(ctx)).some(tab => tab.url.endsWith('慢速文档.docx')), 30000)
    await closeAllTabs(ctx)

    // 2. >100 MB: confirm the download, the sparse copy binds, and the
    //    100MB render gate replaces the viewer with the too-large face.
    await clickRef(ctx, 'as-p304-huge')
    await until(async () => (await hostJs<boolean>('window.__harness.fileDom().largeConfirmPresent')), 20000)
    await hostJs('window.__harness.clickLargeConfirm(true)')
    const tooLargePath = `${ctx.workspace}/${PROJECT_DIR}/超大镜像.docx`
    await until(async () => {
      const tab = (await sessionTabs(ctx)).find(t => t.url === tooLargePath)
      return Boolean(tab) && typeof tab!.sizeBytes === 'number' && tab!.sizeBytes! > 100_000_000
    }, 40000)
    await until(async () => (await hostJs<boolean>('window.__harness.fileDom().tooLarge')), 20000)
    const dom = await hostJs<{ tooLarge: boolean; testids: string[] }>('window.__harness.fileDom()')
    ctx.check('>100MB → browser-area-file-project-too-large 面（viewer 不挂载）', dom.tooLarge && dom.testids.includes('browser-area-file-project-too-large'), dom)

    await ctx.capture('REF-03-too-large-face', 'host')
    await ctx.evidence('REF-03', { sampleA, sampleB, dom, tabs: await sessionTabs(ctx) })
    await closeAllTabs(ctx)
  },
}
