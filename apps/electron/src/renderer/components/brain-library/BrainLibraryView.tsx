/**
 * POO-562 (脑库卡 G) — the brain library management plane (「脑库」tab body).
 *
 * Two card groups (Plan §3 管理面):
 * - 「内置」— the two built-in sub-agents (探查/通用), never deletable
 *   (BUILTIN_UNDELETABLE); they render through their i18n labelKeys, never
 *   the raw identifier names.
 * - 「沉淀」— the deposited entries split by layer: 当前项目 (the project
 *   layer, present only while the view knows a project context — the request
 *   carries `projectId`) and 个人 (the personal layer). The service layer
 *   already orders each layer createdAt-descending — the view NEVER re-sorts.
 *
 * States (each honest, none synthesized):
 * - loading → ready → the groups / the deposit empty face. A RE-list over the
 *   same project context keeps the previous ready result mounted (S2: no
 *   spinner swap — the scroll position survives; the stale content dims and
 *   turns aria-busy until the fresh result lands). The tab body also re-lists
 *   when its tab becomes active again (S3: WebTabLayer keeps it mounted while
 *   hidden, so a return visit must not read a stale list).
 * - SCOPE_REQUIRED: the fence-missing / no-workspace family (a logged-out
 *   session is NOT in it — that window gets ready with the built-ins only,
 *   the Main handler answers without a trusted scope). With a REMEMBERED
 *   projectId the view first retries once WITHOUT the key (M5: the memory can
 *   name a project the wire no longer maps) — a successful fallback lands on
 *   the pure personal-layer shape; a persistent failure keeps the single
 *   statement-style 占位 face (卡 F 移交的界面须知 4：四种情形共用通用文案).
 * - other list failures → generic error face with retry.
 * - depositEnabled=false → the deposit-closed banner (display-only posture:
 *   the resolver owns actual reference gating; list/delete stay usable).
 * - depositEnabled=false AND no deposits at all → the neutral 未配置 face
 *   INSTEAD of the banner (M2: one box, not two — over a zero-deposit list
 *   the banner's 「已有条目」 half is moot and the faces would repeat the
 *   same off-switch fact; the built-ins above stay untouched either way).
 *
 * Delete: hover/focus reveals the card's 删除 button → the centered
 * destructive confirm (useConfirmDialog) → electronAPI delete → refetch.
 * A FAILED delete keeps the dialog open with the per-code honest copy
 * (confirm-dialog contract: a thrown onConfirm never closes it). Project
 * entries pass `projectId`; personal entries omit the key entirely
 * (卡 F 界面须知 3：非项目请求传 null 会得 INVALID_REQUEST).
 *
 * Page chrome follows the connector market's container discipline (1260px
 * canvas, 44px side padding) and the auto-rows-fr equal-height grid.
 */

import { useCallback, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useConfirmDialog } from '@/components/ui/confirm-dialog'
import { LoaderCircle, RotateCcw } from 'lucide-react'
import { readRpcErrorCode } from '../../../shared/rpc-error-bridge'
import type {
  BrainLibraryDeleteRequest,
  BrainLibraryListResult,
} from '../../../shared/brain-library-types'
import type { ActiveProjectRef } from '@/components/projects/projects-bus'
import {
  getLastActiveProjectFor,
  subscribeActiveProject,
} from '@/components/projects/projects-bus'
import { useOptionalProductSpaceContext } from '@/context/ProductSpaceContext'
import { SubAgentCard } from './SubAgentCard'

type LoadPhase =
  | { status: 'loading' }
  | { status: 'ready'; result: BrainLibraryListResult }
  | { status: 'error'; code: string | null }

/**
 * 「当前项目」上下文（POO-562）：项目层条目按 projectId 查询——tab 是
 * 非项目页面，活绑定（activeProject）在激活非项目页签时即被清空，视图读
 * 的是 projects-bus 的 lastActiveProject 记忆（用户最近在做的项目），并
 * 按当前账号+空间围栏（getLastActiveProjectFor）。记忆为空 / 跨空间 /
 * 跨账号时视图退回纯个人层形态（请求省略 projectId 键——卡 F 界面须知 3）。
 * S1（复查）：记忆随目录事件同步（publishProjectUpdated/Removed 在 bus 内
 * 更新/清空记忆），订阅在同名监听集上，改名/移除即时反映到分组标题与分组
 * 存在性。
 */
function useBrainLibraryProjectContext(): ActiveProjectRef | null {
  const spaceContext = useOptionalProductSpaceContext()
  const accountId = spaceContext?.accountId ?? null
  const spaceId = spaceContext?.activeProductSpaceId ?? null
  // Lazy initializer: the memory is read at FIRST render, so the load effect
  // below has the right projectId from the very first request (a state-only
  // fill after mount would re-run the effect and double-fire the RPC).
  const [project, setProject] = useState<ActiveProjectRef | null>(() => (
    accountId && spaceId ? getLastActiveProjectFor(accountId, spaceId) : null
  ))
  useEffect(() => {
    if (!accountId || !spaceId) {
      setProject(null)
      return
    }
    const read = () => setProject(getLastActiveProjectFor(accountId, spaceId))
    read()
    return subscribeActiveProject(read)
  }, [accountId, spaceId])
  return project
}

export function BrainLibraryView({ active = true }: { active?: boolean }) {
  const { t } = useTranslation()
  const { requestConfirm, confirmElement } = useConfirmDialog()
  const projectContext = useBrainLibraryProjectContext()
  // The request's projectId. ABSENT from the payload when undefined (never
  // null — a null key is an INVALID_REQUEST per the卡 F wire contract).
  const projectId = projectContext?.projectId
  const [phase, setPhase] = useState<LoadPhase>({ status: 'loading' })
  const [reloadTick, setReloadTick] = useState(0)
  // True while a keep-previous re-list (S2) is in flight — the stale ready
  // content dims and turns aria-busy instead of swapping to the spinner.
  const [reloading, setReloading] = useState(false)
  // The project context the ON-SCREEN result was loaded under. A re-list
  // under the SAME context keeps the ready result mounted (S2); a context
  // change reloads through the loading face (old entries belong to another
  // query — keeping them would misattribute them to the new group title).
  const loadedProjectIdRef = useRef<string | undefined>(undefined)
  // S2（复查）: keepingPrevious 的前置条件——至少一次加载已完成（有 ready
  // 结果可保留）。首载从未有可保留的结果（首载时 loadedProjectIdRef 与
  // projectId 同为 undefined 也一样），不得灰显/aria-busy。
  const hasCompletedLoadRef = useRef(false)

  const load = useCallback(async (signalProjectId: string | undefined): Promise<BrainLibraryListResult> => {
    const request = signalProjectId ? { projectId: signalProjectId } : {}
    return window.electronAPI.brainLibraryList(request)
  }, [])

  useEffect(() => {
    let cancelled = false
    // S2（复查）: the completed-load gate — a FIRST load (no ready result to
    // keep, with or without a project context) never dims / aria-busy.
    const keepingPrevious = hasCompletedLoadRef.current && loadedProjectIdRef.current === projectId
    setReloading(keepingPrevious)
    setPhase(prev => (keepingPrevious && prev.status === 'ready' ? prev : { status: 'loading' }))
    void (async () => {
      try {
        let result: BrainLibraryListResult
        try {
          result = await load(projectId)
        } catch (error) {
          // M5: the remembered project has no wire mapping (fence changed /
          // workspace gone → SCOPE_REQUIRED) — fall back ONCE to the
          // personal-layer request ({} — the key omitted, 卡 F 界面须知 3).
          // The fallback request carries no projectId, so this branch cannot
          // fire on its failure: a persistent problem lands on the error face
          // below. No loop.
          if (projectId === undefined || readRpcErrorCode(error) !== 'BRAIN_LIBRARY_SCOPE_REQUIRED') throw error
          result = await load(undefined)
        }
        if (cancelled) return
        loadedProjectIdRef.current = projectId
        hasCompletedLoadRef.current = true
        setReloading(false)
        setPhase({ status: 'ready', result })
      } catch (error) {
        if (cancelled) return
        setReloading(false)
        setPhase({ status: 'error', code: readRpcErrorCode(error) })
      }
    })()
    return () => { cancelled = true }
  }, [load, projectId, reloadTick])

  // S3: the tab body stays MOUNTED while the tab is hidden (WebTabLayer's
  // hidden wrapper), so a return to the tab must re-list — the deposit facts
  // may have changed while away. First mount is excluded: the load effect
  // above already fires for it. With S2 the re-list keeps the old content
  // on screen until the fresh result lands.
  const previousActiveRef = useRef(active)
  useEffect(() => {
    if (active && !previousActiveRef.current) setReloadTick(tick => tick + 1)
    previousActiveRef.current = active
  }, [active])

  const handleDeleteRequest = useCallback((entryId: string, layer: 'personal' | 'project', entryName: string) => {
    // The delete request rides the CURRENT project context (the view re-lists
    // on every context change, so the entries on screen belong to it).
    const requestProjectId = projectId
    void (async () => {
      await requestConfirm({
        testId: 'brain-library-delete-confirm',
        title: t('brainLibrary.deleteConfirmTitle', { name: entryName }),
        description: t('brainLibrary.deleteConfirmBody'),
        confirmLabel: t('brainLibrary.deleteAction'),
        cancelLabel: t('common.cancel'),
        destructive: true,
        onConfirm: async () => {
          try {
            const request: BrainLibraryDeleteRequest = {
              layer,
              id: entryId,
              ...(layer === 'project' && requestProjectId ? { projectId: requestProjectId } : {}),
            }
            await window.electronAPI.brainLibraryDelete(request)
            // 删除成功即重列：被项目条目遮蔽的个人层条目复现（卡 F 界面
            // 须知 5——「空」不呈现成「干净」，重列的数据自己说话）。走
            // reloadTick 重跑同一 effect：请求形状永远跟当前上下文一致。
            setReloadTick(tick => tick + 1)
          } catch (error) {
            const code = readRpcErrorCode(error)
            // S3: NOT_FOUND on delete = the archive is already gone or corrupt
            // (卡 F wire：损坏档 not-found 与不存在同码) — the on-screen entry
            // is a ghost. Re-list automatically so the list stops vouching for
            // it (S2 keeps the old content up until the truth lands), then
            // surface the per-code copy (the dialog contract below: a throw
            // keeps the confirm open).
            if (code === 'BRAIN_LIBRARY_NOT_FOUND') setReloadTick(tick => tick + 1)
            // 失败：确认框不关（ConfirmDialog 契约——throw 保留对话框），
            // 文案按错误码如实分类（卡 F 界面须知 4）。
            throw new Error(deleteFailureText(code, t))
          }
        },
      })
    })()
  }, [projectId, requestConfirm, t])

  const builtin = phase.status === 'ready' ? phase.result.builtin : []
  const personal = phase.status === 'ready' ? phase.result.personal : []
  const projectEntries = phase.status === 'ready' ? phase.result.project : null
  const depositEnabled = phase.status === 'ready' ? phase.result.depositEnabled : true
  const depositsPresent = personal.length > 0 || (projectEntries?.length ?? 0) > 0

  return (
    <div className="h-full min-h-0 overflow-y-auto" data-testid="brain-library-view">
      <div
        className={'mx-auto flex min-h-full w-full max-w-[1260px] flex-col px-[44px] pb-[46px] pt-[40px] transition-opacity duration-150'
          + (reloading ? ' pointer-events-none opacity-60' : '')}
        aria-busy={reloading || undefined}
      >
        <h1 className="m-0 text-[22px] font-bold leading-[1.3] tracking-[-0.03em] text-foreground">
          {t('brainLibrary.title')}
        </h1>
        <p className="m-0 mt-[8px] text-[13px] leading-[1.5] text-muted-foreground">
          {t('brainLibrary.subtitle')}
        </p>

        {phase.status === 'loading' && (
          <div
            className="mt-[28px] flex min-h-[120px] items-center justify-center rounded-2xl border border-foreground/10 bg-surface client-material-card"
            data-testid="brain-library-loading"
          >
            <LoaderCircle className="size-5 animate-spin text-muted-foreground" aria-hidden="true" />
          </div>
        )}

        {phase.status === 'error' && (
          phase.code === 'BRAIN_LIBRARY_SCOPE_REQUIRED' ? (
            <p
              className="mt-[28px] rounded-2xl border border-dashed border-border px-[20px] py-[24px] text-center text-[13px] text-muted-foreground"
              data-testid="brain-library-scope-placeholder"
            >
              {t('brainLibrary.scopePlaceholder')}
            </p>
          ) : (
            <div
              className="mt-[28px] grid justify-items-center gap-[8px] rounded-2xl border border-dashed border-border px-[20px] py-[24px] text-center"
              data-testid="brain-library-list-error"
            >
              <p className="m-0 text-[13px] text-muted-foreground">{t('brainLibrary.listError')}</p>
              <button
                type="button"
                data-testid="brain-library-retry"
                className="inline-flex min-h-[28px] items-center justify-center gap-[4px] whitespace-nowrap rounded-lg border border-border bg-transparent px-[10px] text-[12px] font-medium text-foreground hover:bg-foreground-5"
                onClick={() => setReloadTick(tick => tick + 1)}
              >
                <RotateCcw className="size-[13px]" aria-hidden="true" />
                {t('brainLibrary.retry')}
              </button>
            </div>
          )
        )}

        {phase.status === 'ready' && (
          <>
            {/* M2（复查）：横幅与「未配置面」二选一——零沉淀时只剩中性面
            （横幅的「已有条目」半句在零列表上是空话，双框只重复同一个开关
            事实）；有沉淀时横幅照常（如实说「暂不可引用」）。 */}
            {!depositEnabled && depositsPresent && (
              <p
                className="mt-[20px] rounded-2xl border border-border bg-foreground/[0.03] px-[16px] py-[12px] text-[13px] leading-[1.5] text-muted-foreground"
                data-testid="brain-library-deposit-disabled-banner"
              >
                {t('brainLibrary.depositDisabledBanner')}
              </p>
            )}

            <section className="mt-[24px]" data-testid="brain-library-group-builtin">
              <h2 className="m-0 text-[15px] font-semibold leading-[1.4] text-foreground">
                {t('brainLibrary.group.builtin')}
              </h2>
              <div className="mt-[12px] grid auto-rows-fr grid-cols-1 gap-[16px] min-[761px]:grid-cols-2">
                {builtin.map(entry => (
                  <SubAgentCard key={entry.id} entry={entry} />
                ))}
              </div>
            </section>

            <section className="mt-[28px]" data-testid="brain-library-group-deposit">
              <h2 className="m-0 text-[15px] font-semibold leading-[1.4] text-foreground">
                {t('brainLibrary.group.deposit')}
              </h2>

              {depositsPresent ? (
                <>
                  {(projectEntries?.length ?? 0) > 0 && projectContext && (
                    <div className="mt-[12px]" data-testid="brain-library-subgroup-project">
                      <h3 className="m-0 text-[13px] font-medium leading-[1.4] text-muted-foreground">
                        {t('brainLibrary.group.project', { name: projectContext.name })}
                      </h3>
                      <div className="mt-[8px] grid auto-rows-fr grid-cols-1 gap-[12px] min-[761px]:grid-cols-2">
                        {projectEntries!.map(entry => (
                          <SubAgentCard
                            key={entry.id}
                            entry={entry}
                            onDeleteRequest={entry => handleDeleteRequest(entry.id, entry.layer, entry.name)}
                          />
                        ))}
                      </div>
                    </div>
                  )}
                  {personal.length > 0 && (
                    <div className="mt-[16px]" data-testid="brain-library-subgroup-personal">
                      <h3 className="m-0 text-[13px] font-medium leading-[1.4] text-muted-foreground">
                        {t('brainLibrary.group.personal')}
                      </h3>
                      <div className="mt-[8px] grid auto-rows-fr grid-cols-1 gap-[12px] min-[761px]:grid-cols-2">
                        {personal.map(entry => (
                          <SubAgentCard
                            key={entry.id}
                            entry={entry}
                            onDeleteRequest={entry => handleDeleteRequest(entry.id, entry.layer, entry.name)}
                          />
                        ))}
                      </div>
                    </div>
                  )}
                </>
              ) : (
                !depositEnabled ? (
                  <p
                    className="mt-[12px] rounded-2xl border border-dashed border-border px-[20px] py-[24px] text-center text-[13px] text-muted-foreground"
                    data-testid="brain-library-unconfigured"
                  >
                    {t('brainLibrary.unconfigured')}
                  </p>
                ) : (
                  <p
                    className="mt-[12px] rounded-2xl border border-dashed border-border px-[20px] py-[24px] text-center text-[13px] text-muted-foreground"
                    data-testid="brain-library-empty"
                  >
                    {t('brainLibrary.emptyState')}
                  </p>
                )
              )}
            </section>
          </>
        )}
      </div>

      {confirmElement}
    </div>
  )
}

/** 删除失败的按码文案（卡 F 界面须知 4：INVALID_REQUEST=通用参数错误、
 * SCOPE_REQUIRED 四情形共用通用文案、NOT_FOUND 含损坏档、DELETE_FAILED
 * 含「该文件属于其他账号」；只读态两码各说各话）。导出供分支单测
 * （复查测试补齐：各码一断言）。 */
export function deleteFailureText(
  code: string | null,
  t: (key: string, values?: Record<string, unknown>) => string,
): string {
  switch (code) {
    case 'BRAIN_LIBRARY_OFFLINE_READ_ONLY':
      return t('brainLibrary.deleteFailed.offlineReadOnly')
    case 'BRAIN_LIBRARY_SPACE_READ_ONLY':
      return t('brainLibrary.deleteFailed.spaceReadOnly')
    case 'BRAIN_LIBRARY_SCOPE_REQUIRED':
      return t('brainLibrary.scopePlaceholder')
    case 'BRAIN_LIBRARY_BUILTIN_UNDELETABLE':
      return t('brainLibrary.deleteFailed.builtinUndeletable')
    case 'BRAIN_LIBRARY_INVALID_REQUEST':
      return t('brainLibrary.deleteFailed.invalidRequest')
    case 'BRAIN_LIBRARY_NOT_FOUND':
      return t('brainLibrary.deleteFailed.notFound')
    case 'BRAIN_LIBRARY_DELETE_FAILED':
      return t('brainLibrary.deleteFailed.deleteFailed')
    default:
      return t('brainLibrary.deleteFailed.generic')
  }
}
