// POO-673 C6 — user-settings 旅程导航清单 fail-fast fixture（不起客户端）。
//
// AC-C6-10 的本地可跑半边：旅程脚本里的导航清单（POLO_NAV_IDS /
// NAV_LOCALE_KEYS / PAGE_ANCHOR_SELECTOR）与生产单一事实源
// （shared/settings-registry 的 SETTINGS_PAGES，按 menu-schema 的可见性
// 过滤口径）逐行对账——注册表加了/挪了分类而旅程没跟上时，这条先红。
// 真机导航断言仍归旅程 run --section nav（C7 集中验收）。
//
// 运行：bun test apps/electron/e2e/live-admin/journeys/user-settings.test.ts

import { describe, expect, it } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const { SETTINGS_PAGES } = await import('../../../src/shared/settings-registry')

const {
  POLO_NAV_IDS,
  NAV_LOCALE_KEYS,
  PAGE_ANCHOR_SELECTOR,
} = await import('./user-settings.ts')

/** menu-schema 的可见性过滤口径（server feature-flag 页/messaging/diagnostics 不进任何导航）。 */
const HIDDEN_FROM_NAVIGATOR = new Set(['server', 'messaging', 'diagnostics'])

const REGISTRY_POLO_ORDER = SETTINGS_PAGES
  .filter(page => page.scope === 'polo' && !HIDDEN_FROM_NAVIGATOR.has(page.id))
  .map(page => page.id)

describe('user-settings 旅程导航清单对账（POO-673 fail-fast）', () => {
  it('POLO_NAV_IDS 与注册表 polo 可见分类逐行同序（新分类不进旅程即红）', () => {
    expect([...POLO_NAV_IDS]).toEqual(REGISTRY_POLO_ORDER)
  })

  it('NAV_LOCALE_KEYS 每个 id 都带注册表的 labelKey/descriptionKey，且键在 zh-Hans 与 en 语言包里存在', () => {
    const zhHans = JSON.parse(readFileSync(
      join(import.meta.dir, '../../../../../packages/shared/src/i18n/locales/zh-Hans.json'), 'utf8',
    )) as Record<string, string>
    const en = JSON.parse(readFileSync(
      join(import.meta.dir, '../../../../../packages/shared/src/i18n/locales/en.json'), 'utf8',
    )) as Record<string, string>
    for (const id of POLO_NAV_IDS) {
      const keys = NAV_LOCALE_KEYS[id]
      expect(keys, `NAV_LOCALE_KEYS 缺 ${id}`).toBeTruthy()
      const page = SETTINGS_PAGES.find(page => page.id === id)!
      expect(keys.labelKey).toBe(page.labelKey)
      expect(keys.descKey).toBe(page.descriptionKey)
      expect(zhHans[keys.labelKey], `${keys.labelKey} 缺 zh-Hans 文案`).toBeTruthy()
      expect(zhHans[keys.descKey], `${keys.descKey} 缺 zh-Hans 文案`).toBeTruthy()
      expect(en[keys.labelKey], `${keys.labelKey} 缺 en 文案`).toBeTruthy()
      expect(en[keys.descKey], `${keys.descKey} 缺 en 文案`).toBeTruthy()
    }
  })

  it('PAGE_ANCHOR_SELECTOR 覆盖每个分类（shortcuts 按文档用文字锚点单独等）', () => {
    for (const id of POLO_NAV_IDS) {
      if (id === 'shortcuts') continue
      expect(PAGE_ANCHOR_SELECTOR[id], `PAGE_ANCHOR_SELECTOR 缺 ${id}`).toBeTruthy()
    }
  })
})
