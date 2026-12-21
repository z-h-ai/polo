/**
 * POO-450 (U12, UEE-31) — the EXTERNAL-location write authorization card for
 * the local file editor. `file:edit describe` answers `writeScope:'external'`
 * (e.g. `~/Downloads`); every renderer-originated write to such a file needs
 * a grant first, so the editor surface shows this card instead of failing a
 * write with `grant-required`.
 *
 * The check and the grant both ride `file:edit writeGrant` (U2). Four keys,
 * the SAME button shapes as POO-425's PermissionRequest card (Button + the
 * identical variant/geometry classes — 复用其按钮与样式; that component is
 * untouched, its own test suite stays the contract):
 * 允许一次 → `once` (consumed by the next write) · 这次对话都允许 → `session`
 * · 以后都不再问 → `project` (the persistent remembered grant) · 不允许 →
 * deny, closes the card and NEVER issues a grant call (拒绝→不改).
 */

import { useCallback, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Check, RefreshCw, ShieldAlert, X } from 'lucide-react'
import type { FileEditRequest, FileEditResponse } from '@polo-ai/shared/protocol'
import { Button } from '@/components/ui/button'

/** The `file:edit writeGrant grant` levels (U2 wire enum). */
export type FileWriteGrantLevel = 'once' | 'session' | 'project'

interface GrantBridge {
  fileEdit(request: FileEditRequest): Promise<FileEditResponse>
}

function grantBridge(): GrantBridge | null {
  const api = (window as unknown as { electronAPI?: unknown }).electronAPI as
    | (Partial<GrantBridge> & Record<string, unknown>)
    | undefined
  if (!api || typeof api.fileEdit !== 'function') return null
  return api as GrantBridge
}

/** Lifecycle of the grant gate for one file. */
export type FileWriteGrantPhase =
  | 'checking'
  | 'needed'
  | 'granted'
  | 'not-needed'
  | 'unavailable'

export interface FileWriteGrantController {
  phase: FileWriteGrantPhase
  /** True while a check/grant request is in flight (buttons lock). */
  busy: boolean
  /** Re-run the check (e.g. the path changed). */
  recheck: () => void
  /** Issue the grant for a level; resolves to the resulting phase. */
  grant: (level: FileWriteGrantLevel) => Promise<FileWriteGrantPhase>
}

/**
 * The grant gate for one absolute path. `onSettled` fires once the file is
 * writable (`granted` / `not-needed`) or the user DENIED — the host decides
 * what those mean (proceed / close the card, 拒绝→不改). `sessionId` scopes
 * the session-level remembered grant to the area's conversation (U2's
 * session store is per session).
 */
export function useFileWriteGrant(
  path: string | null,
  hooks: { onSettled?: (phase: 'granted' | 'not-needed' | 'denied') => void; sessionId?: string } = {},
): FileWriteGrantController {
  const [phase, setPhase] = useState<FileWriteGrantPhase>(path ? 'checking' : 'not-needed')
  const [busy, setBusy] = useState(false)
  const onSettledRef = useRef(hooks.onSettled)
  onSettledRef.current = hooks.onSettled
  const sessionIdRef = useRef(hooks.sessionId)
  sessionIdRef.current = hooks.sessionId
  const settledRef = useRef(false)
  const pathRef = useRef(path)
  pathRef.current = path

  const check = useCallback(async (target: string) => {
    const api = grantBridge()
    if (!api) {
      // No bridge = the trusted side cannot be asked — degrade OPEN (the
      // write pipeline re-checks and answers grant-required on the real
      // attempt; UEE-34 discipline: the card never blocks by itself).
      setPhase('unavailable')
      return
    }
    setBusy(true)
    try {
      // P1-11: the check rides the session too — a session-scoped grant
      // recorded for THIS conversation must read as granted here.
      const sessionId = sessionIdRef.current
      const response = await api.fileEdit({
        op: 'writeGrant', action: 'check', path: target,
        ...(sessionId ? { sessionId } : {}),
      })
      if (pathRef.current !== target) return
      if (response.op === 'writeGrant' && 'required' in response.result) {
        const verdict = response.result.required && !response.result.granted ? 'needed' : 'not-needed'
        setPhase(verdict)
        if (verdict === 'not-needed' && !settledRef.current) {
          settledRef.current = true
          onSettledRef.current?.('not-needed')
        }
      } else {
        setPhase('unavailable')
      }
    } catch {
      if (pathRef.current === target) setPhase('unavailable')
    } finally {
      setBusy(false)
    }
  }, [])

  useEffect(() => {
    settledRef.current = false
    if (!path) return
    setPhase('checking')
    void check(path)
  }, [path, check])

  const grant = useCallback(async (level: FileWriteGrantLevel) => {
    const target = pathRef.current
    const api = grantBridge()
    if (!target || !api) return 'unavailable'
    setBusy(true)
    try {
      const sessionId = sessionIdRef.current
      const response = await api.fileEdit({
        op: 'writeGrant', action: 'grant', path: target, level,
        ...(sessionId ? { sessionId } : {}),
      })
      if (response.op === 'writeGrant' && 'status' in response.result && response.result.status === 'granted') {
        setPhase('granted')
        if (!settledRef.current) {
          settledRef.current = true
          onSettledRef.current?.('granted')
        }
        return 'granted'
      }
      // refused out-of-scope/blocked — the card stays up with the failure
      // line; the pipeline would refuse the write all the same.
      setPhase('unavailable')
      return 'unavailable'
    } catch {
      setPhase('unavailable')
      return 'unavailable'
    } finally {
      setBusy(false)
    }
  }, [])

  const deny = useCallback(() => {
    if (!settledRef.current) {
      settledRef.current = true
      onSettledRef.current?.('denied')
    }
  }, [])

  return {
    phase,
    busy,
    recheck: useCallback(() => {
      if (pathRef.current) void check(pathRef.current)
    }, [check]),
    grant,
  }
}

export interface LocalFileEditPermissionCardProps {
  /** The absolute path the write needs to touch (never the marker URL). */
  path: string
  /** Display name for the sentence (defaults to the path's basename). */
  fileName?: string
  /** The wired grant gate (useFileWriteGrant). */
  controller: FileWriteGrantController
  /**
   * 不允许 — the host closes the card and proceeds WITHOUT granting; no
   * write happens (拒绝→不改). The card itself never issues a grant for it.
   */
  onDeny: () => void
}

/**
 * The card face. Same visual grammar as PermissionApprovalCard
 * (bg-info/5 + border-info/30 + ShieldAlert header row, the action row with
 * the four buttons) — no autofocus and no Enter-to-approve: the card lives in
 * the file area where the editor caret may be mid-word.
 */
export function LocalFileEditPermissionCard({ path, fileName, controller, onDeny }: LocalFileEditPermissionCardProps) {
  const { t } = useTranslation()
  const busy = controller.busy
  const grant = (level: FileWriteGrantLevel) => {
    if (busy) return
    void controller.grant(level)
  }

  return (
    <div
      data-testid="file-edit-permission-card"
      className="overflow-hidden border border-info/30 rounded-[8px] bg-info/5 shadow-middle"
    >
      <div className="space-y-2 p-4">
        <div className="flex items-center gap-1.5 text-sm font-medium text-foreground">
          <ShieldAlert className="h-3.5 w-3.5 text-info" aria-hidden="true" />
          <span>{t('fileEditor.permission.title')}</span>
        </div>
        <div className="text-xs leading-[18px] text-muted-foreground">{t('fileEditor.permission.body')}</div>
        <div
          className="bg-foreground/5 rounded-md p-3 font-mono text-xs text-foreground/90 break-all"
          data-testid="file-edit-permission-path"
        >
          {fileName ? `${fileName} · ${path}` : path}
        </div>
        {controller.phase === 'unavailable' && (
          <div className="text-xs leading-[18px] text-destructive" role="alert" data-testid="file-edit-permission-error">
            {t('fileEditor.permission.grantFailed')}
          </div>
        )}
      </div>
      <div className="flex flex-wrap items-center gap-2 border-t border-border/50 px-3 py-2">
        <Button
          size="sm"
          variant="default"
          className="h-7 gap-1.5"
          disabled={busy}
          onClick={() => grant('once')}
          data-testid="file-edit-permission-once"
        >
          <Check className="h-3.5 w-3.5" aria-hidden="true" />
          {t('fileEditor.permission.allowOnce')}
        </Button>
        <Button
          size="sm"
          variant="ghost"
          className="h-7 gap-1.5 border border-foreground/10 hover:bg-foreground/5 active:bg-foreground/10"
          disabled={busy}
          onClick={() => grant('session')}
          data-testid="file-edit-permission-session"
        >
          <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
          {t('fileEditor.permission.allowSession')}
        </Button>
        <Button
          size="sm"
          variant="ghost"
          className="h-7 gap-1.5 border border-foreground/10 hover:bg-foreground/5 active:bg-foreground/10"
          disabled={busy}
          onClick={() => grant('project')}
          data-testid="file-edit-permission-project"
        >
          <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
          {t('fileEditor.permission.allowProject')}
        </Button>
        <Button
          size="sm"
          variant="ghost"
          className="h-7 gap-1.5 text-destructive hover:text-destructive border border-dashed border-destructive/50 hover:bg-destructive/10 hover:border-destructive/70 active:bg-destructive/20"
          disabled={busy}
          onClick={onDeny}
          data-testid="file-edit-permission-deny"
        >
          <X className="h-3.5 w-3.5" aria-hidden="true" />
          {t('fileEditor.permission.deny')}
        </Button>
      </div>
    </div>
  )
}
