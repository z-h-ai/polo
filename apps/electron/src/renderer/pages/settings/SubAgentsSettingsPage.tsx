/**
 * SubAgentsSettingsPage (POO-613 C5b) — 「子智能体」.
 *
 * Two flat groups — 「我创建的」 first, 「官方 · 只读」 second (workbench
 * U2-A) — plus the single-page five-field form (U4-A) and the official
 * read-only view (U10-A). Data rides the POO-612 (C5a) local RPC quartet
 * through useSubAgents; the tier cards say 强模型/快模型 and nothing else —
 * NO model names anywhere on the page. Loaded lazily via React.lazy from
 * settings-pages.ts (never through the settings index barrel).
 *
 * Pinned data flow lives in the hook; this file maps codes/reasons to copy
 * with LITERAL key switches — `t(variable)` callsites are invisible to
 * `lint:i18n:coverage`, so every mapping table below is exported and walked
 * with `i18n.exists(key)` per language in
 * `__tests__/SubAgentsSettingsPage.i18n-keys.isolated.ts` (审查 R7). Device-level
 * data: reachable in every window shape including logged-out (POO-583 Q21＝A)
 * — nothing here reads account state.
 */

import { useCallback, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { ArrowLeft, Check, ChevronRight, X } from 'lucide-react'
import { Spinner } from '@polo-ai/ui'
import { PanelHeader } from '@/components/app-shell/PanelHeader'
import { ScrollArea } from '@/components/ui/scroll-area'
import { Button } from '@/components/ui/button'
import { Switch } from '@/components/ui/switch'
import { Info_Badge } from '@/components/info/Info_Badge'
// Direct file imports (not the info barrel): the barrel pulls Info_DataTable's
// heavier graph, and a lazy settings page keeps the first-screen closure slim.
import { Info_Alert } from '@/components/info/Info_Alert'
import { cn } from '@/lib/utils'
import type { DetailsPageMeta } from '@/lib/navigation-registry'
import type { DelegateTier } from '@polo-ai/shared/agent/delegate/contract'
import type { BrainToolKind, SubAgentToolSelection } from '@polo-ai/shared/agent/delegate/library/types'
import { SUB_AGENT_DESCRIPTION_MAX_CHARS, SUB_AGENT_TOOL_NAMES } from '@polo-ai/shared/agent/delegate/library/types'
import type { SubAgentIssue, SubAgentSummary } from '../../../shared/sub-agent-types'
import { useSubAgents, type SubAgentsController } from '../../hooks/useSubAgents'

import {
  SettingsCard,
  SettingsInput,
  SettingsRadioCard,
  SettingsSection,
  SettingsTextarea,
} from '@/components/settings'

export const meta: DetailsPageMeta = {
  navigator: 'settings',
  slug: 'sub-agents',
}

/** The undo bar's clickable window (workbench U9-A:「几秒内可撤」). */
const UNDO_WINDOW_MS = 8000

/** The list-level write-error banner auto-dismisses on the same window. */
const BANNER_AUTO_DISMISS_MS = 8000

// ============================================
// Tool names / badges — literal key maps. The i18n keys are referenced via
// t(variable) so `lint:i18n:coverage` cannot see them; key existence in every
// locale is pinned by SubAgentsSettingsPage.i18n-keys.isolated.ts (审查 R7).
// ============================================

const READ_TOOLS: readonly BrainToolKind[] = ['read', 'grep', 'find', 'ls']
const RISK_TOOLS: readonly BrainToolKind[] = ['edit', 'write', 'bash']

export const TOOL_LABEL_KEYS: Record<BrainToolKind, string> = {
  read: 'settings.subAgents.tool.read',
  grep: 'settings.subAgents.tool.grep',
  find: 'settings.subAgents.tool.find',
  ls: 'settings.subAgents.tool.ls',
  edit: 'settings.subAgents.tool.edit',
  write: 'settings.subAgents.tool.write',
  bash: 'settings.subAgents.tool.bash',
}

interface ToolBadge {
  key: string
  /** Selection can modify files or run commands → warning-tinted badge. */
  risky: boolean
}

/** Tools → summary badge (强/快徽标同伴). Seven-way partition, literal keys. */
export function toolBadge(tools: SubAgentToolSelection): ToolBadge {
  if (tools.mode === 'all') return { key: 'settings.subAgents.badge.all', risky: true }
  const names = tools.names
  if (names.length === 0) return { key: 'settings.subAgents.badge.noTools', risky: false }
  const hasRead = READ_TOOLS.some(kind => names.includes(kind))
  const hasWrite = names.includes('edit') || names.includes('write')
  const hasBash = names.includes('bash')
  if (hasWrite) {
    return hasRead
      ? { key: 'settings.subAgents.badge.readWrite', risky: true }
      : { key: 'settings.subAgents.badge.fileWriteOnly', risky: true }
  }
  if (hasBash) {
    return hasRead
      ? { key: 'settings.subAgents.badge.readOnlyShell', risky: true }
      : { key: 'settings.subAgents.badge.shellOnly', risky: true }
  }
  return { key: 'settings.subAgents.badge.readOnly', risky: false }
}

export function tierBadgeKey(tier: DelegateTier): string {
  switch (tier) {
    case 'gatekeeper': return 'settings.subAgents.field.tier.strong'
    case 'runner': return 'settings.subAgents.field.tier.fast'
  }
}

/** A row's badge trio: tier + tool summary (+ disabled when off). */
function AgentBadges({ agent }: { agent: SubAgentSummary }) {
  const { t } = useTranslation()
  const badge = toolBadge(agent.tools)
  return (
    <span className="inline-flex shrink-0 items-center gap-1.5">
      <Info_Badge color="muted">{t(tierBadgeKey(agent.tier))}</Info_Badge>
      <Info_Badge color={badge.risky ? 'warning' : 'muted'}>{t(badge.key)}</Info_Badge>
      {!agent.enabled && (
        <Info_Badge color="muted">{t('settings.subAgents.state.disabled')}</Info_Badge>
      )}
      {agent.shadowed && (
        <span title={t('settings.subAgents.state.shadowed')} className="inline-flex">
          <Info_Badge color="warning">{t('settings.subAgents.badge.shadowed')}</Info_Badge>
        </span>
      )}
    </span>
  )
}

// ============================================
// Error-code / issue-reason → key maps. Same i18n-coverage posture as the
// tool maps above: literal switches walked by the i18n-keys test (审查 R7).
// (List-load failures need no map: the main handler's list never throws the
// coded store/offline failures — 损坏降级为 storeState 出参、离线只读只拦
// 写侧，审查 R10 — so the full-page error state renders the one literal key
// inline, visible to lint:i18n:coverage.)
// ============================================

/** Write failure banner (any of the four write paths). */
export function writeErrorKey(code: string | null): string {
  switch (code) {
    case 'SUB_AGENTS_INVALID_REQUEST': return 'settings.subAgents.error.invalidRequest'
    case 'SUB_AGENTS_NOT_FOUND': return 'settings.subAgents.error.notFound'
    case 'SUB_AGENTS_REVISION_CONFLICT': return 'settings.subAgents.error.revisionConflict'
    case 'SUB_AGENTS_STORE_UNUSABLE': return 'settings.subAgents.error.storeUnusable'
    case 'SUB_AGENTS_OFFLINE_READ_ONLY': return 'settings.subAgents.error.offlineReadOnly'
    case 'SUB_AGENTS_WRITE_FAILED': return 'settings.subAgents.error.writeFailed'
    default: return 'settings.subAgents.error.writeFailed'
  }
}

/**
 * Draft-issue reason → per-field copy (camelCase keys, closed 13-word list).
 * 审查 R8：无 catch-all default——reason 扩员而映射没跟上时编译期在 never
 * 兜底炸出（与 main/handlers/sub-agents.ts 同写法）。运行时不可达；万一
 * 命中（类型绕过）回落 nameRequired 文案。
 */
export function issueErrorKey(reason: SubAgentIssue['reason']): string {
  switch (reason) {
    case 'name_required': return 'settings.subAgents.formError.nameRequired'
    case 'name_too_long': return 'settings.subAgents.formError.nameTooLong'
    case 'name_unpublishable': return 'settings.subAgents.formError.nameUnpublishable'
    case 'description_required': return 'settings.subAgents.formError.descriptionRequired'
    case 'description_too_long': return 'settings.subAgents.formError.descriptionTooLong'
    case 'description_forbidden_chars': return 'settings.subAgents.formError.descriptionForbiddenChars'
    case 'brief_required': return 'settings.subAgents.formError.briefRequired'
    case 'brief_too_long': return 'settings.subAgents.formError.briefTooLong'
    case 'tools_empty': return 'settings.subAgents.formError.toolsEmpty'
    case 'tools_unknown': return 'settings.subAgents.formError.toolsUnknown'
    case 'tier_unknown': return 'settings.subAgents.formError.tierUnknown'
    case 'reserved_name': return 'settings.subAgents.formError.reservedName'
    case 'duplicate_name': return 'settings.subAgents.formError.duplicateName'
    default: {
      const _exhaustive: never = reason
      void _exhaustive
      return 'settings.subAgents.formError.nameRequired'
    }
  }
}

// ============================================
// List row
// ============================================

interface AgentRowProps {
  agent: SubAgentSummary
  /** user rows navigate to the form; official rows to the read-only view. */
  onOpen: (agent: SubAgentSummary) => void
  /** undefined = no toggle (official rows / read-only store). */
  onToggle?: (agent: SubAgentSummary, enabled: boolean) => void
  testId: string
}

function AgentRow({ agent, onOpen, onToggle, testId, openDisabled = false }: AgentRowProps & { openDisabled?: boolean }) {
  const { t } = useTranslation()
  return (
    <div
      data-testid={testId}
      className="flex items-center gap-3 px-4 py-3 transition-colors hover:bg-foreground/3"
    >
      {/* 审查 R2：「打开编辑」用真实 <button> 承载——原生 Enter/Space 激活，
          不再靠行的 onKeyDown。开关是 button 的**兄弟元素**而非后代，开关
          上的键盘事件不可能再落进行打开路径（键盘用户由此启停行内开关——
          行上开关是唯一启停入口）。 */}
      <button
        type="button"
        data-testid={`${testId}-open`}
        onClick={() => onOpen(agent)}
        disabled={openDisabled}
        className="flex min-w-0 flex-1 cursor-pointer items-center gap-3 text-left"
      >
        <span className="flex min-w-0 flex-1 flex-col gap-1">
          <span className="flex min-w-0 items-center gap-2">
            <span className="truncate text-sm font-medium">{agent.name}</span>
            <AgentBadges agent={agent} />
          </span>
          <span className="truncate text-xs text-muted-foreground">{agent.description}</span>
        </span>
        <ChevronRight className="h-4 w-4 shrink-0 text-muted-foreground" />
      </button>
      {onToggle !== undefined && (
        <span data-testid={`${testId}-toggle`} className="shrink-0">
          <Switch
            checked={agent.enabled}
            // 已停用的开关置灰态照常显示（workbench U3-A）——置灰由 Switch 的
            // unchecked 态呈现，行本身仍可点进编辑。
            aria-label={agent.enabled
              ? t('settings.subAgents.action.disable')
              : t('settings.subAgents.action.enable')}
            onCheckedChange={checked => onToggle(agent, checked)}
          />
        </span>
      )}
    </div>
  )
}

// ============================================
// List view
// ============================================

interface ListViewProps {
  controller: SubAgentsController
  onCreate: () => void
  onEdit: (agent: SubAgentSummary) => void
  onView: (agent: SubAgentSummary) => void
  /** Row toggle (user rows only) — the page owns the write-error banner. */
  onToggle: (agent: SubAgentSummary, enabled: boolean) => void
  /** saved clears the banner; failed carries the coded error (审查 R1). */
  onUndoOutcome: (outcome: 'saved' | 'failed', errorCode?: string | null) => void
}

function SubAgentsList({ controller, onCreate, onEdit, onView, onToggle, onUndoOutcome }: ListViewProps) {
  const { t } = useTranslation()
  const { official, user, storeUnusable, loading, storeState, loadError, pendingUndo, pendingUndoArmedAt, clearPendingUndo } = controller

  // Undo bar auto-dismisses at the end of the armed window (U9-A). The
  // deadline is computed from the hook's arm timestamp (审查 R3): the effect
  // only depends on pendingUndo (identity changes only on a NEW delete) plus
  // stable values, so re-renders and re-mounts never re-arm a fresh window —
  // a failed undo retry (审查 R1) keeps the remaining time too.
  useEffect(() => {
    if (!pendingUndo) return
    const remainingMs = pendingUndoArmedAt + UNDO_WINDOW_MS - Date.now()
    if (remainingMs <= 0) {
      clearPendingUndo()
      return
    }
    const timer = setTimeout(() => clearPendingUndo(), remainingMs)
    return () => clearTimeout(timer)
  }, [pendingUndo, pendingUndoArmedAt, clearPendingUndo])

  if (loading && storeState === null) {
    return (
      <div className="flex h-40 items-center justify-center" data-testid="sub-agents-loading">
        <Spinner className="text-lg text-muted-foreground" />
      </div>
    )
  }

  if (loadError !== null) {
    return (
      <div className="flex flex-col items-center gap-4 py-16" data-testid="sub-agents-load-error">
        {/* Literal key inline (审查 R10): the load path has no coded store/offline
            failures, so no code→key map is needed here. */}
        <p className="text-sm text-muted-foreground">{t('settings.subAgents.error.loadFailed')}</p>
        <Button variant="outline" onClick={() => void controller.refresh()}>
          {t('settings.subAgents.action.retry')}
        </Button>
      </div>
    )
  }

  return (
    <div className="space-y-8">
      <p className="px-1 text-sm text-muted-foreground">{t('settings.subAgents.page.intro')}</p>

      {storeUnusable && (
        <Info_Alert variant="warning" data-testid="sub-agents-store-unusable">
          {t('settings.subAgents.state.storeUnusable')}
        </Info_Alert>
      )}

      {/* 我创建的 — first (U2-A); header-right create button (起草项). */}
      <SettingsSection
        title={t('settings.subAgents.group.user')}
        action={!storeUnusable && (
          <Button size="sm" variant="outline" data-testid="sub-agents-create" onClick={onCreate}>
            {t('settings.subAgents.action.create')}
          </Button>
        )}
      >
        {user.length === 0 ? (
          <SettingsCard className="flex flex-col items-center gap-3 px-4 py-10" divided={false}>
            <p className="text-sm text-muted-foreground">{t('settings.subAgents.state.empty')}</p>
            {!storeUnusable && (
              <Button size="sm" variant="outline" data-testid="sub-agents-create-empty" onClick={onCreate}>
                {t('settings.subAgents.action.create')}
              </Button>
            )}
            <p className="text-xs text-muted-foreground">{t('settings.subAgents.empty.example')}</p>
          </SettingsCard>
        ) : (
          <SettingsCard divided>
            {user.map(agent => (
              <AgentRow
                key={agent.id}
                agent={agent}
                testId={`sub-agents-user-row-${agent.id}`}
                onOpen={agent => { if (!storeUnusable) onEdit(agent) }}
                onToggle={storeUnusable ? undefined : onToggle}
                openDisabled={storeUnusable}
              />
            ))}
          </SettingsCard>
        )}
      </SettingsSection>

      {/* 官方 · 只读 — second; rows open the read-only view, no toggle (U10-A). */}
      <SettingsSection title={t('settings.subAgents.group.official')}>
        <SettingsCard divided>
          {official.map(agent => (
            <AgentRow
              key={agent.id}
              agent={agent}
              testId={`sub-agents-official-row-${agent.id}`}
              onOpen={onView}
            />
          ))}
        </SettingsCard>
      </SettingsSection>

      {pendingUndo && (
        <UndoBar controller={controller} onUndoOutcome={onUndoOutcome} />
      )}
    </div>
  )
}

function UndoBar({ controller, onUndoOutcome }: {
  controller: SubAgentsController
  onUndoOutcome: (outcome: 'saved' | 'failed', errorCode?: string | null) => void
}) {
  const { t } = useTranslation()
  const [undoIssue, setUndoIssue] = useState<string | null>(null)
  const undoing = useRef(false)

  const handleUndo = useCallback(async () => {
    if (undoing.current) return
    undoing.current = true
    try {
      const outcome = await controller.undoDelete()
      if (outcome === null || outcome.status === 'saved') {
        onUndoOutcome('saved')
        return
      }
      if (outcome.status === 'invalid' && outcome.issues.length > 0) {
        // Field-level rejection: the copy lives IN the bar (审查 R1) — the
        // hook kept the bar armed on failure, so this state lands on a live
        // component and the user can retry right here.
        setUndoIssue(t(issueErrorKey(outcome.issues[0]!.reason)))
        onUndoOutcome('failed')
        return
      }
      // Coded system failure (conflict / offline / write failed): the same
      // writeError banner as the other write paths (审查 R1). The hook kept
      // the bar armed, so it must still be mounted for this state to exist.
      // 撤销条是失败原因的唯一载体（顶部横幅可能不在视口内）——编码失败
      // 直接用该错误码的 writeError 文案（复查跟进 2）。
      setUndoIssue(t(writeErrorKey(outcome.status === 'error' ? outcome.errorCode : null)))
      onUndoOutcome('failed', outcome.status === 'error' ? outcome.errorCode : null)
    } finally {
      undoing.current = false
    }
  }, [controller, onUndoOutcome, t])

  return (
    <div
      data-testid="sub-agents-undo-bar"
      className="flex items-center justify-between gap-3 rounded-xl border bg-muted/40 px-4 py-2.5 text-sm"
    >
      <span className="min-w-0 truncate">
        {undoIssue ?? t('settings.subAgents.state.deletedUndo')}
      </span>
      <span className="flex shrink-0 items-center gap-1">
        <Button variant="ghost" size="sm" data-testid="sub-agents-undo" onClick={() => void handleUndo()}>
          {t('settings.subAgents.action.undo')}
        </Button>
        <Button
          variant="ghost"
          size="icon"
          aria-label={t('common.close')}
          onClick={controller.clearPendingUndo}
        >
          <X className="h-4 w-4" />
        </Button>
      </span>
    </div>
  )
}

// ============================================
// Form view (create / edit — U4-A single page, five fields)
// ============================================

type FieldErrors = Partial<Record<SubAgentIssue['field'], string>>

interface FormViewProps {
  editing: SubAgentSummary | null
  controller: SubAgentsController
  onClose: () => void
  onDeleted: () => void
}

/** 风险标记：红色但不刺眼的小圆点 + title（起草项）。 */
function RiskDot() {
  const { t } = useTranslation()
  return (
    <span
      title={t('settings.subAgents.toolRisk')}
      aria-label={t('settings.subAgents.toolRisk')}
      className="h-1.5 w-1.5 shrink-0 rounded-full bg-destructive/70"
    />
  )
}

function ToolCheckbox({ kind, checked, onToggle }: {
  kind: BrainToolKind
  checked: boolean
  onToggle: (kind: BrainToolKind) => void
}) {
  const { t } = useTranslation()
  const risky = RISK_TOOLS.includes(kind)
  return (
    <button
      type="button"
      role="checkbox"
      aria-checked={checked}
      data-testid={`sub-agents-tool-${kind}`}
      onClick={() => onToggle(kind)}
      className={cn(
        'flex items-center gap-2 rounded-lg border px-3 py-2 text-left text-sm transition-colors',
        checked ? 'border-foreground/15 bg-muted' : 'border-border/60 bg-background hover:bg-foreground/3',
      )}
    >
      <span
        className={cn(
          'flex h-4 w-4 shrink-0 items-center justify-center rounded border transition-colors',
          checked ? 'border-foreground bg-foreground' : 'border-muted-foreground/40',
        )}
      >
        {checked && <Check className="h-3 w-3 text-background" />}
      </span>
      <span className="min-w-0 truncate">{t(TOOL_LABEL_KEYS[kind])}</span>
      {risky && <RiskDot />}
    </button>
  )
}

function SubAgentForm({ editing, controller, onClose, onDeleted }: FormViewProps) {
  const { t } = useTranslation()
  // 初值＝强模型＋只读四项（U7-A）；编辑带原值。
  const [name, setName] = useState(editing?.name ?? '')
  const [description, setDescription] = useState(editing?.description ?? '')
  const [tier, setTier] = useState<DelegateTier>(editing?.tier ?? 'gatekeeper')
  const [selectedTools, setSelectedTools] = useState<Set<BrainToolKind>>(() => {
    if (!editing) return new Set(READ_TOOLS)
    return new Set(editing.tools.mode === 'all' ? [...SUB_AGENT_TOOL_NAMES] : editing.tools.names)
  })
  const [brief, setBrief] = useState(editing?.brief ?? '')
  const [fieldErrors, setFieldErrors] = useState<FieldErrors>({})
  const [formErrorCode, setFormErrorCode] = useState<string | null>(null)

  const storeUnusable = controller.storeUnusable

  const clearFieldError = useCallback((field: SubAgentIssue['field']) => {
    setFieldErrors(prev => {
      if (!(field in prev)) return prev
      const next = { ...prev }
      delete next[field]
      return next
    })
  }, [])

  const toggleTool = useCallback((kind: BrainToolKind) => {
    setSelectedTools(prev => {
      const next = new Set(prev)
      if (next.has(kind)) next.delete(kind)
      else next.add(kind)
      return next
    })
    clearFieldError('tools')
  }, [clearFieldError])

  const handleSave = useCallback(async () => {
    setFormErrorCode(null)
    // 保存一律存显式清单 {mode:'custom', names:[…]}（界面定案两处按方案为
    // 准之一）——七项全勾也不折算成 'all'，避免以后新增的内建工具被悄悄加进来。
    const outcome = await controller.saveDraft({
      ...(editing ? { id: editing.id } : {}),
      name,
      description,
      tier,
      tools: { mode: 'custom', names: SUB_AGENT_TOOL_NAMES.filter(kind => selectedTools.has(kind)) },
      brief,
      enabled: editing ? editing.enabled : true,
    })
    if (outcome.status === 'saved') {
      onClose()
      return
    }
    if (outcome.status === 'invalid') {
      const errors: FieldErrors = {}
      for (const issue of outcome.issues) {
        errors[issue.field] = t(issueErrorKey(issue.reason))
      }
      setFieldErrors(errors)
      return
    }
    setFormErrorCode(outcome.errorCode)
  }, [brief, controller, description, editing, name, onClose, selectedTools, t, tier])

  const handleDelete = useCallback(async () => {
    if (!editing) return
    setFormErrorCode(null)
    const code = await controller.removeAgent(editing.id)
    if (code !== null) {
      setFormErrorCode(code)
      return
    }
    onDeleted()
  }, [controller, editing, onDeleted])

  const anyRiskSelected = RISK_TOOLS.some(kind => selectedTools.has(kind))
  const saving = controller.saving

  return (
    <div data-testid="sub-agents-form">
      {/* 顶部可返回（U4-A） */}
      <div className="mb-5 flex items-center gap-2">
        <Button variant="ghost" size="icon" data-testid="sub-agents-back" aria-label={t('settings.subAgents.action.back')} onClick={onClose}>
          <ArrowLeft className="h-4 w-4" />
        </Button>
        <h2 className="text-base font-semibold">
          {editing ? t('settings.subAgents.action.edit') : t('settings.subAgents.action.create')}
        </h2>
      </div>

      {formErrorCode !== null && (
        <Info_Alert variant="error" className="mb-4" data-testid="sub-agents-form-error">
          {t(writeErrorKey(formErrorCode))}
        </Info_Alert>
      )}

      <SettingsCard divided>
        {/* ① 名字 */}
        <div className="px-4 py-3.5" data-testid="sub-agents-field-name">
          <SettingsInput
            label={t('settings.subAgents.field.name')}
            value={name}
            placeholder={t('settings.subAgents.placeholder.name')}
            error={fieldErrors.name}
            onChange={(value) => { setName(value); clearFieldError('name') }}
          />
        </div>
        {/* ② 一句话说明 */}
        <div className="px-4 py-3.5" data-testid="sub-agents-field-description">
          <SettingsInput
            label={t('settings.subAgents.field.description')}
            value={description}
            placeholder={t('settings.subAgents.placeholder.description')}
            error={fieldErrors.description}
            onChange={(value) => { setDescription(value); clearFieldError('description') }}
          />
          {/* 审查 R9：主进程按码点截 120（与 polo-admin 同尺，截断是静默的）。
              故意不设 maxLength——它按 UTF-16 码元计数，emoji 会少算，反而
              让计数与落盘口径打架；这里只给码点计数提示（[...str].length）。 */}
          <p className="mt-1 text-xs text-muted-foreground" data-testid="sub-agents-description-counter">
            {Array.from(description).length}/{SUB_AGENT_DESCRIPTION_MAX_CHARS}
          </p>
        </div>
        {/* ③ 模型 — 两张并排单选卡（U5-A），不出现型号名 */}
        <div className="px-4 py-3.5" data-testid="sub-agents-field-tier">
          <div className="mb-2 text-sm font-medium">{t('settings.subAgents.field.tier')}</div>
          <div className="grid grid-cols-2 gap-3">
            <div data-testid="sub-agents-tier-strong">
              <SettingsRadioCard
                value="strong"
                label={t('settings.subAgents.field.tier.strong')}
                description={t('settings.subAgents.field.tier.strong.hint')}
                selected={tier === 'gatekeeper'}
                onClick={() => { setTier('gatekeeper'); clearFieldError('tier') }}
              />
            </div>
            <div data-testid="sub-agents-tier-fast">
              <SettingsRadioCard
                value="fast"
                label={t('settings.subAgents.field.tier.fast')}
                description={t('settings.subAgents.field.tier.fast.hint')}
                selected={tier === 'runner'}
                onClick={() => { setTier('runner'); clearFieldError('tier') }}
              />
            </div>
          </div>
          {fieldErrors.tier && (
            <p className="mt-1 text-xs text-destructive">{fieldErrors.tier}</p>
          )}
        </div>
        {/* ④ 能用哪些工具 — 勾选格常展开，只读/会改动两组（U6-A） */}
        <div className="px-4 py-3.5" data-testid="sub-agents-field-tools">
          <div className="mb-2 text-sm font-medium">{t('settings.subAgents.field.tools')}</div>
          <div className="space-y-3">
            <div>
              <div className="mb-1.5 text-xs font-medium text-muted-foreground">
                {t('settings.subAgents.tools.group.readOnly')}
              </div>
              <div className="grid grid-cols-2 gap-2">
                {READ_TOOLS.map(kind => (
                  <ToolCheckbox
                    key={kind}
                    kind={kind}
                    checked={selectedTools.has(kind)}
                    onToggle={toggleTool}
                  />
                ))}
              </div>
            </div>
            <div>
              {/* 勾选任一风险项时组前显示后果说明 */}
              {anyRiskSelected && (
                <p className="mb-1.5 text-xs text-muted-foreground" data-testid="sub-agents-risk-note">
                  {t('settings.subAgents.tools.riskNote')}
                </p>
              )}
              <div className="mb-1.5 text-xs font-medium text-muted-foreground">
                {t('settings.subAgents.tools.group.write')}
              </div>
              <div className="grid grid-cols-2 gap-2">
                {RISK_TOOLS.map(kind => (
                  <ToolCheckbox
                    key={kind}
                    kind={kind}
                    checked={selectedTools.has(kind)}
                    onToggle={toggleTool}
                  />
                ))}
              </div>
            </div>
          </div>
          {fieldErrors.tools && (
            <p className="mt-1 text-xs text-destructive" data-testid="sub-agents-tools-error">{fieldErrors.tools}</p>
          )}
        </div>
        {/* ⑤ 做法说明 */}
        <div className="px-4 py-3.5" data-testid="sub-agents-field-brief">
          <SettingsTextarea
            label={t('settings.subAgents.field.brief')}
            value={brief}
            placeholder={t('settings.subAgents.placeholder.brief')}
            error={fieldErrors.brief}
            rows={7}
            onChange={(value) => { setBrief(value); clearFieldError('brief') }}
          />
        </div>
      </SettingsCard>

      {/* 底部：删除（仅编辑）在左，取消／保存在右（U4-A + U8-A） */}
      <div className="mt-5 flex items-center gap-3">
        {editing && !storeUnusable && (
          <Button variant="ghost" className="text-destructive hover:bg-destructive/5" data-testid="sub-agents-delete" onClick={() => void handleDelete()}>
            {t('settings.subAgents.action.delete')}
          </Button>
        )}
        <div className="flex-1" />
        <Button variant="ghost" data-testid="sub-agents-cancel" onClick={onClose}>
          {t('settings.subAgents.action.cancel')}
        </Button>
        <Button disabled={saving} data-testid="sub-agents-save" onClick={() => void handleSave()}>
          {t('settings.subAgents.action.save')}
        </Button>
      </div>
    </div>
  )
}

// ============================================
// Official read-only view (U10-A) — no write entry anywhere
// ============================================

function OfficialAgentView({ agent, onBack }: { agent: SubAgentSummary; onBack: () => void }) {
  const { t } = useTranslation()
  const badge = toolBadge(agent.tools)
  return (
    <div data-testid="sub-agents-official-view">
      <div className="mb-5 flex items-center gap-2">
        <Button variant="ghost" size="icon" data-testid="sub-agents-back" aria-label={t('settings.subAgents.action.back')} onClick={onBack}>
          <ArrowLeft className="h-4 w-4" />
        </Button>
        <h2 className="min-w-0 truncate text-base font-semibold">{agent.name}</h2>
      </div>

      <Info_Alert variant="info" inline className="mb-4" data-testid="sub-agents-official-readonly">
        {t('settings.subAgents.official.readOnly')}
      </Info_Alert>

      <SettingsCard divided>
        <div className="flex items-center justify-between gap-3 px-4 py-3.5">
          <span className="text-sm font-medium">{t('settings.subAgents.field.name')}</span>
          <span className="min-w-0 truncate text-sm text-muted-foreground">{agent.name}</span>
        </div>
        <div className="flex items-center justify-between gap-3 px-4 py-3.5">
          <span className="text-sm font-medium">{t('settings.subAgents.field.description')}</span>
          <span className="min-w-0 truncate text-sm text-muted-foreground">{agent.description}</span>
        </div>
        <div className="flex items-center justify-between gap-3 px-4 py-3.5">
          <span className="text-sm font-medium">{t('settings.subAgents.field.tier')}</span>
          <span className="text-sm text-muted-foreground">{t(tierBadgeKey(agent.tier))}</span>
        </div>
        <div className="flex items-center justify-between gap-3 px-4 py-3.5">
          <span className="shrink-0 text-sm font-medium">{t('settings.subAgents.field.tools')}</span>
          <span className="text-sm text-muted-foreground">{t(badge.key)}</span>
        </div>
        <div className="px-4 py-3.5">
          <div className="mb-1 text-sm font-medium">{t('settings.subAgents.field.brief')}</div>
          <p className="whitespace-pre-wrap text-sm text-muted-foreground">{agent.brief}</p>
        </div>
      </SettingsCard>
    </div>
  )
}

// ============================================
// Main page
// ============================================

type ViewState =
  | { kind: 'list' }
  | { kind: 'form'; editing: SubAgentSummary | null }
  | { kind: 'view'; agent: SubAgentSummary }

export default function SubAgentsSettingsPage() {
  const { t } = useTranslation()
  const controller = useSubAgents()
  const [view, setView] = useState<ViewState>({ kind: 'list' })
  const [bannerCode, setBannerCode] = useState<string | null>(null)

  // List-level write banner auto-dismisses on the same window as the undo
  // bar; the X button dismisses immediately.
  useEffect(() => {
    if (bannerCode === null) return
    const timer = setTimeout(() => setBannerCode(null), BANNER_AUTO_DISMISS_MS)
    return () => clearTimeout(timer)
  }, [bannerCode])

  // 审查 R5：保存冲突触发的重拉会把列表条目换成新对象——编辑表单若仍捏着
  // 旧快照（enabled 等字段），重试会把并发改动覆写回去。列表一变就用新条
  // 目重设 view.editing（表单字段是本地 state，不重挂、进行中的输入保留，
  // 只有随编辑条目走的字段拿到新值）；条目已被并发删除则关表单回列表并给
  // notFound 提示。
  useEffect(() => {
    if (view.kind !== 'form' || view.editing === null) return
    const editingId = view.editing.id
    const fresh = controller.user.find(entry => entry.id === editingId)
    if (!fresh) {
      setBannerCode('SUB_AGENTS_NOT_FOUND')
      setView({ kind: 'list' })
      return
    }
    if (fresh !== view.editing) setView({ kind: 'form', editing: fresh })
  }, [controller.user, view])

  // List-level write banner (toggle failures etc.) — dismissible.
  const handleToggleFromList = useCallback(async (agent: SubAgentSummary, enabled: boolean) => {
    const code = await controller.setEnabled(agent.id, enabled)
    if (code !== null) setBannerCode(code)
  }, [controller])

  const backToList = useCallback(() => {
    setBannerCode(null)
    setView({ kind: 'list' })
  }, [])

  return (
    <div className="h-full flex flex-col">
      <PanelHeader title={t('settings.subAgents.title')} />
      <div className="flex-1 min-h-0 mask-fade-y">
        <ScrollArea className="h-full">
          <div className="px-5 py-7 max-w-3xl mx-auto" data-testid="sub-agents-page">
            {bannerCode !== null && view.kind === 'list' && (
              <div className="mb-6 flex items-start justify-between gap-3">
                <Info_Alert variant="error" className="flex-1" data-testid="sub-agents-banner">
                  {t(writeErrorKey(bannerCode))}
                </Info_Alert>
                <Button variant="ghost" size="icon" aria-label={t('common.close')} onClick={() => setBannerCode(null)}>
                  <X className="h-4 w-4" />
                </Button>
              </div>
            )}

            {view.kind === 'list' && (
              <SubAgentsList
                controller={controller}
                onCreate={() => setView({ kind: 'form', editing: null })}
                onEdit={agent => setView({ kind: 'form', editing: agent })}
                onView={agent => setView({ kind: 'view', agent })}
                onToggle={(agent, enabled) => void handleToggleFromList(agent, enabled)}
                onUndoOutcome={(outcome, errorCode) => {
                  if (outcome === 'saved') {
                    setBannerCode(null)
                    return
                  }
                  // 审查 R1：撤销失败不再静默——错误码转与其它写路径相同的
                  // writeError 横幅（字段级 issue 已在撤销条内显示，不带码）。
                  if (errorCode) setBannerCode(errorCode)
                }}
              />
            )}
            {view.kind === 'form' && (
              <SubAgentForm
                editing={view.editing}
                controller={controller}
                onClose={backToList}
                onDeleted={backToList}
              />
            )}
            {view.kind === 'view' && (
              <OfficialAgentView agent={view.agent} onBack={backToList} />
            )}
          </div>
        </ScrollArea>
      </div>
    </div>
  )
}
