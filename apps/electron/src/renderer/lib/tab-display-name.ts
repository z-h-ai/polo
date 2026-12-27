import type { TFunction } from 'i18next'
import {
  BRAIN_LIBRARY_APP_ID,
  CONNECTOR_APP_ID,
  POLO_APP_ID,
  type AdminConsoleTabKind,
  type AppDefinition,
  type TabInstance,
} from '../../shared/tab-browser-types'

/**
 * POO-326 U5: the embedded admin console tab titles resolve at RENDER time
 * from the kind — the console pages' own titles must never leak into the
 * strip (no page-title write-back), and a restored tab displays in the
 * CURRENT language. `create-enterprise` shares the account-menu entry's
 * string.
 */
const ADMIN_CONSOLE_TITLE_KEYS: Record<AdminConsoleTabKind, string> = {
  'enterprise-console': 'topbar.account.enterpriseAdmin',
  'creator-center': 'topbar.account.creatorCenter',
  'create-enterprise': 'productSpace.switcher.createEnterprise',
}

/**
 * product-closure U7 (LV-E02): the built-in app display name is an i18n key
 * resolved at RENDER time — the persisted `title`/`name` (historically the
 * zh-Hans literal 'Polo 助手') is only a non-secret fallback for persistence
 * debugging. Overridden by built-in app id, so a tab restored from an old
 * localStorage snapshot displays in the CURRENT language and flips
 * immediately on language change; third-party and user-renamed apps keep
 * their stored names untouched. (POO-205: the enterprise-KB built-in
 * retired — the assistant is the only built-in left.)
 */
export function localizedTabTitle(
  // POO-486 U0: `id` is optional so the existing literal callers (tests,
  // strip items that always carry it in production) keep compiling — the
  // connector singleton is identified by appId OR the constant tab id.
  tab: Pick<TabInstance, 'appId' | 'title' | 'type' | 'adminConsole'> & { id?: string },
  t: TFunction,
): string {
  if (tab.adminConsole) return t(ADMIN_CONSOLE_TITLE_KEYS[tab.adminConsole.kind])
  // POO-392: the settings tab resolves its title at render time like every
  // other built-in tab — the persisted zh-Hans literal is only a fallback.
  if (tab.type === 'settings') return t('sidebar.settings')
  if (tab.appId === POLO_APP_ID || tab.type === 'polo') return t('tabName.poloAssistant')
  // POO-486 U0: the connector market builtin resolves at render time too.
  if (tab.appId === CONNECTOR_APP_ID || tab.id === CONNECTOR_APP_ID) return t('connector.tabTitle')
  // POO-562 (脑库卡 G): the brain library builtin resolves at render time —
  // a restored tab (or its strip item) displays in the CURRENT language.
  if (tab.appId === BRAIN_LIBRARY_APP_ID || tab.id === BRAIN_LIBRARY_APP_ID) return t('brainLibrary.tabTitle')
  return tab.title
}

/** Same override for catalog/home-app surfaces that render an AppDefinition name. */
export function localizedAppName(
  app: Pick<AppDefinition, 'id' | 'name'>,
  t: TFunction,
): string {
  if (app.id === POLO_APP_ID) return t('tabName.poloAssistant')
  // POO-486 U0: the connector market builtin keeps the same render-time rule.
  if (app.id === CONNECTOR_APP_ID) return t('connector.tabTitle')
  // POO-562 (脑库卡 G): the brain library builtin keeps the same rule.
  if (app.id === BRAIN_LIBRARY_APP_ID) return t('brainLibrary.tabTitle')
  return app.name
}
