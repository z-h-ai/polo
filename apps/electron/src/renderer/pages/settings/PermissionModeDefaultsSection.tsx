/**
 * PermissionModeDefaultsSection (POO-391 U7, spec §3.6; POO-567 裁决 B)
 *
 * Settings → Permissions →「AI 能自己做什么」: the workspace-level permission
 * defaults applied to NEW conversations — which of the two base modes they
 * start in (radio cards). POO-567 (裁决 B): the「可轮换档位」checkbox block is
 * REPLACED by the static plan-switch explanation — Shift+Tab no longer
 * cycles base modes, it toggles the session plan overlay (POO-565 U3), so a
 * base-mode rotation selector has nothing left to configure. Reads and
 * writes the ACTIVE workspace's `defaults.permissionMode` through the
 * existing workspace-settings RPC (no new channel); after a successful save
 * it asks AppShell to reload the same values so the next conversation
 * immediately uses them. Optimistic: the UI flips first, a failed save
 * reverts and says so. Hidden entirely when there is no active workspace.
 */

import { useCallback, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useAtomValue } from 'jotai'
import { ListTodo } from 'lucide-react'
import {
  DEFAULT_PERMISSION_MODE,
  type PermissionMode,
} from '@polo-ai/shared/agent/modes'
import { SettingsCard, SettingsRadioCard, SettingsRadioGroup, SettingsSection } from '@/components/settings'
import { settingsUI } from '@/components/settings/SettingsUIConstants'
import { workspacePermissionDefaultsRefresherAtom } from '@/atoms/app-settings'
import { useOptionalAppShellContext } from '@/context/AppShellContext'

/** Display order + per-mode copy keys (internal identifiers, lowercase). */
// POO-565: two base modes; the plan overlay is not a selector entry (裁决 B: the selector itself is retired by the UI card).
const MODE_ORDER: PermissionMode[] = ['ask', 'allow-all']

const MODE_LABEL_KEYS: Record<PermissionMode, string> = {
  ask: 'mode.ask',
  'allow-all': 'mode.allow-all',
}

const MODE_DESCRIPTION_KEYS: Record<PermissionMode, string> = {
  ask: 'settings.permissions.mode.askDesc',
  'allow-all': 'settings.permissions.mode.executeDesc',
}

export default function PermissionModeDefaultsSection() {
  const { t } = useTranslation()
  const appShell = useOptionalAppShellContext()
  const workspaceId = appShell?.activeWorkspaceId ?? null
  // POO-391 review-B (H1): the settings tab renders outside AppShell's provider
  // subtree — the refresh channel rides the app-level atom, not the context.
  const permissionDefaultsRefresher = useAtomValue(workspacePermissionDefaultsRefresherAtom)

  // null = still loading the saved defaults (render nothing until resolved).
  const [defaultMode, setDefaultMode] = useState<PermissionMode | null>(null)
  const [saveError, setSaveError] = useState(false)
  // Separate loaded flag (not folded into the values above) so a saved
  // default can legitimately equal the constant without hiding the section.
  const [loaded, setLoaded] = useState(false)
  // Review-B: the LAST PERSISTED value. A failed save reverts to this (not
  // to a value captured when the save started), so an earlier failure can
  // never roll back a later save that already succeeded.
  const lastPersistedRef = useRef<{ mode: PermissionMode } | null>(null)

  useEffect(() => {
    if (!workspaceId) return
    let cancelled = false
    setDefaultMode(null)
    setSaveError(false)
    void (async () => {
      try {
        const settings = await window.electronAPI?.getWorkspaceSettings(workspaceId)
        if (cancelled) return
        const mode = settings?.permissionMode ?? DEFAULT_PERMISSION_MODE
        setDefaultMode(mode)
        lastPersistedRef.current = { mode }
      } catch (error) {
        if (cancelled) return
        console.error('[PermissionModeDefaultsSection] load failed:', error)
        // A failed read still shows the constants — same fallback as the server.
        setDefaultMode(DEFAULT_PERMISSION_MODE)
        lastPersistedRef.current = { mode: DEFAULT_PERMISSION_MODE }
      } finally {
        if (!cancelled) setLoaded(true)
      }
    })()
    return () => { cancelled = true }
  }, [workspaceId])

  const handleDefaultModeChange = useCallback(
    (next: PermissionMode) => {
      if (!workspaceId || defaultMode === null) return
      if (next === defaultMode) return
      setSaveError(false)
      const previous = defaultMode
      setDefaultMode(next)
      void (async () => {
        try {
          await window.electronAPI?.updateWorkspaceSetting(workspaceId, 'permissionMode', next)
          lastPersistedRef.current = { mode: next }
          void permissionDefaultsRefresher?.run()
        } catch (error) {
          console.error('[PermissionModeDefaultsSection] save permissionMode failed:', error)
          // Roll this field back to its last persisted value — never to a
          // snapshot captured before a later save may have succeeded.
          setDefaultMode(lastPersistedRef.current?.mode ?? previous)
          setSaveError(true)
        }
      })()
    },
    [workspaceId, defaultMode, permissionDefaultsRefresher],
  )

  // No active workspace (or still loading it) → the whole section stays hidden.
  if (!workspaceId || !loaded || defaultMode === null) return null

  return (
    <div data-testid="permission-mode-default">
      <SettingsSection
        title={t('settings.permissions.mode.section')}
        description={t('settings.permissions.mode.scopeNote')}
      >
        {/* Default mode for new conversations — card-style radio, one note per option */}
        <div className="space-y-2 pl-1">
          <div className={settingsUI.label}>{t('settings.permissions.mode.defaultMode')}</div>
          <SettingsRadioGroup
            value={defaultMode}
            onValueChange={(value) => handleDefaultModeChange(value as PermissionMode)}
          >
            {MODE_ORDER.map((mode) => (
              <SettingsRadioCard
                key={mode}
                value={mode}
                label={t(MODE_LABEL_KEYS[mode])}
                description={t(MODE_DESCRIPTION_KEYS[mode])}
              />
            ))}
          </SettingsRadioGroup>
        </div>

        {/* POO-567 (裁决 B / PUI-04): the「可轮换档位」checkboxes are GONE —
            Shift+Tab toggles the session plan overlay now (nothing left to
            configure per base mode). The static explanation row takes the
            slot: the plan switch, what it does, and the shortcut. */}
        <div className="space-y-2 pl-1">
          <div className={settingsUI.label}>{t('mode.planDisplayName')}</div>
          <SettingsCard className="p-0">
            <div
              data-testid="permission-plan-mode-note"
              className="flex items-start gap-3 px-4 py-3"
            >
              <ListTodo className="mt-0.5 size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
              <div className="min-w-0">
                <div className="text-sm">{t('settings.workspace.planModeRow')}</div>
                <div className="mt-0.5 text-xs text-muted-foreground">
                  {t('settings.workspace.planModeRowDesc')}
                </div>
              </div>
            </div>
          </SettingsCard>
        </div>

        {saveError && (
          <p data-testid="permission-mode-save-error" className="pl-1 text-sm text-destructive">
            {t('settings.permissions.mode.saveFailed')}
          </p>
        )}
      </SettingsSection>
    </div>
  )
}
