/**
 * POO-450 (U7): the three-option conflict card, rendered in the anchored
 * layer. Two copy variants (interface F):
 * - `remote-update` — the file changed elsewhere (CAS 409 / newer version):
 *   保留我的并合并 / 用新版本 / 看看差别
 * - `assistant-version` — merging assistant changes vs. a newer version:
 *   保留我的并合并 / 用助手的版本 / 两份都留
 * The ACTIONS stay no-ops at the card level; U13/U9 wire them.
 */

import { useTranslation } from 'react-i18next'

export type ThreeOptionVariant = 'remote-update' | 'assistant-version'

export interface ThreeOptionActions {
  /** 保留我的并合并 — both variants. */
  onKeepMineAndMerge?: () => void
  /** 用新版本 (remote-update) / 用助手的版本 (assistant-version). */
  onUseTheirs?: () => void
  /** 看看差别 (remote-update) / 两份都留 (assistant-version). */
  onInspect?: () => void
}

export function ThreeOptionCard({ variant, fileName, actions, className }: {
  variant: ThreeOptionVariant
  /** The file name shown after the remote-update title. */
  fileName?: string
  actions: ThreeOptionActions
  className?: string
}) {
  const { t } = useTranslation()
  const secondaryLabel = variant === 'remote-update'
    ? t('fileEditor.conflict.useNewVersion')
    : t('fileEditor.conflict.useAssistantVersion')
  const tertiaryLabel = variant === 'remote-update'
    ? t('fileEditor.conflict.inspectDiff')
    : t('fileEditor.conflict.keepBoth')
  return (
    <div
      data-file-editor-three-option-card={`variant:${variant}`}
      className={`pointer-events-auto w-[320px] rounded-lg border border-border bg-surface p-3 text-[14px] shadow-minimal ${className ?? ''}`}
    >
      <div className="mb-2 text-foreground-80">
        <span className="font-medium">{t('fileEditor.conflict.remoteUpdateTitle')}</span>
        {fileName ? <span className="ml-1 break-all text-muted-foreground">{fileName}</span> : null}
      </div>
      <div className="flex flex-col gap-1.5">
        <button
          type="button"
          data-file-editor-three-option-primary=""
          onClick={() => actions.onKeepMineAndMerge?.()}
          className="w-full rounded-md border border-border px-3 py-1.5 text-left text-foreground transition-colors hover:bg-surface-hover"
        >
          {t('fileEditor.conflict.keepMineAndMerge')}
        </button>
        <button
          type="button"
          data-file-editor-three-option-secondary=""
          onClick={() => actions.onUseTheirs?.()}
          className="w-full rounded-md border border-border px-3 py-1.5 text-left text-foreground transition-colors hover:bg-surface-hover"
        >
          {secondaryLabel}
        </button>
        <button
          type="button"
          data-file-editor-three-option-tertiary=""
          onClick={() => actions.onInspect?.()}
          className="w-full rounded-md border border-border px-3 py-1.5 text-left text-muted-foreground transition-colors hover:bg-surface-hover hover:text-foreground"
        >
          {tertiaryLabel}
        </button>
      </div>
    </div>
  )
}
