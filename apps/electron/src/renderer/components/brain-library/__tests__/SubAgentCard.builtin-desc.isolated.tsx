/**
 * POO-563 P2 — 脑库内置卡说明行的 i18n 回归钉（脑库 v1 真机首验缺陷 #1）：
 *
 * SubAgentCard 的内置分支曾把 BUILTIN_DESC_KEYS 查到的 i18n 键**直接渲染**
 * （description = 键字面量），所有语言的说明行都显示
 * `brainLibrary.builtin.scoutDesc / generalDesc' 原文（证据：
 * A-assertions.json desc 字段）。修法：键过 t()；键面查不到（未知内置 id）
 * 保持 null——不渲染说明行，也不造文案。
 *
 * 本文件断言（mount recipe 同 BrainLibraryView.states.interaction.isolated
 * 的隔离子集——卡片只依赖 I18nextProvider，无产品空间上下文 / electronAPI）：
 * - 内置两卡的说明行 = 当前语言的 t() 文案（en 与 zh-Hans 双语言实证），
 *   任何位置不出现 `brainLibrary.builtin.*' 键字面量；
 * - 未知内置 id：无说明行、无键字面量回退；
 * - 沉淀卡证据行不受影响（batch 模板照常渲染）。
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { createElement, type ReactElement } from 'react'
import { I18nextProvider } from 'react-i18next'
import { i18n, setupI18n } from '@polo-ai/shared/i18n'
import type { BrainLibraryAgentSummary } from '../../../../shared/brain-library-types'

// Register only when no window exists yet (shared bun test process).
if (typeof window === 'undefined') {
  GlobalRegistrator.register()
}
setupI18n()

const { cleanup, render, screen } = await import('@testing-library/react')
const { SubAgentCard } = await import('../SubAgentCard')

function builtinEntry(id: string, labelKey: string, capability: 'read' | 'bash' = 'read'): BrainLibraryAgentSummary {
  return { id, name: id === 'builtin:scout' ? '探查' : '通用', layer: 'builtin', capability, createdAt: 0, labelKey } as BrainLibraryAgentSummary
}

function depositEntry(): BrainLibraryAgentSummary {
  return {
    id: 'dep_card1',
    name: '跑回归脚本',
    layer: 'personal',
    capability: 'bash',
    createdAt: 1_700_000_000_000,
    evidence: { trigger: 'batch', at: 1_700_000_000_000, completedCount: 5, windowDays: 0, batchTotal: 5, sampleTitles: ['修一下构建'] },
  } as BrainLibraryAgentSummary
}

function cardTree(entry: BrainLibraryAgentSummary): ReactElement {
  return createElement(I18nextProvider, { i18n }, createElement(SubAgentCard, { entry })) as ReactElement
}

beforeEach(async () => {
  await i18n.changeLanguage('en')
})

afterEach(() => {
  cleanup()
})

describe('POO-563 P2：内置卡说明渲染本地化文案（非 i18n 键字面量）', () => {
  it('en：两内置卡说明行 = t() 文案，正文无 brainLibrary.builtin.* 键原文', () => {
    render(cardTree(builtinEntry('builtin:scout', 'brainLibrary.builtin.scout')))
    const scout = screen.getByTestId('brain-library-card-builtin:scout')
    expect(scout.textContent).toContain(i18n.t('brainLibrary.builtin.scoutDesc'))
    expect(scout.textContent).not.toContain('brainLibrary.builtin.scoutDesc')
    expect(scout.textContent).not.toContain('brainLibrary.builtin.generalDesc')

    cleanup()
    render(cardTree(builtinEntry('builtin:general', 'brainLibrary.builtin.general', 'bash')))
    const general = screen.getByTestId('brain-library-card-builtin:general')
    expect(general.textContent).toContain(i18n.t('brainLibrary.builtin.generalDesc'))
    expect(general.textContent).not.toContain('brainLibrary.builtin.generalDesc')
  })

  it('zh-Hans：说明行随语言切换（本地化而非键字面量——缺陷为全语言同影响）', async () => {
    await i18n.changeLanguage('zh-Hans')
    render(cardTree(builtinEntry('builtin:scout', 'brainLibrary.builtin.scout')))
    const scout = screen.getByTestId('brain-library-card-builtin:scout')
    expect(scout.textContent).toContain(i18n.t('brainLibrary.builtin.scoutDesc'))
    expect(scout.textContent).toContain('找到位置、读内容、给出处')
    expect(scout.textContent).not.toContain('brainLibrary.builtin.scoutDesc')
  })

  it('未知内置 id：无说明行，也不把键面缺失渲染成文案或键原文', () => {
    render(cardTree(builtinEntry('builtin:unknown', 'brainLibrary.builtin.scout')))
    const card = screen.getByTestId('brain-library-card-builtin:unknown')
    expect(card.textContent).not.toContain('brainLibrary.builtin.scoutDesc')
    expect(card.textContent).not.toContain('Locates, reads and reports')
    // 说明行整个缺席（卡片只有标题 + 能力徽标两段文本）。
    expect(card.querySelectorAll('p').length).toBe(0)
  })

  it('沉淀卡证据行不受影响：batch 模板照常本地化渲染', async () => {
    render(cardTree(depositEntry()))
    const card = screen.getByTestId('brain-library-card-dep_card1')
    expect(card.textContent).toContain(i18n.t('brainLibrary.evidence.batch', { count: 5 }))
    expect(card.textContent).toContain('跑回归脚本')
  })
})
