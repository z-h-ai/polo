/**
 * PermissionModeDefaultsSection (POO-391 U7, spec §3.6)
 *
 * Settings → Permissions →「AI 能自己做什么」: the workspace-level permission
 * defaults applied to NEW conversations — which mode they start in (radio
 * cards) and which modes Shift+Tab cycles through (checkboxes, min 2). Reads
 * and writes the ACTIVE workspace's `defaults.permissionMode` /
 * `defaults.cyclablePermissionModes` through the existing workspace-settings
 * RPC (no new channel); after a successful save it asks AppShell to reload
 * the same values so the next conversation immediately uses them. Optimistic:
 * the UI flips first, a failed save reverts and says so. Hidden entirely
 * when there is no active workspace.
 */

import { useCallback, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useAtomValue } from 'jotai'
import { Check } from 'lucide-react'
import {
  DEFAULT_CYCLABLE_PERMISSION_MODES,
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

/** Read fallback mirrors AppShell: only trust a loaded list of at least 2. */
function normalizeCyclable(modes: PermissionMode[] | undefined | null): PermissionMode[] {
  if (Array.isArray(modes) && modes.length >= 2) return [...modes]
  return [...DEFAULT_CYCLABLE_PERMISSION_MODES]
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
  const [cycles, setCycles] = useState<PermissionMode[] | null>(null)
  const [minError, setMinError] = useState(false)
  const [saveError, setSaveError] = useState(false)
  // Separate loaded flag (not folded into the values above) so a saved
  // default can legitimately equal the constant without hiding the section.
  const [loaded, setLoaded] = useState(false)
  // Review-B: the LAST PERSISTED value of each field. A failed save reverts
  // its own field to this (not to a value captured when the save started), so
  // an earlier failure can never roll back a later save that already
  // succeeded.
  const lastPersistedRef = useRef<{ mode: PermissionMode; cycles: PermissionMode[] } | null>(null)

  useEffect(() => {
    if (!workspaceId) return
    let cancelled = false
    setDefaultMode(null)
    setCycles(null)
    setMinError(false)
    setSaveError(false)
    void (async () => {
      try {
        const settings = await window.electronAPI?.getWorkspaceSettings(workspaceId)
        if (cancelled) return
        const mode = settings?.permissionMode ?? DEFAULT_PERMISSION_MODE
        const nextCycles = normalizeCyclable(settings?.cyclablePermissionModes)
        setDefaultMode(mode)
        setCycles(nextCycles)
        lastPersistedRef.current = { mode, cycles: nextCycles }
      } catch (error) {
        if (cancelled) return
        console.error('[PermissionModeDefaultsSection] load failed:', error)
        // A failed read still shows the constants — same fallback as the server.
        setDefaultMode(DEFAULT_PERMISSION_MODE)
        setCycles(normalizeCyclable(null))
        lastPersistedRef.current = { mode: DEFAULT_PERMISSION_MODE, cycles: normalizeCyclable(null) }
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
      setMinError(false)
      setSaveError(false)
      const previous = defaultMode
      setDefaultMode(next)
      void (async () => {
        try {
          await window.electronAPI?.updateWorkspaceSetting(workspaceId, 'permissionMode', next)
          lastPersistedRef.current = { mode: next, cycles: cycles ?? [] }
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
    [workspaceId, defaultMode, cycles, permissionDefaultsRefresher],
  )

  const handleToggleCycle = useCallback(
    (mode: PermissionMode) => {
      if (!workspaceId || cycles === null) return
      const checked = cycles.includes(mode)
      // Spec: at least 2 cyclable modes — block the uncheck, no write.
      if (checked && cycles.length <= 2) {
        setMinError(true)
        return
      }
      const next = checked
        ? cycles.filter((m) => m !== mode)
        : MODE_ORDER.filter((m) => m === mode || cycles.includes(m))
      setMinError(false)
      setSaveError(false)
      const previous = cycles
      setCycles(next)
      void (async () => {
        try {
          await window.electronAPI?.updateWorkspaceSetting(workspaceId, 'cyclablePermissionModes', next)
          lastPersistedRef.current = { mode: defaultMode ?? lastPersistedRef.current?.mode ?? DEFAULT_PERMISSION_MODE, cycles: next }
          void permissionDefaultsRefresher?.run()
        } catch (error) {
          console.error('[PermissionModeDefaultsSection] save cyclablePermissionModes failed:', error)
          // Roll this field back to its last persisted value — never to a
          // snapshot captured before a later save may have succeeded.
          setCycles(lastPersistedRef.current?.cycles ?? previous)
          setSaveError(true)
        }
      })()
    },
    [workspaceId, cycles, defaultMode, permissionDefaultsRefresher],
  )

  // No active workspace (or still loading it) → the whole section stays hidden.
  if (!workspaceId || !loaded || defaultMode === null || cycles === null) return null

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

        {/* Modes Shift+Tab cycles through — three checkboxes, min 2 */}
        <div className="space-y-2 pl-1">
          <div className={settingsUI.label}>{t('settings.permissions.mode.cycleModes')}</div>
          <SettingsCard className="p-0">
            {MODE_ORDER.map((mode) => {
              const checked = cycles.includes(mode)
              return (
                <div key={mode} data-testid={`permission-cycle-${mode}`}>
                  <button
                    type="button"
                    role="checkbox"
                    aria-checked={checked}
                    onClick={() => handleToggleCycle(mode)}
                    className="flex w-full cursor-pointer items-center gap-3 px-4 py-3 text-left transition-colors hover:bg-muted/50"
                  >
                    <span
                      className={
                        checked
                          ? 'grid size-4 shrink-0 place-items-center rounded border border-foreground bg-foreground text-background'
                          : 'grid size-4 shrink-0 place-items-center rounded border border-muted-foreground/40'
                      }
                    >
                      {checked && <Check className="size-3" strokeWidth={2.5} />}
                    </span>
                    <span className="text-sm">{t(MODE_LABEL_KEYS[mode])}</span>
                  </button>
                </div>
              )
            })}
          </SettingsCard>
          {minError && (
            <p data-testid="permission-mode-min-error" className="text-sm text-destructive">
              {t('settings.permissions.mode.atLeast2')}
            </p>
          )}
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
