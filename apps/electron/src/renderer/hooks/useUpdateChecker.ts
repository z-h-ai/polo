/**
 * Update Checker Hook
 *
 * Manages auto-update state for the Electron app.
 * - Listens for update availability broadcasts from main process
 * - Tracks download progress
 * - Provides methods to check for updates, download (auto-update off) and install
 * - Shows toast notification when update is ready
 * - Persistent dismissal across app restarts (per version)
 *
 * POO-391 U6: a failed check is reported as a failure (before this fix the
 * main process swallowed check errors into available=false and the renderer
 * mis-reported them as「已是最新版本」); a check with no update toasts
 * toast.checkUpdatesUpToDate; with the auto-update toggle off, the STARTUP
 * auto-check's discovery toasts an auto-dismissing「发现新版本」notice once
 * per version across restarts (localStorage; user-initiated checks — About
 * page or app menu — have their own feedback and never toast here); a
 * download failure toasts toast.updateDownloadFailed.
 */

import { useState, useEffect, useCallback, useRef } from 'react'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'
import { getRaw, KEYS, setRaw } from '../lib/local-storage'
import type { UpdateInfo } from '../../shared/types'

interface UseUpdateCheckerResult {
  /** Current update info */
  updateInfo: UpdateInfo | null
  /** Whether an update is available */
  updateAvailable: boolean
  /** Whether update is currently downloading */
  isDownloading: boolean
  /** Whether update is ready to install */
  isReadyToInstall: boolean
  /** Download progress (0-100) */
  downloadProgress: number
  /** Check for updates manually */
  checkForUpdates: () => Promise<void>
  /** Download the found update (auto-update off —「下载并安装」) */
  downloadUpdate: () => Promise<void>
  /** Install the downloaded update and restart */
  installUpdate: () => Promise<void>
}

// Toast ID for update notification (allows dismiss/update)
const UPDATE_TOAST_ID = 'update-available'
// Review-B: the download-failed toast is fired from TWO paths — the thrown
// IPC error in downloadUpdate() and the state broadcast — one toast id keeps
// them from stacking the same message twice.
const DOWNLOAD_FAILED_TOAST_ID = 'update-download-failed'

/**
 * Errors whose message points at connectivity (electron-updater wraps DNS,
 * socket and HTTP failures in messages like "ENOTFOUND", "ECONNREFUSED",
 * "network", "timeout"...). Matched by substring on purpose: the updater's
 * wording varies across platforms, but these tokens are stable signals.
 */
const NETWORK_ERROR_RE = /network|offline|dns|socket|timeout|timed?\s*out|enotfound|econn(refused|reset|aborted)|eai_again|err_internet|fetch failed|status code\s*5\d\d/i

export type UpdateFailureAction = 'check' | 'install'

export interface UpdateFailureCopy {
  /** Toast title key. */
  titleKey: string
  /** Toast description key — the "what to do next" guidance. */
  descKey: string
  /** True when the failure looks connectivity-related. */
  isNetwork: boolean
}

/**
 * Map an update failure to friendly, pre-localized copy keys.
 *
 * Known-shape (network) errors get a targeted "check your connection" hint;
 * anything unknown degrades to a generic retry-later suggestion instead of
 * leaking the raw error text. The raw diagnostic stays in console.error.
 */
export function classifyUpdateFailure(error: unknown, action: UpdateFailureAction): UpdateFailureCopy {
  const msg = error instanceof Error ? error.message : String(error)
  const isNetwork = NETWORK_ERROR_RE.test(msg)
  if (isNetwork) {
    return {
      titleKey: action === 'check' ? 'toast.failedToCheckUpdates' : 'toast.failedToInstallUpdate',
      descKey: 'toast.updateNetworkFailedDesc',
      isNetwork,
    }
  }
  return {
    titleKey: action === 'check' ? 'toast.failedToCheckUpdates' : 'toast.failedToInstallUpdate',
    descKey: action === 'check' ? 'toast.updateCheckFailedDesc' : 'toast.updateInstallFailedDesc',
    isNetwork,
  }
}

export interface ManualCheckOutcome {
  /** Toast title key — the whole feedback for this outcome. */
  titleKey: string
}

/**
 * POO-391 U6: the toast copy for a completed manual「检查更新」(or null when
 * the page's own rows are the feedback).
 *
 * Failure must be decided BEFORE availability: the main process swallows check
 * errors into `downloadState: 'error'` with `available: false`, so a naive
 * `!available → up to date` branch mis-reported a failed check as success.
 * A found update whose download then failed points at
 * toast.updateDownloadFailed (the corner toast for the download failure has
 * already fired from the broadcast path — no duplicate here).
 */
export function resolveManualCheckOutcome(info: UpdateInfo): ManualCheckOutcome | null {
  if (info.downloadState === 'error') {
    return info.available ? null : { titleKey: 'toast.checkUpdatesFailed' }
  }
  if (!info.available) {
    return { titleKey: 'toast.checkUpdatesUpToDate' }
  }
  return null // available + downloading/ready — the page rows are the feedback
}

// ── module-level renderer state (survives page switches, per app run) ────────

// Review-B (spec §3.9「同一版本只提醒一次」): the noticed version persists in
// the renderer-layer localStorage (via the centralized local-storage util, so
// the key is registered in KEYS instead of a hook-local magic string) and the
// corner「发现新版本」notice fires once per version ACROSS app restarts, not
// once per run.
const AVAILABLE_NOTICE_STORAGE_KEY = KEYS.updateAvailableNoticeVersion

function readNoticedUpdateVersion(): string | null {
  try {
    return getRaw(AVAILABLE_NOTICE_STORAGE_KEY)
  } catch {
    return null // storage unavailable (private mode, hardened webviews) — degrade to once-per-run
  }
}

function markUpdateVersionNoticed(version: string): void {
  try {
    setRaw(AVAILABLE_NOTICE_STORAGE_KEY, version)
  } catch {
    // Ignore — the notice degrades to once-per-run, never to spamming, and
    // never skips the「已下载好 → 提示重启安装」handling that follows.
  }
}

// Review-B: the corner notice is the STARTUP auto-check's feedback channel.
// User-initiated checks have their own feedback (the About page's rows; the
// native menu dialog) and must not double-toast. About-page checks mark
// themselves in flight; a check broadcast with no renderer-side manual check
// that arrives AFTER the boot window is menu-initiated (the launch check
// runs once at app start and settles within this window).
const STARTUP_NOTICE_WINDOW_MS = 60_000
const rendererBootedAt = Date.now()

// The download-failed toast fires once per version.
let downloadFailedToastedForVersion: string | null = null
// True while a user-initiated check is in flight — its broadcasts must not
// trigger the corner notice (the page's row is the feedback).
let manualCheckInFlight = false

export function useUpdateChecker(): UseUpdateCheckerResult {
  const { t } = useTranslation()
  const [updateInfo, setUpdateInfo] = useState<UpdateInfo | null>(null)
  // Track if we've shown the toast for this version to avoid duplicates
  const shownToastVersionRef = useRef<string | null>(null)

  // Show toast notification when update is ready
  const showUpdateToast = useCallback((version: string, onInstall: () => void) => {
    // Don't show if already shown for this version in this session
    if (shownToastVersionRef.current === version) {
      return
    }
    shownToastVersionRef.current = version

    toast.info(t('toast.updateReady', { version }), {
      id: UPDATE_TOAST_ID,
      description: t('toast.restartToApply'),
      duration: 10000, // 10 seconds, then auto-dismiss
      action: {
        label: t('toast.restart'),
        onClick: onInstall,
      },
      onDismiss: () => {
        // Persist dismissal so we don't show again after app restart
        window.electronAPI.dismissUpdate(version)
      },
    })
  }, [t])

  // Install the update
  const installUpdate = useCallback(async () => {
    try {
      // Dismiss the update toast first
      toast.dismiss(UPDATE_TOAST_ID)
      toast.info(t('toast.installingUpdate'), {
        description: t('toast.appWillRestart'),
        duration: 5000,
      })
      await window.electronAPI.installUpdate()
    } catch (error) {
      // Friendly failure copy: what happened + what to do next. Raw detail stays in console.
      console.error('[useUpdateChecker] Install failed:', error)
      const copy = classifyUpdateFailure(error, 'install')
      toast.error(t(copy.titleKey), {
        description: t(copy.descKey),
      })
    }
  }, [t])

  // Download the found update manually (auto-update toggle off)
  const downloadUpdate = useCallback(async () => {
    try {
      await window.electronAPI.downloadUpdate()
    } catch (error) {
      console.error('[useUpdateChecker] Download failed:', error)
      // The failure broadcast below will not fire for a thrown IPC error, so
      // the retry-later copy belongs here — same toast id as the broadcast
      // path so a double arrival never stacks two identical toasts.
      toast.error(t('toast.updateDownloadFailed'), { id: DOWNLOAD_FAILED_TOAST_ID })
    }
  }, [t])

  // Load initial state and check if update ready
  useEffect(() => {
    const checkAndNotify = async (info: UpdateInfo) => {
      // POO-391 U6: a download failure is a toast (once per version), whether
      // it happened after a background or an explicit check. Review-B: since
      // the main process now PRESERVES a kept 'available' discovery across a
      // failed re-check, `available && downloadState === 'error'` is only
      // reachable for a real download failure — a check failure never
      // reports「更新下载失败」here. Same toast id as the thrown-IPC path.
      if (info.available && info.downloadState === 'error' && info.latestVersion
        && downloadFailedToastedForVersion !== info.latestVersion) {
        downloadFailedToastedForVersion = info.latestVersion
        toast.error(t('toast.updateDownloadFailed'), { id: DOWNLOAD_FAILED_TOAST_ID })
      }

      // POO-391 U6 + review-B: with the auto-update toggle off, the STARTUP
      // auto-check's discovery stays 'available' (nothing downloads) — tell
      // the user with an auto-dismissing notice, once per version across
      // restarts (localStorage). User-initiated checks stay silent here: an
      // About-page check is marked in flight; a check broadcast after the
      // boot window is menu-initiated (its native dialog is the feedback).
      if (info.downloadState === 'available' && info.latestVersion
        && !manualCheckInFlight
        && Date.now() - rendererBootedAt < STARTUP_NOTICE_WINDOW_MS
        && readNoticedUpdateVersion() !== info.latestVersion) {
        markUpdateVersionNoticed(info.latestVersion)
        toast.info(t('settings.about.updateAvailableNotice', { version: info.latestVersion }), {
          duration: 6000,
        })
      }

      if (!info.available || !info.latestVersion) return
      if (info.downloadState !== 'ready') return

      // Check if this version was dismissed
      const dismissedVersion = await window.electronAPI.getDismissedUpdateVersion()
      if (dismissedVersion === info.latestVersion) {
        return
      }

      // Show toast for ready update
      showUpdateToast(info.latestVersion, installUpdate)
    }

    // Get initial update info
    window.electronAPI.getUpdateInfo().then((info) => {
      setUpdateInfo(info)
      checkAndNotify(info)
    })

    // Subscribe to update availability changes
    const cleanupAvailable = window.electronAPI.onUpdateAvailable((info) => {
      setUpdateInfo(info)
      checkAndNotify(info)
    })

    // Subscribe to download progress updates
    const cleanupProgress = window.electronAPI.onUpdateDownloadProgress((progress) => {
      setUpdateInfo((prev) => prev ? { ...prev, downloadProgress: progress } : prev)
    })

    return () => {
      cleanupAvailable()
      cleanupProgress()
    }
  }, [showUpdateToast, installUpdate, t])

  // Check for updates manually
  const checkForUpdates = useCallback(async () => {
    // Broadcasts fired by this check must not trigger the corner「发现新版本」
    // notice — the About page's own row is the feedback.
    manualCheckInFlight = true
    try {
      const info = await window.electronAPI.checkForUpdates()
      setUpdateInfo(info)

      // POO-391 U6: failure first, then "no update" — never read `!available`
      // as success while the check errored.
      const outcome = resolveManualCheckOutcome(info)
      if (outcome) {
        if (outcome.titleKey === 'toast.checkUpdatesFailed') {
          toast.error(t(outcome.titleKey))
        } else {
          toast.success(t(outcome.titleKey), {
            duration: 3000,
          })
        }
      } else if (info.downloadState === 'ready' && info.latestVersion) {
        // If already ready, show toast (clear any previous dismissal since user explicitly checked)
        shownToastVersionRef.current = null // Reset so toast can show again
        showUpdateToast(info.latestVersion, installUpdate)
      }
    } catch (error) {
      // IPC-level failure (the main-process check errors reach the state
      // branch above): same honest failure copy.
      console.error('[useUpdateChecker] Check failed:', error)
      toast.error(t('toast.checkUpdatesFailed'))
    } finally {
      manualCheckInFlight = false
    }
  }, [showUpdateToast, installUpdate, t])

  return {
    updateInfo,
    updateAvailable: updateInfo?.available ?? false,
    isDownloading: updateInfo?.downloadState === 'downloading',
    isReadyToInstall: updateInfo?.downloadState === 'ready',
    downloadProgress: updateInfo?.downloadProgress ?? 0,
    checkForUpdates,
    downloadUpdate,
    installUpdate,
  }
}
