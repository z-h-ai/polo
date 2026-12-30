/**
 * ProfileSettingsPage (POO-391; POO-487 redesign; POO-625 name follows the
 * active space) — 「个人信息」.
 *
 * Structure:
 * 1. Account card — 56px round avatar (click to replace via the system file
 *    dialog / 恢复默认; one avatar across all spaces), masked phone meta and
 *    the 「账号编号」 small line (the ONLY surface still allowed to show the
 *    account number — 乱码退场). No name input here anymore: POO-625 retired
 *    the always-personal card editor because the name is per-space data.
 * 2. ONE name field (POO-625) — it edits the name of the CURRENT product
 *    space: personal context → the personal-space name (adminUpdateMyProfile),
 *    enterprise context → that space's membership name
 *    (adminUpdateMyEnterpriseMembershipName). The POO-487 per-space row list
 *    and its empty card are retired. Both forms share one set of testids and
 *    the same explicit save interaction (save button when dirty / Enter) —
 *    the old blur auto-save died with the card editor.
 * 3. The local machine preferences (timezone/city/country/notes) untouched —
 *    prefs.name is neither read nor written (a one-shot migration lifted it
 *    to the server, see App.tsx).
 *
 * The local preferences still auto-save with a 500ms debounce and flush on
 * unmount — same contract as before. The timezone control follows the system
 * timezone when nothing is chosen.
 *
 * Loaded lazily via React.lazy from settings-pages.ts (never through the
 * settings index barrel) so the code stays out of the renderer's
 * first-screen closure.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'
import { Camera, Check, Loader2, Pencil, Plus, Trash2 } from 'lucide-react'
import { PanelHeader } from '@/components/app-shell/PanelHeader'
import { ScrollArea } from '@/components/ui/scroll-area'
import { Button } from '@/components/ui/button'
import { Spinner } from '@polo-ai/ui'
import { UserAvatar } from '@/components/identity/UserAvatar'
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
import { validateSelfDisplayName, resolveAvatarMimeType, AVATAR_MAX_BYTES } from '@polo-ai/shared/admin/me-profile'
import type { UserNoteEntry } from '@polo-ai/shared/config/first-run'
import type { DetailsPageMeta } from '@/lib/navigation-registry'

export const meta: DetailsPageMeta = {
  navigator: 'settings',
  slug: 'profile',
}

/**
 * POO-516 修复轮（P1-12）: 「对这个空间的了解」 — the space-scoped note list
 * (the first-insight 交底卡 entries AND the user's own) as an editable view
 * inside the 「让 AI 更懂你」 section. SETUP-08: the home card and this page
 * share ONE store (notesByContext via the front desk RPC) — an edit or
 * delete here syncs the card, and vice versa. The i18n keys existed since
 * V14; the section itself was missing (the reviewer's P1-12).
 */
function SpaceNotesSection(): React.ReactNode {
  const { t } = useTranslation()
  const [entries, setEntries] = useState<UserNoteEntry[]>([])
  const [editingId, setEditingId] = useState<string | null>(null)
  const [draft, setDraft] = useState('')
  const [adding, setAdding] = useState(false)

  useEffect(() => {
    void window.electronAPI?.getUserNoteEntries?.().then(setEntries).catch(() => {})
  }, [])

  const commitEdit = async (): Promise<void> => {
    const text = draft.trim()
    const existing = entries.find(entry => entry.id === editingId)
    setEditingId(null)
    setDraft('')
    if (!existing || !text || text === existing.text) return
    // An edit flips the entry to source 'user' — the insight original is
    // superseded by the human's wording (same semantics as the home card).
    const result = await window.electronAPI?.upsertUserNoteEntry?.({
      id: existing.id,
      text,
      source: 'user',
      updatedAt: Date.now(),
    })
    if (result) setEntries(result)
  }

  const removeEntry = async (id: string): Promise<void> => {
    const result = await window.electronAPI?.deleteUserNoteEntry?.(id)
    if (result) setEntries(result)
  }

  const commitAdd = async (): Promise<void> => {
    const text = draft.trim()
    setAdding(false)
    setDraft('')
    if (!text) return
    const result = await window.electronAPI?.upsertUserNoteEntry?.({
      id: typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
        ? crypto.randomUUID()
        : `user-${Date.now()}`,
      text,
      source: 'user',
      updatedAt: Date.now(),
    })
    if (result) setEntries(result)
  }

  return (
    <SettingsCard divided={false}>
      <div className="px-4 py-3.5" data-testid='profile-space-notes'>
        <p className={cn(settingsUI.label)}>{t('settings.profile.spaceNotes.title')}</p>
        <p className={cn(settingsUI.description, settingsUI.labelDescriptionGap)}>
          {t('settings.profile.spaceNotes.hint')}
        </p>
        <ul className='mt-2 space-y-1'>
          {entries.map(entry => (
            <li key={entry.id} className='flex items-start gap-2 text-sm leading-relaxed'>
              {editingId === entry.id ? (
                <>
                  <input
                    className='min-w-0 flex-1 rounded-md border border-border bg-transparent px-2 py-1 text-sm text-foreground outline-none focus:border-accent'
                    value={draft}
                    onChange={(e) => { setDraft(e.target.value) }}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') void commitEdit()
                      if (e.key === 'Escape') { setEditingId(null); setDraft('') }
                    }}
                    autoFocus
                  />
                  <button
                    type='button'
                    className='shrink-0 text-accent'
                    aria-label={t('common.save')}
                    onClick={() => { void commitEdit() }}
                  >
                    <Check className='size-[14px]' />
                  </button>
                </>
              ) : (
                <>
                  <span className='min-w-0 flex-1 break-words text-foreground'>{entry.text}</span>
                  <button
                    type='button'
                    className='shrink-0 text-muted-foreground hover:text-accent'
                    aria-label={t('home.insight.card.edit')}
                    onClick={() => { setEditingId(entry.id); setDraft(entry.text) }}
                  >
                    <Pencil className='size-[13px]' />
                  </button>
                  <button
                    type='button'
                    className='shrink-0 text-muted-foreground hover:text-destructive'
                    aria-label={t('home.insight.card.delete')}
                    onClick={() => { void removeEntry(entry.id) }}
                  >
                    <Trash2 className='size-[13px]' />
                  </button>
                </>
              )}
            </li>
          ))}
        </ul>
        {adding ? (
          <div className='mt-2 flex items-start gap-2 text-sm leading-relaxed'>
            <input
              className='min-w-0 flex-1 rounded-md border border-border bg-transparent px-2 py-1 text-sm text-foreground outline-none focus:border-accent'
              value={draft}
              placeholder={t('settings.profile.spaceNotes.add')}
              onChange={(e) => { setDraft(e.target.value) }}
              onKeyDown={(e) => {
                if (e.key === 'Enter') void commitAdd()
                if (e.key === 'Escape') { setAdding(false); setDraft('') }
              }}
              autoFocus
            />
            <button
              type='button'
              className='shrink-0 text-accent'
              aria-label={t('common.save')}
              onClick={() => { void commitAdd() }}
            >
              <Check className='size-[14px]' />
            </button>
          </div>
        ) : (
          <button
            type='button'
            className='mt-2 flex items-center gap-1 text-[13px] text-accent hover:underline'
            data-testid='profile-space-notes-add'
            onClick={() => { setAdding(true); setDraft('') }}
          >
            <Plus className='size-[13px]' />
            {t('settings.profile.spaceNotes.add')}
          </button>
        )}
      </div>
    </SettingsCard>
  )
}

interface ProfileFormState {
  timezone: string
  city: string
  country: string
  notes: string
}

const emptyFormState: ProfileFormState = {
  timezone: '',
  city: '',
  country: '',
  notes: '',
}

// Parse JSON to form state. Stored values are read as-is — including a
// legacy timezone the current platform may no longer recognize (it is
// displayed as "follow system" and dropped on the next save, see
// serializePreferences). POO-487: prefs.name is NEVER read here anymore —
// the name is account data, edited in the account card above.
function parsePreferences(json: string): ProfileFormState {
  try {
    const prefs = JSON.parse(json)
    return {
      timezone: prefs.timezone || '',
      city: prefs.location?.city || '',
      country: prefs.location?.country || '',
      notes: prefs.notes || '',
    }
  } catch {
    return emptyFormState
  }
}

// Serialize form state to JSON. The four local fields are ALWAYS present
// (POO-391 review-A H2): the write handler merges payloads, so an omitted key
// would keep its stored value — a wiped field is therefore expressed as an
// empty string (or an all-empty location) and the handler deletes the stored
// key. `name` is dropped on every write: once the one-shot migration runs,
// the stored value must not resurface. `timezone` serializes as '' when the
// platform no longer resolves it.
function serializePreferences(state: ProfileFormState): string {
  const timezone = state.timezone.trim()
  const prefs: Record<string, unknown> = {
    timezone: timezone && isValidTimezoneInput(timezone) ? timezone : '',
    location: { city: state.city, country: state.country },
    notes: state.notes,
    updatedAt: Date.now(),
  }

  return JSON.stringify(prefs, null, 2)
}

// Dirty-check identity of the form: the four field VALUES only. `updatedAt`
// changes on every serialize, so comparing whole payloads made the unmount
// flush rewrite the file even with no edits — erasing device-local state the
// old whole-file write dropped (POO-391 review-A H2).
function formValuesKey(state: ProfileFormState): string {
  return JSON.stringify([state.timezone, state.city, state.country, state.notes])
}

/** Friendly, human copy for a failed self-name validation. */
function nameValidationError(reason: 'blank' | 'too_long', t: (key: string) => string): string {
  return reason === 'blank'
    ? t('settings.profile.nameErrorBlank')
    : t('settings.profile.nameErrorTooLong')
}

/**
 * POO-487 review C2: a failed identity edit speaks by its STABLE errorCode —
 * the server's raw English message never reaches the UI. The unmapped tail
 * falls back to the action's own generic copy (save failed → retry), never to
 * `result.message`. NOT_FOUND is the me-profile contract's promised degrade:
 * an old admin without the identity routes reads as "unavailable here", not a
 * save failure.
 */
function profileFailureErrorKey(errorCode: string | undefined, fallbackKey: string): string {
  switch (errorCode) {
    case 'VALIDATION_ERROR':
      return 'settings.profile.errorValidation'
    case 'SESSION_CHANGED':
    case 'UNAUTHORIZED':
    case 'TOKEN_EXPIRED':
    case 'TOKEN_REVOKED':
      return 'settings.profile.errorSession'
    case 'NETWORK_ERROR':
    case 'TIMEOUT':
      return 'settings.profile.errorNetwork'
    case 'FORBIDDEN':
    case 'MEMBERSHIP_SUSPENDED':
    case 'MEMBERSHIP_REMOVED':
      return 'settings.profile.errorForbidden'
    case 'NOT_FOUND':
      return 'settings.profile.errorUnavailable'
    default:
      return fallbackKey
  }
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
      // comparison is the four field values only — never the timestamp, so a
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

  // ------------------------------------------------------------------
  // POO-487: account identity state
  // ------------------------------------------------------------------
  const appShell = useOptionalAppShellContext()
  const user = appShell?.currentAdminUser ?? null
  const shellProfile = appShell?.myProfile ?? null
  // Local mirror: edits publish through onMyProfileEdited; a mount-time
  // refresh keeps the page honest even when the shell's copy is stale.
  const [profile, setProfile] = useState(shellProfile)
  useEffect(() => { setProfile(shellProfile) }, [shellProfile])
  useEffect(() => {
    let cancelled = false
    // Guard: isolated playground/test mounts may lack the bridge entirely.
    if (typeof window.electronAPI?.adminGetMyProfile !== 'function') return
    window.electronAPI.adminGetMyProfile()
      .then(result => {
        if (cancelled || !result.success) return
        setProfile(result.profile)
        // Keep the shell projection in step with the fresh read.
        appShell?.onMyProfileEdited?.(result.profile)
      })
      .catch(() => {
        // Degrade to the shell's copy / user receipt; never a hard error.
      })
    return () => { cancelled = true }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- one refresh per mount
  }, [])

  const displayName = profile?.displayName ?? user?.displayName ?? ''
  const maskedPhone = profile?.phoneMasked ?? null
  const accountNumber = (user?.username ?? '').trim()
  // Stable identity: a fresh `[]` per render would churn the saveSpaceName
  // deps (and re-bind the callback) on every keystroke elsewhere on the page.
  const spaces = useMemo(() => profile?.spaces ?? [], [profile?.spaces])

  // POO-625: the name field edits the CURRENT space's name. personal 判定走
  // 契约判别字段 kind；无 provider 挂载（spaceCtx === null）时整块姓名区不渲染
  // ——不把测试便利变成「缺省即个人形态」的产品行为。
  const spaceCtx = useOptionalProductSpaceContext()
  const active = spaceCtx?.activeProductSpace ?? null
  const isPersonal = active?.kind !== 'enterprise'
  const activeEnterpriseId = active?.kind === 'enterprise' ? active.enterpriseId : null
  // active=enterprise 但 spaces 无匹配行（目录缓存领先 profile 读/已退出空间）时
  // activeSpace 为 null：仍渲染企业形态，基线按 ''，保存按 activeEnterpriseId。
  const activeSpace = activeEnterpriseId !== null
    ? spaces.find(space => space.enterpriseId === activeEnterpriseId) ?? null
    : null

  // Personal name draft (one editor; explicit save only — Enter / 保存 click)
  const [nameDraft, setNameDraft] = useState<string | null>(null)
  const [nameSaving, setNameSaving] = useState(false)
  const [nameError, setNameError] = useState<string | null>(null)
  const effectiveNameDraft = nameDraft ?? displayName
  const nameDirty = nameDraft !== null && nameDraft !== displayName

  const saveDisplayName = useCallback(async (value: string) => {
    const check = validateSelfDisplayName(value)
    if (!check.ok) {
      setNameError(nameValidationError(check.reason, t))
      return
    }
    if (check.name === displayName) {
      setNameDraft(null)
      setNameError(null)
      return
    }
    setNameSaving(true)
    setNameError(null)
    try {
      const result = await window.electronAPI.adminUpdateMyProfile(check.name)
      if (result.success) {
        setProfile(result.profile)
        appShell?.onMyProfileEdited?.(result.profile)
        // Draft version check: clear the draft ONLY if the user has not kept
        // typing past the saved value — a newer edit survives the save.
        setNameDraft(prev => (prev === value ? null : prev))
      } else {
        setNameError(t(profileFailureErrorKey(result.errorCode, 'settings.profile.nameSaveFailed')))
      }
    } catch {
      setNameError(t('settings.profile.nameSaveFailed'))
    } finally {
      setNameSaving(false)
    }
  }, [appShell, displayName, t])

  // ------------------------------------------------------------------
  // Avatar: system file box → bytes → PUT; 恢复默认 → DELETE. The server
  // crops; failures speak plainly and stay retryable.
  // ------------------------------------------------------------------
  const [avatarBusy, setAvatarBusy] = useState(false)
  const pickAvatar = useCallback(async () => {
    if (avatarBusy) return
    setAvatarBusy(true)
    try {
      // POO-487 review D2: the system box is SINGLE-select, image formats
      // only — the old all-files multi-select box let input problems reach
      // the upload at all.
      const paths = await window.electronAPI.openFileDialog({ scope: 'avatar-image' })
      const path = paths?.[0]
      if (!path) return // dialog cancelled
      const lower = path.toLowerCase()
      const extOk = ['.jpg', '.jpeg', '.png', '.webp'].some(ext => lower.endsWith(ext))
      if (!extOk) {
        toast.error(t('settings.profile.avatarTypeError'))
        return
      }
      // The read is a distinct failure face: a stat/read refusal or an empty
      // file is an IMAGE problem (avatarReadError), never 「头像保存失败」.
      let bytes: Uint8Array
      try {
        bytes = await window.electronAPI.readFileBinary(path)
      } catch {
        toast.error(t('settings.profile.avatarReadError'))
        return
      }
      if (!bytes || bytes.byteLength === 0) {
        toast.error(t('settings.profile.avatarReadError'))
        return
      }
      if (bytes.byteLength > AVATAR_MAX_BYTES) {
        toast.error(t('settings.profile.avatarTooLargeError'))
        return
      }
      const mime = resolveAvatarMimeType(
        lower.endsWith('.png') ? 'image/png'
        : lower.endsWith('.webp') ? 'image/webp'
        : 'image/jpeg',
      )
      if (!mime) {
        toast.error(t('settings.profile.avatarTypeError'))
        return
      }
      const result = await window.electronAPI.adminUploadMyAvatar(bytes, mime)
      if (result.success) {
        const fresh = await window.electronAPI.adminGetMyProfile()
        if (fresh.success) {
          setProfile(fresh.profile)
          appShell?.onMyProfileEdited?.(fresh.profile)
        } else {
          // The upload landed; synthesize the projection we can assert.
          appShell?.onMyProfileEdited?.({
            displayName: profile?.displayName ?? null,
            avatarUrl: result.avatarUrl,
            phoneMasked: profile?.phoneMasked ?? null,
            spaces: profile?.spaces ?? [],
          })
        }
      } else {
        toast.error(t(profileFailureErrorKey(result.errorCode, 'settings.profile.avatarSaveFailed')))
      }
    } catch {
      toast.error(t('settings.profile.avatarSaveFailed'))
    } finally {
      setAvatarBusy(false)
    }
  }, [appShell, avatarBusy, profile, t])

  const resetAvatar = useCallback(async () => {
    if (avatarBusy) return
    setAvatarBusy(true)
    try {
      const result = await window.electronAPI.adminDeleteMyAvatar()
      if (result.success) {
        const fresh = await window.electronAPI.adminGetMyProfile()
        if (fresh.success) {
          setProfile(fresh.profile)
          appShell?.onMyProfileEdited?.(fresh.profile)
        } else {
          appShell?.onMyProfileEdited?.({
            displayName: profile?.displayName ?? null,
            avatarUrl: null,
            phoneMasked: profile?.phoneMasked ?? null,
            spaces: profile?.spaces ?? [],
          })
        }
      } else {
        toast.error(t(profileFailureErrorKey(result.errorCode, 'settings.profile.avatarSaveFailed')))
      }
    } catch {
      toast.error(t('settings.profile.avatarSaveFailed'))
    } finally {
      setAvatarBusy(false)
    }
  }, [appShell, avatarBusy, profile, t])

  // ------------------------------------------------------------------
  // Enterprise-space name (POO-625): one editor for the ACTIVE space,
  // keyed by enterpriseId so save/dirty/baseline stay coherent even when
  // profile.spaces has no matching row for the active space yet.
  // ------------------------------------------------------------------
  const [spaceDrafts, setSpaceDrafts] = useState<Record<string, string>>({})
  const [spaceSaving, setSpaceSaving] = useState<Record<string, boolean>>({})
  const [spaceErrors, setSpaceErrors] = useState<Record<string, string | null>>({})

  const saveSpaceName = useCallback(async ({ enterpriseId, value }: { enterpriseId: string; value: string }) => {
    const check = validateSelfDisplayName(value)
    if (!check.ok) {
      setSpaceErrors(prev => ({ ...prev, [enterpriseId]: nameValidationError(check.reason, t) }))
      return
    }
    // 基线=profile.spaces 的现值；无匹配行按 ''（见 activeSpace 注释）。
    const baseline = spaces.find(space => space.enterpriseId === enterpriseId)?.name ?? ''
    if (check.name === baseline) {
      setSpaceDrafts(prev => {
        const next = { ...prev }
        delete next[enterpriseId]
        return next
      })
      setSpaceErrors(prev => ({ ...prev, [enterpriseId]: null }))
      return
    }
    setSpaceSaving(prev => ({ ...prev, [enterpriseId]: true }))
    setSpaceErrors(prev => ({ ...prev, [enterpriseId]: null }))
    try {
      const result = await window.electronAPI.adminUpdateMyEnterpriseMembershipName(enterpriseId, check.name)
      if (result.success) {
        setProfile(result.profile)
        appShell?.onMyProfileEdited?.(result.profile)
        // Draft version check: the draft clears ONLY if the user has not
        // kept typing past the saved value.
        setSpaceDrafts(prev => {
          if (prev[enterpriseId] !== value) return prev
          const next = { ...prev }
          delete next[enterpriseId]
          return next
        })
      } else {
        setSpaceErrors(prev => ({ ...prev, [enterpriseId]: t(profileFailureErrorKey(result.errorCode, 'settings.profile.nameSaveFailed')) }))
      }
    } catch {
      setSpaceErrors(prev => ({ ...prev, [enterpriseId]: t('settings.profile.nameSaveFailed') }))
    } finally {
      setSpaceSaving(prev => ({ ...prev, [enterpriseId]: false }))
    }
  }, [appShell, spaces, t])

  // The ONE name field (POO-625): which state family it binds is decided by
  // the active space's kind — the JSX below is shared by both forms.
  const spaceBaseline = activeSpace?.name ?? ''
  const activeSpaceDraft = activeEnterpriseId !== null ? spaceDrafts[activeEnterpriseId] : undefined
  const effectiveSpaceDraft = activeSpaceDraft ?? spaceBaseline
  const spaceDirty = activeSpaceDraft !== undefined && activeSpaceDraft !== spaceBaseline

  const nameInputValue = isPersonal ? effectiveNameDraft : effectiveSpaceDraft
  const nameInputDirty = isPersonal ? nameDirty : spaceDirty
  const nameInputSaving = isPersonal ? nameSaving : activeEnterpriseId !== null && spaceSaving[activeEnterpriseId] === true
  const nameInputError = isPersonal ? nameError : activeEnterpriseId !== null ? spaceErrors[activeEnterpriseId] ?? null : null

  const nameLabel = isPersonal
    ? t('settings.profile.personalNameLabel')
    : t('settings.profile.enterpriseNameLabel', { name: active?.name ?? activeSpace?.enterpriseName ?? '' })
  const nameHint = isPersonal ? t('settings.profile.personalNameHint') : t('settings.profile.spaceNameDesc')
  const namePlaceholder = isPersonal ? t('settings.profile.namePlaceholder') : t('settings.profile.spaceNamePlaceholder')

  const commitNameInput = () => {
    if (isPersonal) {
      void saveDisplayName(effectiveNameDraft)
      return
    }
    if (activeEnterpriseId !== null) {
      void saveSpaceName({ enterpriseId: activeEnterpriseId, value: effectiveSpaceDraft })
    }
  }

  const changeNameInput = (value: string) => {
    if (isPersonal) {
      setNameDraft(value)
      setNameError(null)
      return
    }
    if (activeEnterpriseId !== null) {
      setSpaceDrafts(prev => ({ ...prev, [activeEnterpriseId]: value }))
      setSpaceErrors(prev => ({ ...prev, [activeEnterpriseId]: null }))
    }
  }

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
            {/* Account card, signed-in only */}
            {user && (
              <div data-testid="profile-account-card">
                <SettingsCard>
                  <div className="flex items-center gap-4 px-4 py-4">
                    {/* POO-487: 56px avatar. Click = replace via the system
                        file box; 恢复默认 resets to the initials block. The
                        server crops; failures speak plainly and stay
                        retryable. */}
                    <button
                      type="button"
                      data-testid="profile-avatar-trigger"
                      onClick={() => { void pickAvatar() }}
                      disabled={avatarBusy}
                      aria-label={t('settings.profile.avatarChange')}
                      className="group relative shrink-0 rounded-full outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-wait"
                    >
                      <UserAvatar
                        name={displayName || maskedPhone}
                        avatarUrl={profile?.avatarUrl ?? user.avatarUrl ?? null}
                        userId={user.userId ?? null}
                        className="size-[56px] text-[22px]"
                        textClassName="text-[22px] font-semibold"
                      />
                      <span className="absolute inset-0 grid place-items-center rounded-full bg-foreground/50 opacity-0 transition-opacity group-hover:opacity-100 group-focus-visible:opacity-100">
                        {avatarBusy
                          ? <Loader2 className="size-4 animate-spin text-background" aria-hidden="true" />
                          : <Camera className="size-4 text-background" aria-hidden="true" />}
                      </span>
                    </button>
                    {profile?.avatarUrl && (
                      <Button
                        variant="ghost"
                        size="sm"
                        data-testid="profile-avatar-reset"
                        onClick={() => { void resetAvatar() }}
                        disabled={avatarBusy}
                      >
                        {t('settings.profile.avatarReset')}
                      </Button>
                    )}
                    <div className="min-w-0 flex-1">
                      {/* First row of the column now (the name edit used to
                          sit above it and justify the mt-1.5). */}
                      <div data-testid="profile-account-meta" className={cn(settingsUI.descriptionSmall, 'truncate')}>
                        {maskedPhone
                          ? t('settings.profile.accountPhoneLine', { phone: maskedPhone })
                          : ''}
                      </div>
                      {/* 乱码退场: the account number survives ONLY here. */}
                      {accountNumber && (
                        <div data-testid="profile-account-number" className={cn(settingsUI.descriptionSmall, 'truncate')}>
                          {t('settings.profile.accountNumberLine', { number: accountNumber })}
                        </div>
                      )}
                      {/* POO-625: the name is per-space (the field below);
                          the avatar is the one account-wide face — said here
                          so the card's remaining contents are not mistaken
                          for per-space data. */}
                      <div data-testid="profile-avatar-global-note" className={cn(settingsUI.descriptionSmall, 'truncate')}>
                        {t('settings.profile.avatarGlobalNote')}
                      </div>
                    </div>
                  </div>
                </SettingsCard>
              </div>
            )}

            {/* POO-625: the ONE name field — it edits the ACTIVE space's
                name (personal vs enterprise form). No provider mounted means
                no space context to speak for: the whole section stays off
                (the account card above still renders). Explicit save only
                (button when dirty / Enter) — blur auto-save is retired. */}
            {user && spaceCtx && (
              <SettingsSection title={t('settings.profile.nameSection')}>
                <SettingsCard divided={false}>
                  <div className="px-4 py-3.5" data-testid="profile-name-section">
                    <div data-layout="settings-row" className="flex items-center justify-between gap-3">
                      <div className="flex-1 min-w-0">
                        <div className={settingsUI.label} data-testid="profile-name-label">{nameLabel}</div>
                        <p className={cn(settingsUI.description, settingsUI.labelDescriptionGap)}>
                          {nameHint}
                        </p>
                      </div>
                      <div className="ml-4 flex shrink-0 items-center gap-2">
                        <input
                          data-testid="profile-name-input"
                          value={nameInputValue}
                          onChange={event => { changeNameInput(event.target.value) }}
                          onKeyDown={event => {
                            if (event.key === 'Enter' && nameInputDirty && !nameInputSaving) {
                              event.preventDefault()
                              commitNameInput()
                            }
                          }}
                          placeholder={namePlaceholder}
                          maxLength={128}
                          className={cn(
                            'h-8 w-[180px] rounded-md border border-border bg-background px-2.5 text-sm text-foreground outline-none transition-colors placeholder:text-muted-foreground focus-visible:border-accent',
                            nameInputError && 'border-destructive',
                          )}
                        />
                        {nameInputDirty && (
                          <Button
                            variant="ghost"
                            size="sm"
                            data-testid="profile-name-save"
                            onClick={() => { commitNameInput() }}
                            disabled={nameInputSaving}
                          >
                            {nameInputSaving
                              ? <Loader2 className="size-3.5 animate-spin" aria-hidden="true" />
                              : t('common.save')}
                          </Button>
                        )}
                      </div>
                    </div>
                    {nameInputError && (
                      <p data-testid="profile-name-error" className="mt-1 text-xs text-destructive">{nameInputError}</p>
                    )}
                  </div>
                </SettingsCard>
              </SettingsSection>
            )}

            <SettingsSection
              title={t('settings.profile.aiSection')}
              description={t('settings.profile.aiSectionDesc')}
            >
              <SettingsCard divided>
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
              {/* POO-516 修复轮（P1-12）: the space-scoped list — the 交底卡's
                  editable twin in settings (SETUP-08 同步). */}
              <SpaceNotesSection />
            </SettingsSection>

            {/* POO-487: the note now annotates exactly the fields that stay
                on this machine (timezone/city/country/notes) — the name and
                avatar are account data on the server. */}
            <p className={settingsUI.description}>{t('settings.profile.localOnlyNote')}</p>
          </div>
        </ScrollArea>
      </div>
    </div>
  )
}
