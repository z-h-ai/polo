/**
 * SaveToProjectTurnButton - POO-367 unit 2/3, Q1-A: the response footer's
 *「保存到项目文件」entry, styled like the sibling unframed footer text buttons
 * (复制 / Markdown).
 *
 * Behavior (界面定案 Q1-A + Q6-B):
 * - 0 files (text-only reply) → click opens the naming dialog
 *   (`beginTextSave`; the controller derives the default name from the
 *   reply's first Markdown heading); the turn originKey tracks the green face.
 * - exactly 1 file → click uploads it directly (no dialog).
 * - multiple files → a light dropdown list right above the button (radix
 *   DropdownMenu: Esc / outside click close, no fullscreen overlay); each row
 *   uploads its file; no「全部上传」row.
 * - uploading → spinner, re-clicks ignored (no duplicate uploads).
 * - every collected file uploaded (or the text save, for text-only replies) →
 *   the button turns green「✓ 已上传」and click lands on the files view via
 *   `onViewAsset`; otherwise it stays a normal entry.
 *
 * Rendering is gated by the SaveToProjectContext: null (personal /
 * non-project session / no controller) → no button at all. The permission
 * gate itself lives on the provider side.
 */

import * as React from 'react'
import { useCallback, useMemo, useSyncExternalStore } from 'react'
import { useTranslation } from 'react-i18next'
import { Check, FileText, Loader2 } from 'lucide-react'
import { cn } from '../../lib/utils'
import { useSaveToProject, type SaveToProjectEntryActions } from '../../context/SaveToProjectContext'
import { DropdownMenu, DropdownMenuTrigger, StyledDropdownMenuContent, StyledDropdownMenuItem } from '../ui/StyledDropdown'
import { saveToProjectFileOriginKey, saveToProjectTurnOriginKey } from './turn-utils'

/** The footer text buttons' icon size (TurnCard FOOTER_ICON_SIZE). */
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
  /** The response message id — the text save's green-state identity. */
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

  const turnKey = messageId ? saveToProjectTurnOriginKey(messageId) : null
  const fileKeys = useMemo(() => files.map(saveToProjectFileOriginKey), [files])

  const uploading = fileKeys.some((key) => statusOfKey(actions, key)?.phase === 'uploading')
    || (files.length === 0 && turnKey !== null && statusOfKey(actions, turnKey)?.phase === 'uploading')

  // Q6-B green face: EVERY collected file landed (text-only replies: the one
  // text save). Partial uploads keep the normal entry.
  const doneRecords = fileKeys.map((key) => statusOfKey(actions, key))
  const allDone = files.length > 0
    ? doneRecords.every((record) => record?.phase === 'done')
    : Boolean(turnKey !== null && statusOfKey(actions, turnKey)?.phase === 'done')
  const doneAssetId = (files.length > 0
    ? doneRecords.find((record) => record?.phase === 'done')?.assetId
    : statusOfKey(actions, turnKey ?? '')?.assetId) ?? null

  const handleUpload = useCallback((filePath: string) => {
    actions?.uploadFile(filePath, saveToProjectFileOriginKey(filePath))
  }, [actions])

  const handleClick = useCallback(() => {
    if (!actions) return
    // Green face: the files view is the destination (multi-file lands there;
    // the first landed row highlights, which is acceptable per 定案).
    if (allDone && doneAssetId) {
      actions.onViewAsset(doneAssetId)
      return
    }
    if (uploading) return
    if (files.length === 0) {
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
            allDone ? 'text-success hover:text-success' : 'text-muted-foreground hover:text-foreground',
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
          {files.map((filePath) => (
            <StyledDropdownMenuItem
              key={filePath}
              onClick={() => handleUpload(filePath)}
              data-testid="save-to-project-turn-file-row"
            >
              <span className="flex items-center gap-2 min-w-0">
                <FileText className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
                <span className="truncate max-w-[240px]" title={filePath}>
                  {filePath.split('/').pop() || filePath}
                </span>
              </span>
            </StyledDropdownMenuItem>
          ))}
        </StyledDropdownMenuContent>
      )}
    </DropdownMenu>
  )
}
