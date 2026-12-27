import { describe, expect, it } from 'bun:test'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { resolveRenderableSettingsSubpage } from '../../../../shared/menu-schema'
import { DEFAULT_SETTINGS_SUBPAGE } from '../../../../shared/settings-registry'

/**
 * POO-512 U3 (PAGE-08) — the hand-filled Feishu entry is RETIRED:
 *
 * 1. The messaging settings page no longer renders the Lark row nor mounts
 *    the LarkConnectDialog (the whole dialog file is gone). The BACKEND
 *    stays: testLarkCredentials/saveLarkCredentials channels and the
 *    registry's tryConnect restore path remain for the connector market's
 *    channel orchestration (FCHAT-06) — only the UI entry was removed.
 * 2. The deep link `poloai://settings/messaging` keeps failing closed: the
 *    messaging subpage stays unlisted, so it resolves to the bare-settings
 *    default (never the hand-fill page).
 */

const PAGE_SOURCE_PATH = join(import.meta.dir, '..', 'MessagingSettingsPage.tsx')
const LARK_DIALOG_PATH = join(import.meta.dir, '..', '..', '..', 'components', 'messaging', 'LarkConnectDialog.tsx')

describe('POO-512 U3 messaging 手填飞书下线', () => {
  it('设置页源码不再引用 LarkConnectDialog，也不再渲染 lark 行；对话框文件已删除', () => {
    const source = readFileSync(PAGE_SOURCE_PATH, 'utf-8')
    // Usage-pattern assertions (not a bare substring) so a historical COMMENT
    // naming the retired dialog can't fake a hit.
    expect(source.includes("from '@/components/messaging/LarkConnectDialog'")).toBe(false)
    expect(source.includes('<LarkConnectDialog')).toBe(false)
    expect(source.includes('platform="lark"')).toBe(false)
    expect(source.includes("'lark'")).toBe(false)
    expect(existsSync(LARK_DIALOG_PATH)).toBe(false)
  })

  it('resolveRenderableSettingsSubpage("messaging") 回落默认页（深链不再落手填页）', () => {
    expect(resolveRenderableSettingsSubpage('messaging')).toBe(DEFAULT_SETTINGS_SUBPAGE)
  })
})
