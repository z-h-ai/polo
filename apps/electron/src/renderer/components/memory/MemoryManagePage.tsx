import * as React from 'react'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'
import { Loader2, Search, Settings } from 'lucide-react'
import type { MemoryCapabilities, MemoryEntryDto, MemoryEntryCategory, MemoryHistoryDigestDto } from '@polo-ai/shared/admin/memory-admin-client'
import { MemoryAppIconTile } from '../tab-browser/HomeAppCards'
import { MemoryDisclosureLayer } from './MemoryDisclosureLayer'
import { MemoryEntryDetail } from './MemoryEntryDetail'
import { MemoryTrash } from './MemoryTrash'
import { MemoryOrganizeRecords } from './MemoryOrganizeRecords'
import { MemorySuppressionList } from './MemorySuppressionList'

/**
 * POO-260 U-C11 — the personal-memory manage page (内置应用卡 → 全屏原生页；
 * D9)。分区：页头（标题＋能力说明＋当前空间开关）／三分区（关于我的／
 * 在办的事／历史会话检索）＋类型筛选＋搜索／条目列表（健康信号角标）／
 * 详情抽屉（历史版本＋相关的 N 条默认展开）／回收站常驻入口／整理记录区／
 * 抑制清单。
 *
 * 服务端为准（D8）：开关读写都过 settings 端点；响应裁决回写界面（缓存由
 * main 侧客户端统一回写，页面只信返回值）。失败三分：任何区块的故障都渲染
 * 显式错误态＋重试——绝不把故障折叠成空列表。用户开关关闭（冻结态）本页
 * 仍可进（可看、可删；写类操作会被服务端以 pm_disabled 拒绝，如实呈现）。
 */

type Section = 'about' | 'ongoing' | 'history'
type TypeFilter = MemoryEntryCategory | 'all'

const SECTIONS: readonly Section[] = ['about', 'ongoing', 'history'] as const
const TYPE_FILTERS: readonly TypeFilter[] = ['all', 'preference', 'ongoing', 'lesson', 'background'] as const

/** 健康信号角标计数（neverHit/possiblyStale 任一命中即待确认）。 */
function healthIssueCount(items: MemoryEntryDto[]): number {
  return items.filter(item => item.signals?.neverHit === true || item.signals?.possiblyStale === true).length
}

function formatDate(value: string | undefined, locale: string): string {
  if (!value) return ''
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return ''
  return date.toLocaleDateString(locale, { month: '2-digit', day: '2-digit' })
}

export function MemoryManagePage() {
  const { t, i18n } = useTranslation()
  const localeTag = i18n.resolvedLanguage ?? 'en'

  // ── 页头：capabilities＋开关（服务端为准）─────────────────────────────
  const [capabilities, setCapabilities] = React.useState<MemoryCapabilities | null>(null)
  const [switchState, setSwitchState] = React.useState<boolean | null>(null)
  const [switchBusy, setSwitchBusy] = React.useState(false)
  const [headerError, setHeaderError] = React.useState<{ code: string; message: string } | null>(null)
  // 批 3 复查 P2-h：settings 取数失败单独显错（此前 capabilities 成功时开关
  // 不渲染、无错误面）。
  const [settingsError, setSettingsError] = React.useState<{ code: string; message: string } | null>(null)

  const loadHeader = React.useCallback(async (): Promise<void> => {
    setHeaderError(null)
    setSettingsError(null)
    const [capabilitiesOutcome, settingsOutcome] = await Promise.all([
      window.electronAPI.memoryCapabilities(),
      window.electronAPI.memoryGetSettings(),
    ])
    if (!capabilitiesOutcome.ok) {
      setHeaderError({ code: capabilitiesOutcome.code, message: capabilitiesOutcome.message })
      return
    }
    setCapabilities(capabilitiesOutcome.data)
    if (settingsOutcome.ok) setSwitchState(settingsOutcome.data.enabled)
    else setSettingsError({ code: settingsOutcome.code, message: settingsOutcome.message })
  }, [])

  React.useEffect(() => { void loadHeader() }, [loadHeader])

  const toggleSwitch = async (next: boolean): Promise<void> => {
    setSwitchBusy(true)
    try {
      const outcome = await window.electronAPI.memoryUpdateSettings({ enabled: next })
      if (!outcome.ok) {
        // pm_disabled 不会出现在 settings（开关关着也能打开自己）；其他失败如实报。
        toast.error(t('memory.manage.unavailable'), { description: outcome.message })
        return
      }
      // 服务端裁决为准——响应值回写界面（不乐观翻面）。
      setSwitchState(outcome.data.enabled)
      void loadHeader()
    } finally {
      setSwitchBusy(false)
    }
  }

  // ── 分区与筛选 ────────────────────────────────────────────────────────
  const [section, setSection] = React.useState<Section>('about')
  const [typeFilter, setTypeFilter] = React.useState<TypeFilter>('all')
  const [query, setQuery] = React.useState('')
  const [entries, setEntries] = React.useState<MemoryEntryDto[] | null>(null)
  const [entriesError, setEntriesError] = React.useState<{ code: string; message: string } | null>(null)
  const [entriesLoading, setEntriesLoading] = React.useState(false)
  const [detail, setDetail] = React.useState<Awaited<ReturnType<typeof loadDetail>> | null>(null)
  const [showTrash, setShowTrash] = React.useState(false)
  const [showTools, setShowTools] = React.useState(false)
  // 批 3 复查 P2-i：归档条目可达（M4 可恢复落点）——进行中/已归档两态筛选。
  const [statusFilter, setStatusFilter] = React.useState<'active' | 'archived'>('active')
  const [entriesTotal, setEntriesTotal] = React.useState<number | undefined>(undefined)
  // 批 3 复查 P2-g：竞态守卫（沿 memory-manage.ts refreshSeq 先例）——迟到的
  // 旧响应不再覆盖新结果。
  const entriesFetchSeqRef = React.useRef(0)

  const loadDetail = React.useCallback(async (entryId: string) => {
    const outcome = await window.electronAPI.memoryEntryDetail({ entryId })
    if (!outcome.ok) return null
    return outcome.data
  }, [])
  // 批 3 终轮 P2-a：详情取数失败不再静默（无抽屉无错误无重试）——错误面
  // ＋重试（重试＝再点一次条目或点重试按钮）。
  const [detailError, setDetailError] = React.useState<{ entryId: string; message: string } | null>(null)

  const openDetail = async (entry: MemoryEntryDto): Promise<void> => {
    setDetailError(null)
    const loaded = await loadDetail(entry.id)
    if (loaded) {
      setDetail(loaded)
      return
    }
    setDetailError({ entryId: entry.id, message: t('memory.manage.unavailable') })
  }

  const loadEntries = React.useCallback(async (): Promise<void> => {
    // P2-g：竞态守卫序号在 try 外声明（finally 里也要读）。
    const fetchSeq = ++entriesFetchSeqRef.current
    setEntriesLoading(true)
    setEntriesError(null)
    try {
      // 在办的事分区＝ongoing 类目固定；关于我的＝类型筛选（全部＝不筛）。
      // typeFilter 'ongoing' 在「关于我的」下天然为空（ongoing 归另一分区）。
      const category: MemoryEntryCategory | undefined = section === 'ongoing'
        ? 'ongoing'
        : (typeFilter === 'all' ? undefined : typeFilter)
      const outcome = await window.electronAPI.memoryListEntries({
        status: statusFilter,
        ...(category && statusFilter === 'active' ? { category } : {}),
        ...(query.trim().length > 0 ? { q: query.trim() } : {}),
        limit: 100,
      })
      // P2-g：只有最新一次请求才落结果。
      if (fetchSeq !== entriesFetchSeqRef.current) return
      if (!outcome.ok) {
        setEntriesError({ code: outcome.code, message: outcome.message })
        return
      }
      setEntries(outcome.data.items)
      setEntriesTotal(outcome.data.total)
    } finally {
      if (fetchSeq === entriesFetchSeqRef.current) setEntriesLoading(false)
    }
  }, [section, typeFilter, query, statusFilter])

  React.useEffect(() => {
    if (showTrash || section === 'history') return
    // 搜索词变化经 300ms 防抖（每键即查会打爆列表端点）。
    const timer = setTimeout(() => { void loadEntries() }, 300)
    return () => clearTimeout(timer)
  }, [loadEntries, section, showTrash])

  // ── 历史会话检索（只读；删除＝移出检索范围）────────────────────────────
  const [history, setHistory] = React.useState<MemoryHistoryDigestDto[] | null>(null)
  const [historyError, setHistoryError] = React.useState<{ code: string; message: string } | null>(null)
  const [historyLoading, setHistoryLoading] = React.useState(false)
  const [historyTotal, setHistoryTotal] = React.useState<number | undefined>(undefined)
  // P2-g：历史检索同一竞态守卫。
  const historyFetchSeqRef = React.useRef(0)

  const loadHistory = React.useCallback(async (): Promise<void> => {
    const fetchSeq = ++historyFetchSeqRef.current
    setHistoryLoading(true)
    setHistoryError(null)
    try {
      const outcome = await window.electronAPI.memoryListHistory({
        ...(query.trim().length > 0 ? { q: query.trim() } : {}),
        limit: 100,
      })
      if (fetchSeq !== historyFetchSeqRef.current) return
      if (!outcome.ok) {
        setHistoryError({ code: outcome.code, message: outcome.message })
        return
      }
      setHistory(outcome.data.digests)
      setHistoryTotal(outcome.data.total)
    } finally {
      if (fetchSeq === historyFetchSeqRef.current) setHistoryLoading(false)
    }
  }, [query])

  React.useEffect(() => {
    if (showTrash || section !== 'history') return
    const timer = setTimeout(() => { void loadHistory() }, 300)
    return () => clearTimeout(timer)
  }, [loadHistory, section, showTrash])

  const trashHistoryItem = async (digest: MemoryHistoryDigestDto): Promise<void> => {
    const outcome = await window.electronAPI.memoryTrashHistory({ digestId: digest.id })
    if (!outcome.ok) {
      toast.error(t('memory.manage.unavailable'), { description: outcome.message })
      return
    }
    toast.success(t('memory.manage.history.trash'))
    void loadHistory()
  }

  const refreshAll = React.useCallback((): void => {
    if (section !== 'history') void loadEntries()
    void loadHeader()
    // 批 3 复查 P1-6：抽屉开着时重取 detail——保存/回滚后以服务端现值续看
    // （旧 revision 必 409，「请重试」曾是死路；保存后正文曾是旧值）。
    if (detail) {
      void loadDetail(detail.entry.id).then(fresh => {
        if (fresh) setDetail(fresh)
      })
    }
  }, [loadEntries, loadHeader, loadDetail, detail])

  const healthCount = entries ? healthIssueCount(entries) : 0

  return (
    <div className="flex h-full min-h-0 flex-col overflow-hidden bg-background" data-testid="memory-manage-page">
      {/* ── 页头（标题＋当前空间开关＋一行能力说明）────────────────────── */}
      <header className="flex flex-none flex-col gap-[12px] border-b border-border px-[24px] py-[18px]">
        <div className="flex items-start gap-[14px]">
          <MemoryAppIconTile />
          <div className="min-w-0 flex-1">
            <h1 className="m-0 text-[18px] font-bold leading-[1.3]">{t('memory.manage.title')}</h1>
            <p className="m-0 mt-[2px] text-[13px] text-muted-foreground">{t('memory.manage.subtitle')}</p>
          </div>
          <button
            type="button"
            onClick={() => setShowTools(value => !value)}
            aria-expanded={showTools}
            className="inline-flex shrink-0 items-center gap-[6px] rounded-lg border border-border px-[10px] py-[6px] text-[13px] text-muted-foreground hover:bg-foreground-5"
            data-testid="memory-manage-tools-toggle"
          >
            <Settings className="size-[14px]" aria-hidden="true" />
            {t('memory.manage.toolsToggle')}
          </button>
          {switchState !== null && (
            <label className="flex shrink-0 items-center gap-[8px]">
              <span className="text-[13px] text-muted-foreground">
                {switchState ? t('memory.manage.switch.enabled') : t('memory.manage.switch.disabled')}
              </span>
              <input
                type="checkbox"
                role="switch"
                checked={switchState}
                disabled={switchBusy}
                onChange={event => { void toggleSwitch(event.target.checked) }}
                className="size-[18px] accent-[var(--accent)]"
                data-testid="memory-manage-switch"
                aria-label={t('memory.manage.switch.enabled')}
              />
            </label>
          )}
        </div>
        <MemoryDisclosureLayer testIdPrefix="memory-manage-disclosure" />
        {settingsError && (
          <div className="flex items-center justify-between gap-[8px] rounded-xl bg-warning-10 px-[12px] py-[8px]" data-testid="memory-manage-settings-error">
            <p className="m-0 text-[12px] text-foreground-70">{t('memory.manage.unavailable')}</p>
            <button type="button" onClick={() => { void loadHeader() }} className="text-[12px] text-accent hover:underline">
              {t('memory.manage.retry')}
            </button>
          </div>
        )}
        {headerError && (
          <div className="flex items-center justify-between gap-[8px] rounded-xl bg-warning-10 px-[12px] py-[8px]" data-testid="memory-manage-header-error">
            <p className="m-0 text-[12px] text-foreground-70">
              {headerError.code === 'pm_feature_disabled' ? t('memory.manage.featureDisabled') : t('memory.manage.unavailable')}
            </p>
            <button type="button" onClick={() => { void loadHeader() }} className="text-[12px] text-accent hover:underline">
              {t('memory.manage.retry')}
            </button>
          </div>
        )}
        {/* 整理记录＋抑制清单（工具层；默认收起） */}
        {showTools && (
          <div className="space-y-[14px] rounded-2xl border border-border bg-surface px-[16px] py-[14px]" data-testid="memory-manage-tools">
            <MemoryOrganizeRecords />
            <MemorySuppressionList />
          </div>
        )}
      </header>

      {showTrash ? (
        <div className="flex min-h-0 flex-1 flex-col overflow-y-auto px-[24px] py-[16px]">
          <MemoryTrash onChanged={refreshAll} onBack={() => setShowTrash(false)} />
        </div>
      ) : (
        <>
          {/* ── 分区 tabs＋类型筛选＋搜索＋回收站常驻入口────────────────────── */}
          <div className="flex flex-none flex-wrap items-center gap-[8px] px-[24px] pt-[14px]">
            {SECTIONS.map(candidate => (
              <button
                key={candidate}
                type="button"
                onClick={() => setSection(candidate)}
                aria-pressed={section === candidate}
                className={'rounded-full px-[14px] py-[5px] text-[13px] font-medium transition-colors ' + (section === candidate ? 'bg-accent-soft text-accent' : 'text-muted-foreground hover:bg-foreground-5')}
                data-testid={`memory-manage-section-${candidate}`}
              >
                {candidate === 'about'
                  ? t('memory.manage.section.about')
                  : candidate === 'ongoing'
                    ? t('memory.manage.section.ongoing')
                    : t('memory.manage.section.history')}
              </button>
            ))}
            <span className="flex-1" />
            <button
              type="button"
              onClick={() => setShowTrash(true)}
              className="inline-flex items-center gap-[6px] rounded-full border border-border px-[12px] py-[5px] text-[13px] text-muted-foreground hover:bg-foreground-5"
              data-testid="memory-manage-trash-button"
            >
              {t('memory.manage.trashButton')}
              {capabilities?.counts.trashed !== undefined && capabilities.counts.trashed > 0
                ? ` · ${capabilities.counts.trashed}`
                : ''}
            </button>
          </div>

          <div className="flex flex-none flex-wrap items-center gap-[8px] px-[24px] py-[10px]">
            {section !== 'history' && (
              <div className="flex items-center gap-[6px]">
                {(['active', 'archived'] as const).map(status => (
                  <button
                    key={status}
                    type="button"
                    onClick={() => setStatusFilter(status)}
                    aria-pressed={statusFilter === status}
                    className={'rounded-full border px-[10px] py-[3px] text-[12px] transition-colors ' + (statusFilter === status ? 'border-accent bg-accent-soft text-accent' : 'border-border text-muted-foreground hover:bg-foreground-5')}
                    data-testid={`memory-manage-status-${status}`}
                  >
                    {status === 'active' ? t('memory.manage.statusFilter.active') : t('memory.manage.statusFilter.archived')}
                  </button>
                ))}
              </div>
            )}
            {section !== 'history' && statusFilter === 'active' && (
              <div className="flex items-center gap-[6px]">
                {TYPE_FILTERS.map(filter => (
                  <button
                    key={filter}
                    type="button"
                    onClick={() => setTypeFilter(filter)}
                    aria-pressed={typeFilter === filter}
                    className={'rounded-full px-[10px] py-[3px] text-[12px] transition-colors ' + (typeFilter === filter ? 'bg-foreground-10 text-foreground' : 'text-muted-foreground hover:bg-foreground-5')}
                    data-testid={`memory-manage-filter-${filter}`}
                  >
                    {t(`memory.manage.filter.${filter}`)}
                  </button>
                ))}
              </div>
            )}
            <span className="flex-1" />
            <label className="relative">
              <Search className="pointer-events-none absolute left-[10px] top-1/2 size-[14px] -translate-y-1/2 text-muted-foreground" aria-hidden="true" />
              <input
                value={query}
                onChange={event => setQuery(event.target.value)}
                placeholder={section === 'history' ? t('memory.manage.history.searchPlaceholder') : t('memory.manage.searchPlaceholder')}
                className="h-[32px] w-[220px] rounded-full border border-border bg-surface pl-[30px] pr-[12px] text-[13px] outline-none focus:border-accent"
                data-testid="memory-manage-search"
                aria-label={t('memory.manage.searchPlaceholder')}
              />
            </label>
            {section !== 'history' && healthCount > 0 && (
              <span className="rounded-full bg-warning-10 px-[10px] py-[3px] text-[12px] text-foreground-70" data-testid="memory-manage-health-badge">
                {t('memory.manage.signals.healthBadge', { count: healthCount })}
              </span>
            )}
          </div>

          {/* ── 列表（条目/历史）──故障一律显式错误态，绝不静默空列表──────── */}
          <div className="flex min-h-0 flex-1 gap-[16px] overflow-y-auto px-[24px] pb-[20px]">
            <div className="min-w-0 flex-1 space-y-[8px]">
              {section === 'history' ? (
                historyError ? (
                  <div className="rounded-2xl border border-dashed border-border px-[20px] py-[24px] text-center" data-testid="memory-history-error">
                    <p className="m-0 text-[13px] text-muted-foreground">{t('memory.manage.error')}</p>
                    <button type="button" onClick={() => { void loadHistory() }} className="mt-[8px] rounded-lg border border-border px-[12px] py-[6px] text-[13px] text-accent hover:bg-foreground-5">
                      {t('memory.manage.retry')}
                    </button>
                  </div>
                ) : historyLoading && history === null ? (
                  <div className="py-[20px] text-muted-foreground"><Loader2 className="size-[14px] animate-spin" aria-hidden="true" /></div>
                ) : (history?.length ?? 0) === 0 ? (
                  <p className="m-0 rounded-2xl border border-dashed border-border px-[20px] py-[24px] text-center text-[13px] text-muted-foreground" data-testid="memory-history-empty">
                    {t('memory.manage.history.empty')}
                  </p>
                ) : (
                  <>
                  {(historyTotal !== undefined && historyTotal > history!.length) && (
                    <p className="m-0 text-[12px] text-muted-foreground" data-testid="memory-history-truncated">
                      {t('memory.manage.truncated', { shown: history!.length, total: historyTotal })}
                    </p>
                  )}
                  <ul className="m-0 list-none space-y-[8px] p-0">
                    {history!.map(digest => (
                      <li key={digest.id} className="rounded-2xl border border-border bg-surface px-[16px] py-[12px]" data-testid="memory-history-item">
                        <div className="flex items-start justify-between gap-[12px]">
                          <div className="min-w-0 flex-1">
                            {digest.sessionTitle && (
                              <p className="m-0 truncate text-[12px] text-muted-foreground">
                                {t('memory.manage.history.sessionTitle', { title: digest.sessionTitle })}
                              </p>
                            )}
                            <p className="m-0 mt-[2px] text-[13px] leading-[1.6] text-foreground-70">{digest.content}</p>
                          </div>
                          <button
                            type="button"
                            onClick={() => { void trashHistoryItem(digest) }}
                            className="shrink-0 rounded-lg border border-border px-[10px] py-[4px] text-[12px] text-muted-foreground hover:bg-foreground-5"
                            data-testid={`memory-history-trash-${digest.id}`}
                          >
                            {t('memory.manage.history.trash')}
                          </button>
                        </div>
                      </li>
                    ))}
                  </ul>
                  </>
                )
              ) : entriesError ? (
                <div className="rounded-2xl border border-dashed border-border px-[20px] py-[24px] text-center" data-testid="memory-entries-error">
                  <p className="m-0 text-[13px] text-muted-foreground">{t('memory.manage.error')}</p>
                  <button type="button" onClick={() => { void loadEntries() }} className="mt-[8px] rounded-lg border border-border px-[12px] py-[6px] text-[13px] text-accent hover:bg-foreground-5">
                    {t('memory.manage.retry')}
                  </button>
                </div>
              ) : entriesLoading && entries === null ? (
                <div className="py-[20px] text-muted-foreground"><Loader2 className="size-[14px] animate-spin" aria-hidden="true" /></div>
              ) : (entries?.length ?? 0) === 0 ? (
                <p className="m-0 rounded-2xl border border-dashed border-border px-[20px] py-[24px] text-center text-[13px] text-muted-foreground" data-testid="memory-entries-empty">
                  {query.trim().length > 0 ? t('memory.manage.emptySearch') : t('memory.manage.empty')}
                </p>
              ) : (
                <>
                  {/* 批 3 复查 P2-e：截断提示（列表上限 100；total 更大即如实说明） */}
                  {(entriesTotal !== undefined && entriesTotal > entries!.length) && (
                    <p className="m-0 text-[12px] text-muted-foreground" data-testid="memory-entries-truncated">
                      {t('memory.manage.truncated', { shown: entries!.length, total: entriesTotal })}
                    </p>
                  )}
                  <ul className="m-0 grid list-none gap-[8px] p-0" data-testid="memory-entry-list">
                  {entries!.map(entry => (
                    <li key={entry.id}>
                      <button
                        type="button"
                        onClick={() => { void openDetail(entry) }}
                        className="w-full rounded-2xl border border-border bg-surface px-[16px] py-[12px] text-left transition-colors hover:border-foreground-20"
                        data-testid={`memory-entry-card-${entry.id}`}
                      >
                        <div className="flex items-start justify-between gap-[12px]">
                          <p className="m-0 min-w-0 flex-1 truncate text-[14px] font-semibold">{entry.title ?? entry.id}</p>
                          <span className="shrink-0 text-[11px] text-muted-foreground">
                            {t('memory.manage.entry.version', { version: entry.contentVersion ?? entry.revision })}
                          </span>
                        </div>
                        <p className="m-0 mt-[4px] line-clamp-2 text-[13px] leading-[1.5] text-muted-foreground">{entry.body}</p>
                        <p className="m-0 mt-[6px] flex items-center gap-[8px] text-[11px] text-muted-foreground">
                          <span>{t('memory.manage.entry.updatedAt', { date: formatDate(entry.updatedAt, localeTag) })}</span>
                          {entry.signals?.neverHit === true && (
                            <span className="rounded-md bg-warning-10 px-[6px] py-[1px]">{t('memory.manage.signals.neverHit')}</span>
                          )}
                          {entry.signals?.possiblyStale === true && (
                            <span className="rounded-md bg-warning-10 px-[6px] py-[1px]">{t('memory.manage.signals.stale')}</span>
                          )}
                        </p>
                      </button>
                      {statusFilter === 'archived' && (
                        // 批 3 终轮 P2-c：admin restore 只收 status==='trashed'
        // （restore-version 又要求 active）——归档条目当下无可恢复端点，
        // 如实标注「暂不可恢复」，不挂必 404 的按钮；「取消归档」语义已
        // 记入 admin 待办随下批。
                        <span className="mt-[6px] inline-block rounded-lg bg-foreground-5 px-[10px] py-[4px] text-[12px] text-muted-foreground" data-testid={`memory-archived-restore-unavailable-${entry.id}`}>
                          {t('memory.manage.archivedRestoreUnavailable')}
                        </span>
                      )}
                    </li>
                  ))}
                  </ul>
                </>
              )}
            </div>
            {detailError && !detail && (
              <div className="rounded-2xl border border-dashed border-border px-[20px] py-[24px] text-center" data-testid="memory-detail-error">
                <p className="m-0 text-[13px] text-muted-foreground">{t('memory.manage.error')}</p>
                <button
                  type="button"
                  onClick={() => {
                    const target = entries?.find(entry => entry.id === detailError.entryId)
                    if (target) void openDetail(target)
                  }}
                  className="mt-[8px] rounded-lg border border-border px-[12px] py-[6px] text-[13px] text-accent hover:bg-foreground-5"
                  data-testid="memory-detail-error-retry"
                >
                  {t('memory.manage.retry')}
                </button>
              </div>
            )}
            {detail && (
              <MemoryEntryDetail
                detail={detail}
                localeTag={localeTag}
                onChanged={refreshAll}
                onClose={() => setDetail(null)}
              />
            )}
          </div>
        </>
      )}
    </div>
  )
}
