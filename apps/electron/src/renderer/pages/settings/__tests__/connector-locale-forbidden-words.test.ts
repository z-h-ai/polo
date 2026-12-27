import { describe, expect, it } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

/**
 * POO-512 U3 — the connector copy speaks 人话: no admin/credentials jargon
 * in any locale's `connector.*` keys.
 *
 * Forbidden words (black-jargon / schema leaks in Chinese copy):
 *   「配置」「凭据」「参数」
 *
 * Scope: EVERY `connector.*` key in all seven locales, MINUS the allow list —
 * the WeCom modal's form labels/placeholders/hints and its help link are the
 * ONE place where the user literally pastes their Bot ID / Secret / doc URL,
 * so naming the fields there is the paste guide, not jargon.
 *
 * Additional field-name rule: 「Bot ID」/「Secret」 must never appear in the
 * fail/toast/boundary-kind keys (key segment matches fail|toast|boundary) —
 * those sentences reach users who have nothing to paste yet.
 *
 * On a hit the assertion message names the offending key(s).
 */

const LOCALES_DIR = join(import.meta.dir, '..', '..', '..', '..', '..', '..', '..', 'packages', 'shared', 'src', 'i18n', 'locales')
const LANGUAGES = ['zh-Hans', 'en', 'es', 'ja', 'de', 'pl', 'hu'] as const

const FORBIDDEN_WORDS = ['配置', '凭据', '参数']

/** The WeCom modal's paste-guide surface: form labels/placeholders/hint + help link + its two buttons. */
const ALLOWED_KEYS = new Set([
  'connector.modal.wecom.botIdLabel',
  'connector.modal.wecom.botIdPlaceholder',
  'connector.modal.wecom.secretLabel',
  'connector.modal.wecom.secretPlaceholder',
  'connector.modal.wecom.docUrlLabel',
  'connector.modal.wecom.docUrlPlaceholder',
  'connector.modal.wecom.docUrlHint',
  'connector.modal.wecom.guideLink',
  'connector.modal.wecom.testConnection',
  'connector.modal.wecom.saveAndConnect',
])

/** 「Bot ID」/「Secret」 only ever allowed inside the allow-listed paste-guide keys. */
const FIELD_NAME_KIND_SEGMENT = /fail|toast|boundary/i
const FIELD_NAME_PATTERN = /bot\s*id|secret/i

describe('POO-512 U3 connector 文案禁用词扫描（七语 × connector.*）', () => {
  it('零禁用词命中（允许清单内的表单粘贴指引除外）', () => {
    const wordHits: string[] = []
    const fieldNameHits: string[] = []
    for (const lang of LANGUAGES) {
      const data = JSON.parse(readFileSync(join(LOCALES_DIR, `${lang}.json`), 'utf-8')) as Record<string, string>
      for (const [key, value] of Object.entries(data)) {
        if (!key.startsWith('connector.')) continue
        if (ALLOWED_KEYS.has(key)) continue
        const text = String(value)
        for (const word of FORBIDDEN_WORDS) {
          if (text.includes(word)) wordHits.push(`${lang} · ${key} → 含「${word}」`)
        }
        const isFailToastBoundaryKind = key.split('.').some(segment => FIELD_NAME_KIND_SEGMENT.test(segment))
        if (isFailToastBoundaryKind && FIELD_NAME_PATTERN.test(text)) {
          fieldNameHits.push(`${lang} · ${key} → 含字段名（Bot ID/Secret）`)
        }
      }
    }
    // On failure bun prints the arrays — the key names ARE the report.
    expect(wordHits).toEqual([])
    expect(fieldNameHits).toEqual([])
  })
})
