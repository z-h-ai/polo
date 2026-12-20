/**
 * ProfileSettingsPage (POO-391) — 「个人信息」.
 *
 * Read-only account card (signed-in only) above the "help AI know you"
 * preference form. Preferences auto-save with a 500ms debounce and pending
 * changes are flushed on unmount — same contract as the legacy
 * PreferencesPage. The timezone control follows the system timezone when
 * nothing is chosen: saving "follow system" writes no timezone field, and
 * formatPreferencesForPrompt substitutes the computer's current system
 * timezone.
 *
 * Loaded lazily via React.lazy from settings-pages.ts (never through the
 * settings index barrel) so the code stays out of the renderer's
 * first-screen closure.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'
import { UserRound } from 'lucide-react'
import { PanelHeader } from '@/components/app-shell/PanelHeader'
import { ScrollArea } from '@/components/ui/scroll-area'
import { Spinner } from '@polo-ai/ui'
import {
  SettingsCard,
  SettingsInput,
  SettingsMenuSelect,
  SettingsSection,
  SettingsTextarea,
} from '@/components/settings'
import { settingsUI } from '@/components/settings/SettingsUIConstants'
import { useOptionalAppShellContext } from '@/context/AppShellContext'
import { useOptionalProductSpaceContext } from '@/context/ProductSpaceContext'
import { cn } from '@/lib/utils'
import { getSystemTimezone, getTimezoneOptions, isValidTimezoneInput } from '@/lib/timezone'
import type { DetailsPageMeta } from '@/lib/navigation-registry'

export const meta: DetailsPageMeta = {
  navigator: 'settings',
  slug: 'profile',
}

interface ProfileFormState {
  name: string
  timezone: string
  city: string
  country: string
  notes: string
}

const emptyFormState: ProfileFormState = {
  name: '',
  timezone: '',
  city: '',
  country: '',
  notes: '',
}

// Parse JSON to form state. Stored values are read as-is — including a
// legacy timezone the current platform may no longer recognize (it is
// displayed as "follow system" and dropped on the next save, see
// serializePreferences).
function parsePreferences(json: string): ProfileFormState {
  try {
    const prefs = JSON.parse(json)
    return {
      name: prefs.name || '',
      timezone: prefs.timezone || '',
      city: prefs.location?.city || '',
      country: prefs.location?.country || '',
      notes: prefs.notes || '',
    }
  } catch {
    return emptyFormState
  }
}

// Serialize form state to JSON. All five user-editable fields are ALWAYS
// present (POO-391 review-A H2): the write handler merges payloads, so an
// omitted key would keep its stored value — a wiped field is therefore
// expressed as an empty string (or an all-empty location) and the handler
// deletes the stored key. `timezone` serializes as '' when the platform no
// longer resolves it: an unrecognized legacy value (or an explicit "follow
// system" choice) is dropped on the next save.
function serializePreferences(state: ProfileFormState): string {
  const timezone = state.timezone.trim()
  const prefs: Record<string, unknown> = {
    name: state.name,
    timezone: timezone && isValidTimezoneInput(timezone) ? timezone : '',
    location: { city: state.city, country: state.country },
    notes: state.notes,
    updatedAt: Date.now(),
  }

  return JSON.stringify(prefs, null, 2)
}

// Dirty-check identity of the form: the five field VALUES only. `updatedAt`
// changes on every serialize, so comparing whole payloads made the unmount
// flush rewrite the file even with no edits — erasing device-local state the
// old whole-file write dropped (POO-391 review-A H2).
function formValuesKey(state: ProfileFormState): string {
  return JSON.stringify([state.name, state.timezone, state.city, state.country, state.notes])
}

export default function ProfileSettingsPage() {
  const { t } = useTranslation()
  const [formState, setFormState] = useState<ProfileFormState>(emptyFormState)
  const [isLoading, setIsLoading] = useState(true)
  // Inline banner + toast when auto-save fails, so users don't assume it saved
  const [saveError, setSaveError] = useState(false)
  const saveTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const isInitialLoadRef = useRef(true)
  const formStateRef = useRef(formState)
  const lastSavedRef = useRef<string | null>(null)
  // Latest translator for the one-time unmount save handler
  const tRef = useRef(t)
  useEffect(() => {
    tRef.current = t
  }, [t])

  // Keep formStateRef in sync for use in cleanup
  useEffect(() => {
    formStateRef.current = formState
  }, [formState])

  // Load stored user preferences on mount
  useEffect(() => {
    const load = async () => {
      try {
        const result = await window.electronAPI.readPreferences()
        const parsed = parsePreferences(result.content)
        setFormState(parsed)
        lastSavedRef.current = formValuesKey(parsed)
      } catch (err) {
        console.error('Failed to load stored user preferences:', err)
        setFormState(emptyFormState)
        // A failed read must never turn the unmount flush into a wipe: treat
        // the empty form as "already saved" so no write happens.
        lastSavedRef.current = formValuesKey(emptyFormState)
      } finally {
        setIsLoading(false)
        // Mark initial load as complete after a short delay
        setTimeout(() => {
          isInitialLoadRef.current = false
        }, 100)
      }
    }
    load()
  }, [])

  // Auto-save with debouncing
  useEffect(() => {
    // Skip auto-save during initial load
    if (isInitialLoadRef.current || isLoading) return

    // Clear any pending save
    if (saveTimeoutRef.current) {
      clearTimeout(saveTimeoutRef.current)
    }

    // Debounce save by 500ms
    saveTimeoutRef.current = setTimeout(async () => {
      try {
        const json = serializePreferences(formState)
        const result = await window.electronAPI.writePreferences(json)
        if (result.success) {
          lastSavedRef.current = formValuesKey(formState)
          // Recovered from an earlier failure — clear the error quietly
          setSaveError(false)
        } else {
          console.error('Failed to save preferences:', result.error)
          setSaveError(true)
          toast.error(t('settings.preferences.saveFailed'))
        }
      } catch (err) {
        console.error('Failed to save preferences:', err)
        setSaveError(true)
        toast.error(t('settings.preferences.saveFailed'))
      }
    }, 500)

    return () => {
      if (saveTimeoutRef.current) {
        clearTimeout(saveTimeoutRef.current)
      }
    }
  }, [formState, isLoading, t])

  // Force save on unmount if there are unsaved changes
  useEffect(() => {
    return () => {
      // Clear any pending debounced save
      if (saveTimeoutRef.current) {
        clearTimeout(saveTimeoutRef.current)
      }

      // Check if there are unsaved changes and save immediately. The
      // comparison is the five field values only — never the timestamp, so a
      // no-edit visit does not rewrite the file.
      if (formValuesKey(formStateRef.current) !== lastSavedRef.current && !isInitialLoadRef.current) {
        const currentJson = serializePreferences(formStateRef.current)
        // Fire and forget - we can't await in cleanup
        window.electronAPI.writePreferences(currentJson).catch((err) => {
          console.error('Failed to save preferences on unmount:', err)
          // The page is gone, but a toast still tells the user the edit was lost
          toast.error(tRef.current('settings.preferences.saveFailed'))
        })
      }
    }
  }, [])

  const updateField = useCallback(<K extends keyof ProfileFormState>(
    field: K,
    value: ProfileFormState[K]
  ) => {
    setFormState(prev => ({ ...prev, [field]: value }))
  }, [])

  // Signed-in account info — same sources as the top-right account button
  const appShell = useOptionalAppShellContext()
  const user = appShell?.currentAdminUser ?? null
  const userLabel = user?.displayName || user?.username || ''
  const userInitial = userLabel.trim().charAt(0)
  const activeSpace = useOptionalProductSpaceContext()?.activeProductSpace ?? null
  const spaceLabel = activeSpace
    ? `${activeSpace.name}（${activeSpace.kind === 'enterprise' ? t('settings.profile.spaceKindEnterprise') : t('settings.profile.spaceKindPersonal')}）`
    : ''
  // No active space → show only「账号：<账号名>」: the accountLine template in
  // every locale is "… {{account}} · {{space}}", so an empty space would leave
  // a dangling「·」— drop it instead of rendering one (POO-391 review-A H2).
  const accountMeta = user
    ? (spaceLabel
        ? t('settings.profile.accountLine', { account: user.username, space: spaceLabel })
        : t('settings.profile.accountLine', { account: user.username, space: '' })
            .replace(/\s*·\s*$/, '')
            .trimEnd())
    : ''

  // "Follow system" display: a stored timezone the platform no longer
  // resolves shows as the follow-system option; saving then drops it.
  const displayTimezone = isValidTimezoneInput(formState.timezone) ? formState.timezone.trim() : ''

  const timezoneOptions = useMemo(() => {
    const systemTimezone = getSystemTimezone()
    return [
      {
        value: '',
        label: t('settings.profile.timezoneFollowSystem', { timezone: systemTimezone ?? '' }),
      },
      ...getTimezoneOptions(displayTimezone).map((tz) => ({ value: tz, label: tz })),
    ]
  }, [t, displayTimezone])

  if (isLoading) {
    return (
      <div className="h-full flex items-center justify-center">
        <Spinner className="text-lg text-muted-foreground" />
      </div>
    )
  }

  return (
    <div className="h-full flex flex-col">
      <PanelHeader title={t('settings.profile.title')} />
      {saveError && (
        <div className="px-5 pt-3 max-w-3xl mx-auto w-full">
          <p data-testid="profile-save-error" className="text-sm text-destructive">
            {t('settings.preferences.saveFailed')}
          </p>
        </div>
      )}
      <div className="flex-1 min-h-0 mask-fade-y">
        <ScrollArea className="h-full">
          <div className="px-5 py-7 max-w-3xl mx-auto space-y-8">
            {/* Read-only account card, signed-in only */}
            {user && (
              <div data-testid="profile-account-card">
                <SettingsCard>
                  <div className="flex items-center gap-3 px-4 py-3.5">
                    {/* Same avatar styling as the top-right account button (TopBar) */}
                    <div
                      aria-hidden="true"
                      className="grid size-[28px] shrink-0 place-items-center rounded-full bg-foreground text-[14px] font-semibold text-background"
                    >
                      {userInitial || <UserRound className="size-3.5" strokeWidth={1.7} />}
                    </div>
                    <div className="min-w-0">
                      <div data-testid="profile-account-name" className="text-sm font-medium truncate">
                        {userLabel}
                      </div>
                      <div data-testid="profile-account-meta" className={cn(settingsUI.description, 'truncate')}>
                        {accountMeta}
                      </div>
                    </div>
                  </div>
                </SettingsCard>
              </div>
            )}

            <SettingsSection
              title={t('settings.profile.aiSection')}
              description={t('settings.profile.aiSectionDesc')}
            >
              <SettingsCard divided>
                <div data-testid="profile-field-name">
                  <SettingsInput
                    label={t('settings.profile.name')}
                    description={t('settings.profile.nameDesc')}
                    value={formState.name}
                    onChange={(v) => updateField('name', v)}
                    placeholder={t('settings.profile.namePlaceholder')}
                    inCard
                  />
                </div>
                {/* Labeled row composed inline so the testid wrapper stays
                    tight around the trigger (SettingsMenuSelectRow offers no
                    control slot to inject one). Same layout as the Row. */}
                <div data-layout="settings-row" className="flex items-center justify-between px-4 py-3.5">
                  <div className="flex-1 min-w-0">
                    <div className={settingsUI.label}>{t('settings.profile.timezone')}</div>
                    <p className={cn(settingsUI.description, settingsUI.labelDescriptionGap)}>
                      {t('settings.profile.timezoneDesc')}
                    </p>
                  </div>
                  <div data-layout="settings-control" className="ml-4 shrink-0">
                    <div data-testid="profile-timezone-trigger">
                      <SettingsMenuSelect
                        value={displayTimezone}
                        onValueChange={(v) => updateField('timezone', v)}
                        options={timezoneOptions}
                        className="w-56"
                      />
                    </div>
                  </div>
                </div>
                <div data-testid="profile-field-city">
                  <SettingsInput
                    label={t('settings.profile.city')}
                    description={t('settings.profile.cityDesc')}
                    value={formState.city}
                    onChange={(v) => updateField('city', v)}
                    inCard
                  />
                </div>
                <div data-testid="profile-field-country">
                  <SettingsInput
                    label={t('settings.profile.country')}
                    description={t('settings.profile.countryDesc')}
                    value={formState.country}
                    onChange={(v) => updateField('country', v)}
                    inCard
                  />
                </div>
              </SettingsCard>
              <SettingsCard divided={false}>
                <div data-testid="profile-field-notes">
                  <SettingsTextarea
                    label={t('settings.profile.notes')}
                    description={t('settings.profile.notesDesc')}
                    value={formState.notes}
                    onChange={(v) => updateField('notes', v)}
                    rows={5}
                    inCard
                  />
                </div>
              </SettingsCard>
            </SettingsSection>

            <p className={settingsUI.description}>{t('settings.profile.localOnlyNote')}</p>
          </div>
        </ScrollArea>
      </div>
    </div>
  )
}
