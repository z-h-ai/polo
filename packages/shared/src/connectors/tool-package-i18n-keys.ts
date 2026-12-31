/**
 * POO-636 评审修订 5 — the i18n KEY MANIFEST of the tool-connector surface.
 *
 * Card C (market 双区 + credential wizard) CONSUMES these keys and must not
 * invent its own — this manifest is the contract. The consistency test
 * asserts every key below exists in ALL SEVEN locales, and that every
 * per-seat key a package declares (name/tagline/sourceNote/field
 * label+placeholder) is part of the manifest, so the declarations and the
 * locales can never drift apart.
 */

import type { ToolConnectorPackage } from './tool-package'
import { TOOL_CONNECTOR_PACKAGES } from './tool-package'

/**
 * The static UI keys: the market's two sections, the wizard, the tool card,
 * the disconnect sentence, and the key-invalid failure bucket. Grouped by
 * surface; the `connector.` prefix is alphabetical-ordered overall (the
 * locale files are flat sorted maps).
 */
export const TOOL_CONNECTOR_UI_I18N_KEYS: readonly string[] = [
  // Market sections (双区: 消息通道 / 应用连接).
  'connector.market.section.apps',
  // POO-638 card C: the 应用连接 section's empty state (every seat ships
  // probe:pending, so the section starts empty on purpose).
  'connector.market.section.apps.empty',
  'connector.market.section.messaging',
  // Failure bucket (POO-635: 新增「密钥无效/过期」桶，七语).
  'connector.fail.detail.keyInvalid',
  // Tool failure reasons (POO-636 评审 P2-3: reason 专属句，卡 C 消费).
  'connector.fail.reason.authExpired',
  'connector.fail.reason.toolOauthFailed',
  // Tool card.
  // POO-638 card C: stdio seats carry no session wiring yet — the card hint
  // says so instead of the http seats' dataHint sentence.
  'connector.tool.card.chatComingSoon',
  'connector.tool.card.connect',
  'connector.tool.card.connected',
  'connector.tool.card.dataHint',
  'connector.tool.card.disconnect',
  // Credential wizard.
  'connector.tool.wizard.cancel',
  'connector.tool.wizard.connect',
  'connector.tool.wizard.failed',
  'connector.tool.wizard.intro',
  'connector.tool.wizard.keyHelp',
  'connector.tool.wizard.oauth.retry',
  'connector.tool.wizard.oauth.start',
  'connector.tool.wizard.oauth.waiting',
  'connector.tool.wizard.success',
  'connector.tool.wizard.title',
  'connector.tool.wizard.validating',
  // Disconnect.
  'connector.tool.disconnect.body',
]

/**
 * The per-seat keys ONE package contributes: name + tagline always, the
 * source note for non-official seats, and the label + placeholder of every
 * apikey field.
 */
export function toolConnectorPackageI18nKeys(pkg: ToolConnectorPackage): string[] {
  const keys = [pkg.nameKey, pkg.taglineKey]
  if (pkg.trust.sourceNoteKey) keys.push(pkg.trust.sourceNoteKey)
  if (pkg.auth.kind === 'apikey') {
    for (const field of pkg.auth.fields) keys.push(field.labelKey, field.placeholderKey)
  }
  return keys
}

/** EVERY key of the tool-connector surface (static UI + all 16 seats). */
export const TOOL_CONNECTOR_I18N_KEYS: readonly string[] = [
  ...TOOL_CONNECTOR_UI_I18N_KEYS,
  ...TOOL_CONNECTOR_PACKAGES.flatMap(toolConnectorPackageI18nKeys),
]
