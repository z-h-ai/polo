import {
  describe,
  expect,
  it,
  mock,
} from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { createElement, type ReactNode } from 'react'
import { i18n, setupI18n, SUPPORTED_LANGUAGE_CODES } from '@polo-ai/shared/i18n'
import type { DelegateTier } from '@polo-ai/shared/agent/delegate/contract'
import type { SubAgentToolSelection } from '@polo-ai/shared/agent/delegate/library/types'
import { SUB_AGENT_TOOL_NAMES } from '@polo-ai/shared/agent/delegate/library/types'

// Runs in its OWN bun process (isolated suite); nothing renders and nothing
// touches the electronAPI seam.

if (typeof window === 'undefined') {
  GlobalRegistrator.register()
}
setupI18n()

// ── heavy host components: same stubs as the interaction suite (import-only) ──
mock.module('@/components/app-shell/PanelHeader', () => ({
  PanelHeader: ({ title }: { title: string }) => createElement('div', null, title),
}))
mock.module('@/components/ui/scroll-area', () => ({
  ScrollArea: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
}))
mock.module('@polo-ai/ui', () => ({
  Spinner: () => createElement('span', { 'data-testid': 'spinner' }),
}))
mock.module('@/components/ui/switch', () => ({
  Switch: () => createElement('button', { type: 'button', role: 'switch' }),
}))

const { default: SubAgentsSettingsPage } = await import('../SubAgentsSettingsPage')
const {
  TOOL_LABEL_KEYS,
  toolBadge,
  tierBadgeKey,
  writeErrorKey,
  issueErrorKey,
} = await import('../SubAgentsSettingsPage') as typeof import('../SubAgentsSettingsPage')
void SubAgentsSettingsPage

// ── 审查 R7：六张映射表走 t(变量)，lint:i18n:coverage 看不见 ────────────────
// 这里遍历每张映射表的全部出键，断言键在**每一门语言**的资源包里都存在。
// 判定用资源包 hasOwn 而不是 i18n.exists(key, { lng })：exists 会沿
// fallbackLng（en）继续解析，缺译的 locale 会被 en 兜成假绿——hasOwn 才是
// 逐语言无兜底的精确判定（lint:i18n:parity 保证键集同构，这里把「键确实
// 存在」钉死在测试层，注释不再虚指 coverage lint）。

/** Collect the distinct keys a mapping emits over an exhaustive input sweep. */
function collectKeys(keys: readonly string[]): string[] {
  return [...new Set(keys)]
}

// toolBadge 的七分支全扫（七分法定义了七个互异键）。
const BADGE_SELECTIONS: readonly SubAgentToolSelection[] = [
  { mode: 'all' },
  { mode: 'custom', names: [] },
  { mode: 'custom', names: ['read', 'grep', 'find', 'ls', 'edit'] },
  { mode: 'custom', names: ['edit'] },
  { mode: 'custom', names: ['read', 'grep', 'find', 'ls', 'bash'] },
  { mode: 'custom', names: ['bash'] },
  { mode: 'custom', names: ['read'] },
]

const TIERS: readonly DelegateTier[] = ['gatekeeper', 'runner']

// 写通道错误码 + 兜底（default 与 WRITE_FAILED 同键 → 6 个互异键）。
const WRITE_ERROR_CODES: readonly (string | null)[] = [
  'SUB_AGENTS_INVALID_REQUEST',
  'SUB_AGENTS_NOT_FOUND',
  'SUB_AGENTS_REVISION_CONFLICT',
  'SUB_AGENTS_STORE_UNUSABLE',
  'SUB_AGENTS_OFFLINE_READ_ONLY',
  'SUB_AGENTS_WRITE_FAILED',
  null,
  'SOME_TRANSPORT_CODE',
]

// 草稿尺闭合 13 词（SubAgentDraftIssue['reason'] 全枚举）。
// satisfies 钉（复查跟进 4）：词表扩员而本清单没跟上时编译期报错。
const ISSUE_REASONS = [
  'name_required',
  'name_too_long',
  'name_unpublishable',
  'description_required',
  'description_too_long',
  'description_forbidden_chars',
  'brief_required',
  'brief_too_long',
  'tools_empty',
  'tools_unknown',
  'tier_unknown',
  'reserved_name',
  'duplicate_name',
] as const satisfies readonly import('../../../../shared/sub-agent-types').SubAgentIssue['reason'][]

const KEY_SETS: Record<string, string[]> = {
  toolLabels: collectKeys(SUB_AGENT_TOOL_NAMES.map(kind => TOOL_LABEL_KEYS[kind])),
  toolBadges: collectKeys(BADGE_SELECTIONS.map(tools => toolBadge(tools).key)),
  tierBadges: collectKeys(TIERS.map(tier => tierBadgeKey(tier))),
  writeErrors: collectKeys(WRITE_ERROR_CODES.map(writeErrorKey)),
  issueErrors: collectKeys(ISSUE_REASONS.map(issueErrorKey)),
}

describe('SubAgentsSettingsPage mapping tables — per-locale key existence (审查 R7)', () => {
  it('every mapping-table sweep yields the expected number of DISTINCT keys (drift guard)', () => {
    expect(KEY_SETS.toolLabels).toHaveLength(7)
    expect(KEY_SETS.toolBadges).toHaveLength(7)
    expect(KEY_SETS.tierBadges).toHaveLength(2)
    expect(KEY_SETS.writeErrors).toHaveLength(6)
    expect(KEY_SETS.issueErrors).toHaveLength(13)
  })

  it('every mapping-table key exists in EVERY supported locale bundle', () => {
    const allKeys = collectKeys(Object.values(KEY_SETS).flat())
    expect(allKeys.length).toBe(7 + 7 + 2 + 6 + 13)
    for (const lng of SUPPORTED_LANGUAGE_CODES) {
      const bundle = i18n.getResourceBundle(lng, 'translation') as Record<string, string> | undefined
      expect(bundle).toBeTruthy()
      for (const key of allKeys) {
        expect(Object.hasOwn(bundle!, key)).toBe(true)
      }
    }
  })
})
