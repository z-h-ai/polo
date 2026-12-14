import * as React from 'react'
import { useTranslation } from 'react-i18next'
import * as Icons from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import {
  clientWorkbenchDialogClassName,
  clientWorkbenchOverlayClassName,
  useClientWorkbenchStyle,
} from '@/components/ui/client-workbench'
import { formatAssetDate } from './AssetRow'
import type { UseProjectFileUploadResult } from './useProjectFileUpload'

/**
 * POO-367 unit 1/3 — the dialog host for「保存到项目文件」(Q4-A + Q5-A;
 * the Q6-B toasts live in the controller). Mounted once at the ChatPage
 * level; it renders nothing until the upload controller raises a dialog, and the entry points (turn footer, preview
 * card header, context menu, right-pane tab menu — later units) talk to the
 * controller, never to this component directly.
 *
 * Q4-A naming dialog: centered minimal — title + one-line description +
 * file-name input + 取消/保存. Enter saves (with the IME-composition guard
 * the repo's dialogs use), Esc/取消 backs out; no source-note field (Q4 备注:
 * the files page shows no provenance).
 *
 * Q5-A conflict dialog: the existing file's summary card (name · version ·
 * uploader · date, all read off the pcListAssets asset DTO) above a
 * 取消 / 保留两份 / 更新为新版本(primary) row.
 *
 * 防误触: onOpenAutoFocus is overridden on both dialogs — the naming input
 * takes focus (回车即存), and the conflict dialog focuses 取消 (the safe
 * action), following confirm-dialog's posture.
 */

export interface SaveToProjectDialogsProps {
  /** The one controller instance ChatPage owns (also handed to entries). */
  controller: UseProjectFileUploadResult
}

/** An Enter that only confirms an IME composition is text input, not a
 * submit intent (the repo's dialog convention). */
function isImeComposition(event: React.KeyboardEvent): boolean {
  return Boolean(event.nativeEvent?.isComposing || event.nativeEvent.keyCode === 229)
}

export function SaveToProjectDialogs({ controller }: SaveToProjectDialogsProps) {
  const { t } = useTranslation()
  const workbenchStyle = useClientWorkbenchStyle()
  const naming = controller.naming
  const conflict = controller.conflict
  const submitting = naming?.submitting === true

  // Q4-A input value: a local draft seeded from the controller's default so
  // the user's edits survive the host's re-renders (streaming re-renders
  // ChatPage constantly). P3: the seed fires ONLY on the null → open
  // transition — the submitting flag also produces a fresh `naming` object,
  // and re-seeding on THAT would flash the user's draft back to the default
  // name mid-upload.
  const [nameDraft, setNameDraft] = React.useState('')
  const namingOpenRef = React.useRef(false)
  React.useEffect(() => {
    if (naming && !namingOpenRef.current) {
      namingOpenRef.current = true
      setNameDraft(naming.defaultName)
    }
    if (!naming) namingOpenRef.current = false
  }, [naming])

  const nameInputRef = React.useRef<HTMLInputElement | null>(null)
  const conflictCancelRef = React.useRef<HTMLButtonElement | null>(null)

  const canSaveNaming = nameDraft.trim().length > 0 && !submitting

  const submitNaming = React.useCallback(() => {
    if (!canSaveNaming) return
    controller.confirmTextName(nameDraft)
  }, [canSaveNaming, controller, nameDraft])

  return (
    <>
      {naming && (
        <Dialog
          open
          onOpenChange={(next) => {
            if (!next && !submitting) controller.cancelTextSave()
          }}
        >
          <DialogContent
            style={workbenchStyle}
            overlayStyle={workbenchStyle}
            overlayClassName={clientWorkbenchOverlayClassName}
            className={`${clientWorkbenchDialogClassName} max-w-[440px] sm:max-w-[440px]`}
            onEscapeKeyDown={(event) => {
              if (submitting) event.preventDefault()
            }}
            onInteractOutside={(event) => {
              if (submitting) event.preventDefault()
            }}
            showCloseButton={!submitting}
            onOpenAutoFocus={(event) => {
              // 焦点就位回车即存: the input takes focus, caret at the end of
              // the suggested stem so typing replaces and Enter saves.
              event.preventDefault()
              const input = nameInputRef.current
              if (!input) return
              input.focus()
              const caret = input.value.length - (input.value.endsWith('.md') ? 3 : 0)
              input.setSelectionRange(caret, caret)
            }}
            data-testid="pc-save-naming-dialog"
          >
            <DialogHeader>
              <DialogTitle>{t('projectContext.saveToProject.naming.title')}</DialogTitle>
              <DialogDescription>
                {t('projectContext.saveToProject.naming.description')}
              </DialogDescription>
            </DialogHeader>
            <form
              className="flex flex-col gap-3 px-[20px] pb-[18px]"
              onKeyDown={(event) => {
                if (event.key === 'Enter' && isImeComposition(event)) event.preventDefault()
              }}
              onSubmit={(event) => {
                event.preventDefault()
                submitNaming()
              }}
              noValidate
              data-testid="pc-save-naming-form"
            >
              <label className="flex flex-col gap-1.5">
                <span className="text-[12px] font-medium text-foreground-80">
                  {t('projectContext.saveToProject.naming.nameLabel')}
                </span>
                <Input
                  ref={nameInputRef}
                  value={nameDraft}
                  onChange={(event) => setNameDraft(event.target.value)}
                  maxLength={120}
                  disabled={submitting}
                  placeholder={t('projectContext.saveToProject.naming.namePlaceholder')}
                  aria-label={t('projectContext.saveToProject.naming.nameLabel')}
                  data-testid="pc-save-naming-input"
                />
              </label>
              <div className="flex justify-end gap-2">
                <Button
                  type="button"
                  variant="outline"
                  disabled={submitting}
                  onClick={controller.cancelTextSave}
                  data-testid="pc-save-naming-cancel"
                >
                  {t('common.cancel')}
                </Button>
                <Button
                  type="submit"
                  disabled={!canSaveNaming}
                  data-testid="pc-save-naming-submit"
                >
                  {submitting
                    ? (
                        <span className="flex items-center gap-[6px]">
                          <Icons.Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin" aria-hidden="true" />
                          {t('projectContext.upload.submitting')}
                        </span>
                      )
                    : t('projectContext.saveToProject.naming.save')}
                </Button>
              </div>
            </form>
          </DialogContent>
        </Dialog>
      )}
      {conflict && (
        <Dialog
          open
          onOpenChange={(next) => {
            if (!next && !conflict.busy) controller.resolveConflict('cancel')
          }}
        >
          <DialogContent
            style={workbenchStyle}
            overlayStyle={workbenchStyle}
            overlayClassName={clientWorkbenchOverlayClassName}
            className={clientWorkbenchDialogClassName}
            onEscapeKeyDown={(event) => {
              if (conflict.busy) event.preventDefault()
            }}
            onInteractOutside={(event) => {
              if (conflict.busy) event.preventDefault()
            }}
            showCloseButton={!conflict.busy}
            onOpenAutoFocus={(event) => {
              // 防误触: the SAFE action takes focus (confirm-dialog posture).
              event.preventDefault()
              conflictCancelRef.current?.focus()
            }}
            data-testid="pc-save-conflict-dialog"
          >
            <DialogHeader>
              <DialogTitle>{t('projectContext.saveToProject.conflict.title')}</DialogTitle>
              <DialogDescription>
                {t('projectContext.saveToProject.conflict.description')}
              </DialogDescription>
            </DialogHeader>
            <div className="flex flex-col gap-3 px-[20px] pb-[18px]" data-testid="pc-save-conflict-form">
              {/* 已有文件摘要卡: 文件名 · 版本 · 上传者 · 日期 — every field
                  straight off the pcListAssets asset DTO. */}
              <div
                className="flex flex-col gap-1 rounded-[10px] border border-border bg-foreground/[0.02] px-3 py-2.5"
                data-testid="pc-save-conflict-card"
              >
                <span className="truncate text-[13px] font-medium text-foreground" title={conflict.existing.name}>
                  {conflict.existing.name}
                </span>
                <span className="truncate text-[12px] text-muted-foreground">
                  {[
                    t('projectContext.row.version', { version: conflict.existing.currentVersion }),
                    conflict.existing.uploaderDisplayName ?? '—',
                    formatAssetDate(conflict.existing.createdAt),
                  ].join(' · ')}
                </span>
              </div>
              <div className="flex justify-end gap-2">
                <Button
                  type="button"
                  variant="outline"
                  disabled={conflict.busy}
                  ref={conflictCancelRef}
                  onClick={() => controller.resolveConflict('cancel')}
                  data-testid="pc-save-conflict-cancel"
                >
                  {t('common.cancel')}
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  disabled={conflict.busy}
                  onClick={() => controller.resolveConflict('keep-both')}
                  data-testid="pc-save-conflict-keep-both"
                >
                  {t('projectContext.saveToProject.conflict.keepBoth')}
                </Button>
                <Button
                  type="button"
                  disabled={conflict.busy}
                  onClick={() => controller.resolveConflict('replace')}
                  data-testid="pc-save-conflict-replace"
                >
                  {conflict.busy
                    ? (
                        <span className="flex items-center gap-[6px]">
                          <Icons.Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin" aria-hidden="true" />
                          {t('projectContext.upload.submitting')}
                        </span>
                      )
                    : t('projectContext.saveToProject.conflict.replace')}
                </Button>
              </div>
            </div>
          </DialogContent>
        </Dialog>
      )}
    </>
  )
}
