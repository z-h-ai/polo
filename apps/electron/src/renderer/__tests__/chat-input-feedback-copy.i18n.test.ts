/**
 * Focus tests: chat-input feedback copy i18n contract.
 *
 * Three UX copy fixes must stay available in ALL 7 locales:
 *  - chat.attachments.storeFailedWarning: the send-time warning card for
 *    attachments that could not be stored on disk ({{count}} + {{names}});
 *    previously a hardcoded English string inside App.tsx.
 *  - chatInput.pasteConvertedToFile: the sonner heads-up when a >100-line
 *    paste is converted into a .txt attachment ({{name}}).
 *  - The composer panels' flat footer hint trio (POO-402, Q7 定案) —
 *    chat.flatPanel.hintFiles (@ panel) / hintModes (/ panel) /
 *    hintSkills ($ panel) — must exist consistently in every locale; each
 *    key names its OWN panel's scope (the old "one shared capability-list
 *    description" contract retired with the tabbed panels).
 * Project-session asset mentions have their own copy (AssetMentionPopover)
 * and are intentionally out of scope here.
 */
import { describe, it, expect, beforeAll } from 'bun:test'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { i18n, setupI18n } from '@polo-ai/shared/i18n/setupI18n'

const LOCALES_DIR = join(import.meta.dir, '../../../../../packages/shared/src/i18n/locales')
const localeFiles = readdirSync(LOCALES_DIR).filter(f => f.endsWith('.json')).sort()

const locales: Record<string, Record<string, string>> = {}
for (const file of localeFiles) {
  locales[file.replace('.json', '')] = JSON.parse(readFileSync(join(LOCALES_DIR, file), 'utf-8'))
}

const WARNING_KEY = 'chat.attachments.storeFailedWarning'
const PASTE_KEY = 'chatInput.pasteConvertedToFile'
const DESCRIPTION_KEYS = [
  'chat.flatPanel.hintFiles',   // @ panel footer hint — project files
  'chat.flatPanel.hintModes',   // / panel footer hint — modes & prompts
  'chat.flatPanel.hintSkills',  // $ panel footer hint — skills
] as const

beforeAll(() => { setupI18n() })

describe('attachment store-failed warning copy', () => {
  it('exists in every locale with {{count}} and {{names}} interpolation', () => {
    for (const [lang, translations] of Object.entries(locales)) {
      const value = translations[WARNING_KEY]
      expect(value, `[${lang}] missing ${WARNING_KEY}`).toBeDefined()
      expect(value).toContain('{{count}}')
      expect(value).toContain('{{names}}')
    }
  })

  it('resolves through i18n with count and names (plural-safe base key)', async () => {
    await i18n.changeLanguage('en')
    const one = i18n.t(WARNING_KEY, { count: 1, names: 'a.txt' }) as string
    const two = i18n.t(WARNING_KEY, { count: 2, names: 'a.txt, b.md' }) as string
    expect(one).toContain('a.txt')
    expect(one).toContain('1')
    expect(two).toContain('a.txt, b.md')
    expect(one).not.toContain('{{count}}')
    expect(one).not.toContain('{{names}}')
  })

  it('tells the user the next step (re-add and send again)', () => {
    // Plain-language next step, no bare technical failure text.
    expect(locales['en'][WARNING_KEY].toLowerCase()).toContain('re-add')
    expect(locales['zh-Hans'][WARNING_KEY]).toContain('重新添加')
  })
})

describe('paste-to-attachment heads-up copy', () => {
  it('exists in every locale with {{name}} interpolation', () => {
    for (const [lang, translations] of Object.entries(locales)) {
      const value = translations[PASTE_KEY]
      expect(value).toBeDefined()
      expect(value).toContain('{{name}}')
    }
  })

  it('explains the text becomes a file attachment, not message body', () => {
    expect(locales['zh-Hans'][PASTE_KEY]).toContain('附件')
    expect(locales['en'][PASTE_KEY]).toContain('attachment')
  })
})

describe('flat panel footer hint trio stays unified', () => {
  it('all three keys exist in every locale', () => {
    for (const [lang, translations] of Object.entries(locales)) {
      for (const key of DESCRIPTION_KEYS) {
        expect(translations[key], `[${lang}] missing ${key}`).toBeDefined()
      }
    }
  })

  it('each hint names its OWN panel scope (Q7 定案 — the footer no longer describes one shared capability list)', () => {
    // @ → project files · / → modes & prompts · $ → skills
    const en = locales['en']
    expect(en[DESCRIPTION_KEYS[0]].toLowerCase()).toContain('file')
    expect(en[DESCRIPTION_KEYS[1]].toLowerCase()).toContain('prompt')
    expect(en[DESCRIPTION_KEYS[2]].toLowerCase()).toContain('skill')
    // The three hints describe three DIFFERENT surfaces — no duplicated copy.
    expect(new Set(DESCRIPTION_KEYS.map(key => en[key])).size).toBe(3)
    // zh-Hans mirrors the same three scopes.
    const zh = locales['zh-Hans']
    expect(zh[DESCRIPTION_KEYS[0]]).toContain('文件')
    expect(zh[DESCRIPTION_KEYS[1]]).toContain('提示词')
    expect(zh[DESCRIPTION_KEYS[2]]).toContain('技能')
  })
})
