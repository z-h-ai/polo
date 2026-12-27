import { expect, it } from 'bun:test'
import { i18n, setupI18n } from '@polo-ai/shared/i18n'
import { POLO_APP_ID } from '../../../shared/tab-browser-types'
import { localizedAppName, localizedTabTitle } from '../tab-display-name'

setupI18n()

const LANGUAGES = ['en', 'zh-Hans', 'de', 'es', 'hu', 'ja', 'pl']

// product-closure U7 (LV-E02): a tab restored from an OLD snapshot carries the
// zh-Hans literal as `title` — the id override must replace it in EVERY
// language, and the built-in name must follow language switches. (POO-205:
// the knowledge-base built-in retired; the assistant is the only built-in.)
for (const language of LANGUAGES) {
  it(`U7 zh-Hans literal title is overridden by id in ${language}`, () => {
    const t = i18n.getFixedT(language)
    const legacyPolo = { appId: POLO_APP_ID, title: 'Polo 助手', type: 'polo' as const }

    expect(localizedTabTitle(legacyPolo, t)).toBe(t('tabName.poloAssistant'))
    expect(t('tabName.poloAssistant')).not.toContain('tabName.')
  })
}

for (const language of LANGUAGES) {
  it(`U7 type-based fallbacks override stale titles in ${language}`, () => {
    const t = i18n.getFixedT(language)
    const poloByType = { appId: 'third-party', title: 'Polo 助手', type: 'polo' as const }

    expect(localizedTabTitle(poloByType, t)).toBe(t('tabName.poloAssistant'))
  })
}

it('U7 third-party / custom names are never rewritten', () => {
  const t = i18n.getFixedT('zh-Hans')
  const thirdParty = { appId: 'acme-dashboard', title: 'Acme 看板', type: 'webapp' as const }
  const customNamed = { appId: 'acme-dashboard', title: '我的工具', type: 'webapp' as const }

  expect(localizedTabTitle(thirdParty, t)).toBe('Acme 看板')
  expect(localizedTabTitle(customNamed, t)).toBe('我的工具')
})

it('U7 built-in app definitions resolve at render time per language', () => {
  const zh = i18n.getFixedT('zh-Hans')
  const en = i18n.getFixedT('en')

  expect(localizedAppName({ id: POLO_APP_ID, name: 'Polo 助手' }, zh)).toBe(zh('tabName.poloAssistant'))
  expect(localizedAppName({ id: POLO_APP_ID, name: 'Polo 助手' }, en)).toBe('Polo Assistant')
  expect(localizedAppName({ id: 'acme', name: 'Acme App' }, en)).toBe('Acme App')
})

// ── POO-326 U5: embedded admin console tab titles ───────────────────────────
for (const language of LANGUAGES) {
  it(`POO-326 U5 admin console titles resolve per kind and language (${language})`, () => {
    const t = i18n.getFixedT(language)
    const accountId = 'account-admin'

    expect(localizedTabTitle({
      appId: 'admin-console-enterprise', title: 'Console Page Title', type: 'webapp',
      adminConsole: { accountId, kind: 'enterprise-console' },
    }, t)).toBe(t('topbar.account.enterpriseAdmin'))
    expect(localizedTabTitle({
      appId: 'admin-console-creator', title: 'Whatever', type: 'webapp',
      adminConsole: { accountId, kind: 'creator-center' },
    }, t)).toBe(t('topbar.account.creatorCenter'))
    expect(localizedTabTitle({
      appId: 'admin-console-create-enterprise', title: 'Whatever', type: 'webapp',
      adminConsole: { accountId, kind: 'create-enterprise' },
    }, t)).toBe(t('productSpace.switcher.createEnterprise'))
    // The resolved strings are real translations, never raw keys.
    expect(t('productSpace.switcher.createEnterprise')).not.toContain('productSpace.')
  })
}

// ── POO-562 (脑库卡 G): the brain library built-in resolves at render time ──
for (const language of LANGUAGES) {
  it(`POO-562 brain library title resolves per language, stale literal overridden (${language})`, () => {
    const t = i18n.getFixedT(language)

    // A tab restored from an old snapshot carries the zh-Hans literal「脑库」
    // — the id override replaces it in EVERY language.
    expect(localizedTabTitle({
      appId: 'brain-library', title: '脑库', type: 'webapp', id: 'brain-library',
    }, t)).toBe(t('brainLibrary.tabTitle'))
    // Match by constant tab id alone too (strip items identify via id).
    expect(localizedTabTitle({
      appId: 'third-party', title: 'Whatever', type: 'webapp', id: 'brain-library',
    }, t)).toBe(t('brainLibrary.tabTitle'))
    expect(localizedAppName({ id: 'brain-library', name: '脑库' }, t)).toBe(t('brainLibrary.tabTitle'))
    // The resolved strings are real translations, never raw keys.
    expect(t('brainLibrary.tabTitle')).not.toContain('brainLibrary.')
  })
}
