/**
 * SaveToProjectTurnButton - POO-367 unit 2/3, Q1-A: the response footer's
 * save entry, styled like the sibling unframed footer text buttons
 * (复制 / Markdown). POO-455 (Q2-A): the entry KEEPS this quiet text-button
 * face — no emphasized variant.
 *
 * Behavior (POO-455 一键直存定案 Q3-B + Q6-A; review P2-3 turn scoping):
 * - 0 files (text-only reply) → click hands the text to the controller
 *   (`beginTextSave`): it saves DIRECTLY under the derived name (reply
 *   heading / first line) — no naming dialog ever opens.
 * - exactly 1 file → click uploads it directly (no dialog).
 * - multiple files → a light dropdown list right above the button (radix
 *   DropdownMenu: Esc / outside click close, no fullscreen overlay); each row
 *   uploads its own file; no「全部上传」row. Rows read the status store: an
 *   already-uploaded row shows ✓ and its click OPENS the file instead of
 *   re-uploading (a second upload would only walk the conflict dialog).
 * - uploading → spinner, re-clicks ignored (no duplicate uploads).
 * - every collected file uploaded (or the text save, for text-only replies) →
 *   the button flips in place to「✓ ${uploaded}」keeping the QUIET text
 *   colour (Q6-A: only the ✓ and the words change — never green); clicking
 *   it routes through `onViewAsset`, which the host adapter turns into a
 *   RIGHT-PANE open (no view jump).
 * - originKeys are TURN-SCOPED (`turn:<messageId>:file:<path>` / `turn:
 *   <messageId>`): the saved face reflects THIS turn — a later turn that
 *   edits the same file starts fresh and its upload walks the conflict
 *   dialog into a version bump (PFU-11).
 *
 * Rendering is gated by the SaveToProjectContext: null (personal /
 * non-project session / no controller — including read-only members, whose
 * gate lives on the provider side) → no button at all.
 */

import * as React from 'react'
import { useCallback, useMemo, useSyncExternalStore } from 'react'
import { useTranslation } from 'react-i18next'
import { Check, FileText, Loader2 } from 'lucide-react'
import { cn } from '../../lib/utils'
import { useSaveToProject, type SaveToProjectEntryActions } from '../../context/SaveToProjectContext'
import { DropdownMenu, DropdownMenuTrigger, StyledDropdownMenuContent, StyledDropdownMenuItem } from '../ui/StyledDropdown'
import { saveToProjectTurnFileOriginKey, saveToProjectTurnOriginKey } from './turn-utils'

/** The footer text buttons' icon size (TurnCard SIZE_CONFIG.iconSize). */
const FOOTER_ICON_SIZE = 'w-3 h-3'

/** Stable no-ops so useSyncExternalStore stays legal while gated off. */
const noopSubscribe = () => () => {}
const noopVersion = () => 0

function statusOfKey(actions: SaveToProjectEntryActions | null, key: string) {
  return actions ? actions.statusOf(key) : null
}

export function SaveToProjectTurnButton({ files, text, messageId }: {
  /** The turn's uploadable files (turnSaveToProjectFiles). */
  files: string[]
  /** The reply markdown (the naming dialog's content + default-name source). */
  text: string
  /** The response message id — the anchor of every turn-scoped originKey. */
  messageId?: string
}) {
  const { t } = useTranslation()
  const actions = useSaveToProject()
  const [menuOpen, setMenuOpen] = React.useState(false)

  // Reactive re-render on status-store changes (unit 1's window-session store).
  useSyncExternalStore(
    actions ? actions.subscribeStatus : noopSubscribe,
    actions ? actions.getStatusVersion : noopVersion,
  )

  // P2-3: turn-scoped identity — without a message id (defensive only) the
  // keys fall back to the path spelling the controller itself would derive.
  const turnFileKey = useCallback((filePath: string) => (
    messageId ? saveToProjectTurnFileOriginKey(messageId, filePath) : `file:${filePath}`
  ), [messageId])
  const turnKey = messageId ? saveToProjectTurnOriginKey(messageId) : null
  const fileKeys = useMemo(() => files.map(turnFileKey), [files, turnFileKey])

  const uploading = fileKeys.some((key) => statusOfKey(actions, key)?.phase === 'uploading')
    || (files.length === 0 && turnKey !== null && statusOfKey(actions, turnKey)?.phase === 'uploading')

  // Q6-B / POO-455 saved face: EVERY collected file landed THIS turn
  // (text-only replies: the one text save). Partial uploads keep the normal
  // entry.
  const doneRecords = fileKeys.map((key) => statusOfKey(actions, key))
  const allDone = files.length > 0
    ? doneRecords.every((record) => record?.phase === 'done')
    : Boolean(turnKey !== null && statusOfKey(actions, turnKey)?.phase === 'done')
  const doneAssetId = (files.length > 0
    ? doneRecords.find((record) => record?.phase === 'done')?.assetId
    : statusOfKey(actions, turnKey ?? '')?.assetId) ?? null

  const handleUpload = useCallback((filePath: string) => {
    actions?.uploadFile(filePath, turnFileKey(filePath))
  }, [actions, turnFileKey])

  const handleClick = useCallback(() => {
    if (!actions) return
    // Saved face: the click rides onViewAsset, which the host adapter routes
    // to the conversation's RIGHT PANE (POO-455 Q3-B — no view jump; the
    // files view is its fallback).
    if (allDone && doneAssetId) {
      actions.onViewAsset(doneAssetId)
      return
    }
    if (uploading) return
    if (files.length === 0) {
      // POO-455 (Q3-B): the controller turns this into the derived-name
      // DIRECT save — no naming dialog.
      actions.beginTextSave({
        textContent: text,
        originKey: turnKey ?? undefined,
      })
      return
    }
    if (files.length === 1) {
      handleUpload(files[0]!)
      return
    }
    // Multiple files: the dropdown opens instead (its rows upload).
  }, [actions, allDone, doneAssetId, files, handleUpload, text, turnKey, uploading])

  if (!actions) return null

  const label = allDone
    ? t('projectContext.saveToProject.uploaded')
    : t('projectContext.saveToProject.entryTurn')

  return (
    <DropdownMenu open={menuOpen} onOpenChange={setMenuOpen}>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          onClick={handleClick}
          disabled={uploading && !allDone}
          aria-label={label}
          title={label}
          data-testid="save-to-project-turn-entry"
          data-state={allDone ? 'uploaded' : uploading ? 'uploading' : 'idle'}
          className={cn(
            'turn-action-btn flex items-center gap-1.5 transition-colors select-none',
            'focus:outline-none focus-visible:underline',
            // Q6-A (POO-455): the saved face keeps the quiet text colour —
            // only the ✓ and the words change (never green).
            'text-muted-foreground hover:text-foreground',
            'disabled:cursor-not-allowed disabled:opacity-70',
          )}
        >
          {uploading && !allDone
            ? (
                <Loader2 className={cn(FOOTER_ICON_SIZE, 'animate-spin')} aria-hidden="true" />
              )
            : allDone
              ? (
                  <Check className={FOOTER_ICON_SIZE} aria-hidden="true" />
                )
              : (
                  <FileText className={FOOTER_ICON_SIZE} aria-hidden="true" />
                )}
          <span>{label}</span>
        </button>
      </DropdownMenuTrigger>
      {files.length > 1 && !allDone && (
        <StyledDropdownMenuContent align="start" side="top" sideOffset={6}>
          {files.map((filePath) => {
            // P2-3: a row already uploaded THIS TURN shows ✓ and OPENS the
            // file (right pane via the host adapter) instead of re-uploading
            // (a second upload would only walk the conflict dialog).
            const record = statusOfKey(actions, turnFileKey(filePath))
            const rowDone = record?.phase === 'done'
            return (
              <StyledDropdownMenuItem
                key={filePath}
                onClick={() => {
                  // P2-3: an in-flight row swallows re-clicks (the
                  // controller's idempotence is the backstop; this is the
                  // UI face of the same contract).
                  if (record?.phase === 'uploading') return
                  if (rowDone && record?.assetId) actions.onViewAsset(record.assetId)
                  else handleUpload(filePath)
                }}
                data-testid="save-to-project-turn-file-row"
              >
                <span className="flex items-center gap-2 min-w-0">
                  {rowDone
                    ? <Check className="size-3.5 shrink-0 text-success" aria-hidden="true" />
                    : <FileText className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />}
                  <span className="truncate max-w-[240px]" title={filePath}>
                    {filePath.split('/').pop() || filePath}
                  </span>
                </span>
              </StyledDropdownMenuItem>
            )
          })}
        </StyledDropdownMenuContent>
      )}
    </DropdownMenu>
  )
}
