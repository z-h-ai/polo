/**
 * AppSettingsPage —「通用」(POO-391 U5)
 *
 * Client-shell (Polo scope) app-level settings that apply across all
 * workspaces, in four groups:
 * - 启动: launch at login (packaged darwin/win32 builds only; the OS
 *   login-item registry is the single source of truth — no config key)
 * - 屏幕: keep screen awake while running
 * - 网络: network proxy (explicit save/reset, the ONLY non-instant group)
 * - 恢复: restore default settings (config key deletion + main-process side
 *   effects via `settings:resetDefaults`, then the renderer resets its own
 *   theme / workspace-permission / shared-atom layers)
 *
 * The former「通知」and「关于」sections moved to their own pages
 * (NotificationsSettingsPage / AboutSettingsPage, POO-391 U2/U6).
 *
 * Unsaved proxy edits: the leave guard seam (settingsLeaveGuardAtom) asks
 * 「放弃未保存的修改？」 before a category switch / 返回 / tab close; and the
 * dirty form is kept in a module-level draft so switching to another TAB
 * (which unmounts this page — no guard seam there) still restores it on the
 * way back (派发方裁决 6). The guard ALWAYS clears itself on unmount so the
 * settings tab can never deadlock.
 *
 * Note: Appearance settings (theme, font, UI size) live in
 * AppearanceSettingsPage; AI tool capabilities moved to ToolsSettingsPage.
 */

import { useState, useEffect, useCallback, useMemo, useRef } from 'react'
import { useTranslation } from 'react-i18next'
import { useSetAtom, useStore } from 'jotai'
import { toast } from 'sonner'
import { PanelHeader } from '@/components/app-shell/PanelHeader'
import { ScrollArea } from '@/components/ui/scroll-area'
import { Button } from '@/components/ui/button'
import { HeaderMenu } from '@/components/ui/HeaderMenu'
import { useConfirmDialog } from '@/components/ui/confirm-dialog'
import { navigate, routes } from '@/lib/navigate'
import { Spinner } from '@polo-ai/ui'
import {
  DEFAULT_CYCLABLE_PERMISSION_MODES,
  DEFAULT_PERMISSION_MODE,
} from '@polo-ai/shared/agent/modes'
import type { DetailsPageMeta } from '@/lib/navigation-registry'
import type { NetworkProxySettings } from '../../../shared/types'
import { getSettingsPageScope, isValidSettingsSubpage } from '../../../shared/settings-registry'
import { SETTINGS_TAB_ID } from '../../../shared/tab-browser-types'

import {
  SettingsSection,
  SettingsCard,
  SettingsCardFooter,
  SettingsRow,
  SettingsToggle,
  SettingsInput,
} from '@/components/settings'
import { inputSettingsAtom, uiZoomLevelAtom, workspacePermissionDefaultsRefresherAtom } from '@/atoms/app-settings'
import { settingsLeaveGuardAtom, settingsTabDrilledAtom, type SettingsLeaveIntent } from '@/atoms/settings-navigation'
import { committedSpaceKindAtom } from '@/atoms/tab-browser'
import { useOptionalTabShell } from '@/context/TabShellContext'
import { useTheme } from '@/context/ThemeContext'
import { useOptionalAppShellContext } from '@/context/AppShellContext'

export const meta: DetailsPageMeta = {
  navigator: 'settings',
  slug: 'app',
}

// ============================================
// Proxy form helpers
// ============================================

interface ProxyFormState {
  enabled: boolean
  httpProxy: string
  httpsProxy: string
  noProxy: string
}

const EMPTY_PROXY_FORM: ProxyFormState = {
  enabled: false,
  httpProxy: '',
  httpsProxy: '',
  noProxy: '',
}

/**
 * 派发方裁决 6: unsaved proxy edits survive switching to another TAB — the
 * page unmounts there and the leave-guard seams never fire, so the dirty
 * form is parked here and re-applied on remount (「重置」/「保存」/「放弃修改」
 * all clear it). Module-level on purpose: it must outlive the component.
 */
let proxyFormDraft: ProxyFormState | null = null

function toProxyFormState(settings?: NetworkProxySettings): ProxyFormState {
  if (!settings) return EMPTY_PROXY_FORM
  return {
    enabled: settings.enabled,
    httpProxy: settings.httpProxy ?? '',
    httpsProxy: settings.httpsProxy ?? '',
    noProxy: settings.noProxy ?? '',
  }
}

function toNetworkProxySettings(form: ProxyFormState): NetworkProxySettings {
  return {
    enabled: form.enabled,
    httpProxy: form.httpProxy.trim() || undefined,
    httpsProxy: form.httpsProxy.trim() || undefined,
    noProxy: form.noProxy.trim() || undefined,
  }
}

function validateProxyUrl(url: string): string | undefined {
  if (!url.trim()) return undefined
  try {
    const parsed = new URL(url.trim())
    if (!['http:', 'https:', 'socks4:', 'socks5:'].includes(parsed.protocol)) {
      return 'proxyErrorProtocol'
    }
    return undefined
  } catch {
    return 'proxyErrorFormat'
  }
}

// ============================================
// Main Component
// ============================================

export default function AppSettingsPage() {
  const { t } = useTranslation()
  const store = useStore()
  const tabShell = useOptionalTabShell()
  const { setThemePreferences } = useTheme()
  const appShell = useOptionalAppShellContext()

  // Power state
  const [keepAwakeEnabled, setKeepAwakeEnabled] = useState(false)

  // Launch at login — the row stays hidden until the main process reports
  // this build/platform as supported (dev builds and linux never show it).
  const [launchSupported, setLaunchSupported] = useState(false)
  const [launchAtLogin, setLaunchAtLoginState] = useState(false)

  // Proxy state
  const [proxyForm, setProxyForm] = useState<ProxyFormState>(EMPTY_PROXY_FORM)
  const [savedProxyForm, setSavedProxyForm] = useState<ProxyFormState>(EMPTY_PROXY_FORM)
  const [proxyError, setProxyError] = useState<string | undefined>()
  const [isSavingProxy, setIsSavingProxy] = useState(false)
  // Until a SUCCESSFUL load the draft sync must not run: the initial
  // EMPTY↔EMPTY mount would wipe a draft parked by a previous mount, and a
  // FAILED load leaves form and saved values empty — clearing the draft
  // there would drop unsaved edits that are still parked (review-C).
  const [proxyHydrated, setProxyHydrated] = useState(false)

  // Restore defaults
  const [isResettingDefaults, setIsResettingDefaults] = useState(false)

  // POO-468 review m7: no notifications atom — the desktop-notifications
  // master switch lives in the shared config and is read at send time by the
  // main process; a renderer mirror would be write-only residue.
  const setInputSettingsInStore = useSetAtom(inputSettingsAtom)
  const setUiZoomLevelInStore = useSetAtom(uiZoomLevelAtom)
  const setLeaveGuard = useSetAtom(settingsLeaveGuardAtom)

  const { requestConfirm, confirmElement } = useConfirmDialog()

  // Proxy dirty tracking (JSON compare kept from the pre-POO-391 page).
  const isProxyDirty = useMemo(() => {
    return JSON.stringify(proxyForm) !== JSON.stringify(savedProxyForm)
  }, [proxyForm, savedProxyForm])

  // Latest saved form for the guard's discard path without re-registering
  // the guard on every keystroke.
  const savedProxyFormRef = useRef(savedProxyForm)
  savedProxyFormRef.current = savedProxyForm

  // Load settings on mount. Only a SUCCESSFUL read enables the draft sync
  // (review-C): with no electronAPI there is nothing to load and the empty
  // form IS the truth, but a thrown read must leave the parked draft alone.
  const loadSettings = useCallback(async () => {
    if (!window.electronAPI) {
      setProxyHydrated(true)
      return
    }
    try {
      const [keepAwakeOn, proxySettings, loginItem] = await Promise.all([
        window.electronAPI.getKeepAwakeWhileRunning(),
        window.electronAPI.getNetworkProxySettings(),
        window.electronAPI.getLaunchAtLogin(),
      ])
      setKeepAwakeEnabled(keepAwakeOn)
      setLaunchSupported(loginItem.supported)
      setLaunchAtLoginState(loginItem.enabled)
      const form = toProxyFormState(proxySettings)
      setSavedProxyForm(form)
      // 裁决 6: a draft parked by a previous mount wins over the saved form,
      // so the unsaved bar (重置/保存) reappears immediately.
      setProxyForm(proxyFormDraft ?? form)
      setProxyHydrated(true)
    } catch (error) {
      console.error('Failed to load settings:', error)
    }
  }, [])

  useEffect(() => {
    void loadSettings()
  }, [loadSettings])

  // Draft sync: dirty form → parked, clean form → cleared. Runs only after
  // hydration (see proxyHydrated above).
  useEffect(() => {
    if (!proxyHydrated) return
    proxyFormDraft = isProxyDirty ? proxyForm : null
  }, [proxyHydrated, isProxyDirty, proxyForm])

  const handleKeepAwakeEnabledChange = useCallback(async (enabled: boolean) => {
    setKeepAwakeEnabled(enabled)
    await window.electronAPI.setKeepAwakeWhileRunning(enabled)
  }, [])

  // Optimistic flip, reverted when the main process rejects the write or the
  // read-back disagrees — the switch never keeps a state that is not (or was
  // not) registered with the OS.
  const handleLaunchAtLoginChange = useCallback(async (enabled: boolean) => {
    const previous = launchAtLogin
    setLaunchAtLoginState(enabled)
    try {
      await window.electronAPI.setLaunchAtLogin(enabled)
    } catch (error) {
      console.error('Failed to change launch-at-login:', error)
      setLaunchAtLoginState(previous)
      toast.error(t('settings.general.launchAtLoginFailed'))
    }
  }, [launchAtLogin, t])

  // Proxy handlers
  const handleSaveProxy = useCallback(async () => {
    // Validate URLs
    const httpErr = validateProxyUrl(proxyForm.httpProxy)
    const httpsErr = validateProxyUrl(proxyForm.httpsProxy)
    if (httpErr || httpsErr) {
      setProxyError(httpErr || httpsErr)
      return
    }
    setProxyError(undefined)
    setIsSavingProxy(true)
    try {
      const settings = toNetworkProxySettings(proxyForm)
      await window.electronAPI.setNetworkProxySettings(settings)
      // Re-read persisted state to confirm
      const persisted = await window.electronAPI.getNetworkProxySettings()
      const form = toProxyFormState(persisted)
      setProxyForm(form)
      setSavedProxyForm(form)
      proxyFormDraft = null
    } catch (error) {
      // Error-feedback friendliness: the visible copy is always a stable,
      // pre-localized kind (never a raw error.message). The raw diagnostic
      // stays in the console for support.
      console.error('Failed to save proxy settings:', error)
      setProxyError('proxyErrorSaveFailed')
    } finally {
      setIsSavingProxy(false)
    }
  }, [proxyForm])

  const handleResetProxy = useCallback(() => {
    proxyFormDraft = null
    setProxyForm(savedProxyForm)
    setProxyError(undefined)
  }, [savedProxyForm])

  // POO-391 U5 seam: while the proxy form is dirty the guard holds the three
  // leave paths of the settings TAB (category switch / 返回 / tab close),
  // asks, and — on「放弃修改」— drops the draft, clears itself and replays
  // the held leave. 「继续编辑」(or dismissing the dialog) does nothing.
  const proxyLeaveGuard = useCallback((leave: SettingsLeaveIntent) => {
    void requestConfirm({
      testId: 'general-proxy-dirty-confirm',
      title: t('settings.general.proxyDirtyTitle'),
      description: t('settings.general.proxyDirtyBody'),
      confirmLabel: t('settings.general.proxyDirtyDiscard'),
      cancelLabel: t('settings.general.proxyDirtyContinue'),
      destructive: true,
    }).then((discard) => {
      if (!discard) return
      proxyFormDraft = null
      setProxyForm(savedProxyFormRef.current)
      setProxyError(undefined)
      // Clear self FIRST so the replay cannot re-enter the guard.
      setLeaveGuard(null)
      const targetSubpage = leave.subpage ?? ''
      if (leave.kind === 'subpage' && isValidSettingsSubpage(targetSubpage)) {
        // review-C: replay through the page's public navigation instead of a
        // bare subpage-atom write — the host's own handleSelect classifies
        // assistant-scope categories (「打开助手面并导航」) and IGNORES them
        // once inside a committed space; the navigate handler in TabShell
        // opens/focuses the settings tab with the requested category.
        const inCommittedSpace = store.get(committedSpaceKindAtom) !== null
        const assistantScoped = getSettingsPageScope(targetSubpage) === 'assistant'
        if (!(inCommittedSpace && assistantScoped)) {
          navigate(routes.view.settings(targetSubpage))
        }
      } else if (leave.kind === 'back') {
        store.set(settingsTabDrilledAtom, false)
      } else if (leave.kind === 'close') {
        // The only close seam lives in the settings tab host; outside it
        // (legacy navigator surface) there is nothing to replay.
        tabShell?.closeTab(SETTINGS_TAB_ID)
      }
    })
  }, [requestConfirm, setLeaveGuard, store, tabShell, t])

  // Register while dirty, clear when clean — the cleanup ALSO fires on
  // unmount, so an unmount can never leave the settings tab deadlocked.
  useEffect(() => {
    if (!isProxyDirty) {
      setLeaveGuard(null)
      return undefined
    }
    setLeaveGuard(proxyLeaveGuard)
    return () => {
      setLeaveGuard(null)
    }
  }, [isProxyDirty, proxyLeaveGuard, setLeaveGuard])

  // 恢复默认设置: confirm → main process deletes the reset key set and runs
  // its side effects (hard failures reject → resetFailed; the login-item
  // step is best-effort and comes back as warnings) → the renderer resets
  // its own layers (theme mode/font/color theme, the active workspace's
  // permission defaults) → resetDone. The `finally` re-reads this page's
  // rows and forces the three shared atoms to the shipped defaults NO MATTER
  // how the middle steps went: the config side of the reset already happened
  // in the main process, so the UI must never keep claiming the old state
  // (review-C M3).
  // Never touched: language, preferences.json, error reporting, remembered
  // grants, dismissed updates, auto-update, tab list.
  const handleResetDefaults = useCallback(async () => {
    const confirmed = await requestConfirm({
      testId: 'general-reset-confirm',
      title: t('settings.general.resetConfirmTitle'),
      description: t('settings.general.resetConfirmBody'),
      confirmLabel: t('settings.general.resetConfirmAction'),
      destructive: true,
    })
    if (!confirmed) return
    setIsResettingDefaults(true)
    try {
      // Typed as void in the protocol (shared/types.ts); the main process
      // actually answers { ok: true, warnings } — read the warnings off the
      // runtime value without widening the shared type.
      const result = await window.electronAPI.resetSettingsDefaults() as unknown as { warnings?: string[] } | undefined

      // Theme layer: mode back to 跟随系统, font back to 系统, color theme
      // back to the default preset — ONE merged write so the single save +
      // broadcast carries all three NEW values (review-C H1: three single
      // setters in the same tick each broadcast a half-old snapshot and the
      // last one won, leaving mode/font at their old values).
      setThemePreferences({ mode: 'system', colorTheme: 'default', font: 'system' })

      // Active workspace's permission defaults back to the shared constants
      // (same write path PermissionModeDefaultsSection uses), then let
      // AppShell reload them so new conversations pick the defaults up.
      const workspaceId = appShell?.activeWorkspaceId ?? null
      if (workspaceId) {
        await window.electronAPI.updateWorkspaceSetting(workspaceId, 'permissionMode', DEFAULT_PERMISSION_MODE)
        await window.electronAPI.updateWorkspaceSetting(workspaceId, 'cyclablePermissionModes', [...DEFAULT_CYCLABLE_PERMISSION_MODES])
        // POO-391 review-B (H1): AppShell publishes the reload into the
        // app-level atom — the settings tab sits outside its provider subtree.
        store.get(workspacePermissionDefaultsRefresherAtom)?.run()
      }

      // This page's own rows land on their defaults too.
      // POO-469: keep-awake default is ON — the toggle reflects that.
      setKeepAwakeEnabled(true)
      setLaunchAtLoginState(false)
      proxyFormDraft = null
      setProxyForm(EMPTY_PROXY_FORM)
      setSavedProxyForm(EMPTY_PROXY_FORM)
      setProxyError(undefined)

      toast.success(t('settings.general.resetDone'))
      // Partial failure (review-C M3): the reset came back with warnings —
      // say so next to the success toast (only source today: the OS login
      // item could not be unregistered).
      if (result?.warnings?.length) {
        toast.warning(t('settings.general.launchAtLoginFailed'))
      }
    } catch (error) {
      console.error('Failed to reset settings:', error)
      toast.error(t('settings.general.resetFailed'))
    } finally {
      // The rows follow the ACTUAL config (a late renderer step can fail
      // while the config side already reset), and the shared atoms always
      // land on the shipped defaults (review-C M3).
      proxyFormDraft = null
      await loadSettings()
      setInputSettingsInStore({ autoCapitalisation: false, sendMessageKey: 'enter', spellCheck: false })
      setUiZoomLevelInStore(null)
      setIsResettingDefaults(false)
    }
  }, [appShell, loadSettings, requestConfirm, setThemePreferences, setInputSettingsInStore, setUiZoomLevelInStore, store, t])

  return (
    <div className="h-full flex flex-col">
      <PanelHeader title={t("settings.app.title")} actions={<HeaderMenu route={routes.view.settings('app')} helpFeature="app-settings" />} />
      <div className="flex-1 min-h-0 mask-fade-y">
        <ScrollArea className="h-full">
          <div className="px-5 py-7 max-w-3xl mx-auto">
            <div className="space-y-8">
              {/* Startup — packaged darwin/win32 builds only */}
              {launchSupported && (
                <SettingsSection title={t("settings.general.groupStartup")}>
                  <SettingsCard>
                    <div data-testid="general-launch-at-login">
                      <SettingsToggle
                        label={t("settings.general.launchAtLogin")}
                        description={t("settings.general.launchAtLoginDesc")}
                        checked={launchAtLogin}
                        onCheckedChange={(enabled) => { void handleLaunchAtLoginChange(enabled) }}
                      />
                    </div>
                  </SettingsCard>
                </SettingsSection>
              )}

              {/* Screen */}
              <SettingsSection title={t("settings.general.groupScreen")}>
                <SettingsCard>
                  <SettingsToggle
                    label={t("settings.power.keepScreenAwake")}
                    description={t("settings.general.keepScreenAwakeDesc")}
                    checked={keepAwakeEnabled}
                    onCheckedChange={handleKeepAwakeEnabledChange}
                  />
                </SettingsCard>
              </SettingsSection>

              {/* Network */}
              <SettingsSection title={t("settings.network.title")}>
                <SettingsCard>
                  <SettingsToggle
                    label={t("settings.network.httpProxy")}
                    description={t("settings.network.httpProxyDesc")}
                    checked={proxyForm.enabled}
                    onCheckedChange={(enabled) => setProxyForm(prev => ({ ...prev, enabled }))}
                  />
                  {proxyForm.enabled && (
                    <>
                      <SettingsInput
                        label={t("settings.network.httpProxyLabel")}
                        description={t("settings.network.httpProxyInputDesc")}
                        value={proxyForm.httpProxy}
                        onChange={(value) => setProxyForm(prev => ({ ...prev, httpProxy: value }))}
                        placeholder={t("settings.network.proxyPlaceholder")}
                        inCard
                      />
                      <SettingsInput
                        label={t("settings.network.httpsProxyLabel")}
                        description={t("settings.network.httpsProxyInputDesc")}
                        value={proxyForm.httpsProxy}
                        onChange={(value) => setProxyForm(prev => ({ ...prev, httpsProxy: value }))}
                        placeholder={t("settings.network.proxyPlaceholder")}
                        inCard
                      />
                      <SettingsInput
                        label={t("settings.network.bypassRules")}
                        description={t("settings.network.bypassRulesDesc")}
                        value={proxyForm.noProxy}
                        onChange={(value) => setProxyForm(prev => ({ ...prev, noProxy: value }))}
                        placeholder={t("settings.network.bypassPlaceholder")}
                        inCard
                      />
                    </>
                  )}
                  {(isProxyDirty || proxyError) && (
                    <SettingsCardFooter>
                      {proxyError && (
                        <span className="text-destructive text-sm mr-auto">{proxyError === 'proxyErrorProtocol' ? t("settings.network.proxyErrorProtocol") : proxyError === 'proxyErrorFormat' ? t("settings.network.proxyErrorFormat") : t("settings.network.proxySaveFailed")}</span>
                      )}
                      <Button
                        variant="ghost"
                        size="sm"
                        onClick={handleResetProxy}
                        disabled={!isProxyDirty || isSavingProxy}
                      >
                        {t("common.reset")}
                      </Button>
                      <Button
                        size="sm"
                        onClick={handleSaveProxy}
                        disabled={!isProxyDirty || isSavingProxy}
                      >
                        {isSavingProxy ? (
                          <>
                            <Spinner className="mr-1.5" />
                            {t("common.saving")}
                          </>
                        ) : (
                          t("common.save")
                        )}
                      </Button>
                    </SettingsCardFooter>
                  )}
                </SettingsCard>
              </SettingsSection>

              {/* Restore */}
              <SettingsSection title={t("settings.general.groupRestore")}>
                <SettingsCard>
                  <SettingsRow
                    label={t("settings.general.resetDefaults")}
                    description={t("settings.general.resetDefaultsDesc")}
                  >
                    <Button
                      variant="outline"
                      size="sm"
                      data-testid="general-reset-defaults"
                      disabled={isResettingDefaults}
                      onClick={() => { void handleResetDefaults() }}
                    >
                      {t("settings.general.resetDefaults")}
                    </Button>
                  </SettingsRow>
                </SettingsCard>
              </SettingsSection>
              {confirmElement}
            </div>
          </div>
        </ScrollArea>
      </div>
    </div>
  )
}
