/**
 * POO-450 (U7): reference chips for file selections, mirroring
 * ElementReferenceChips' two modes —
 * - draft (composer/mini input): removable chips; deleting drops only the
 *   reference and keeps the typed text;
 * - message (under a sent user message): read-only chips with a tooltip.
 */

import { useTranslation } from 'react-i18next'
import { FileText, X } from 'lucide-react'
import type { FileSelectionReference } from '@polo-ai/shared/protocol'

/** One-line chip label: `<fileName> · <snippet>`, truncated by the chip box. */
export function fileSelectionReferenceChipLabel(reference: FileSelectionReference): string {
  const snippet = reference.text.replace(/\s+/g, ' ').trim()
  return snippet ? `${reference.fileName} · ${snippet}` : reference.fileName
}

export function FileSelectionReferenceChips({ references, mode, onRemove }: {
  references: FileSelectionReference[]
  mode: 'draft' | 'message'
  onRemove?: (id: string) => void
}) {
  const { t } = useTranslation()
  if (references.length === 0) return null
  return (
    <div
      className="mt-1 flex flex-wrap items-center gap-1.5"
      data-testid={mode === 'draft' ? 'file-selection-draft-chips' : 'file-reference-chips'}
    >
      {references.map((reference) => (
        <span
          key={reference.id}
          className="inline-flex max-w-[280px] items-center gap-1 rounded-full border border-border bg-surface px-2 py-0.5 text-[14px] text-foreground-70 shadow-minimal"
        >
          <span
            title={`${reference.fileName}\n${reference.filePath}`}
            className="inline-flex min-w-0 items-center gap-1 text-left"
          >
            <FileText className="h-3 w-3 shrink-0 text-accent" aria-hidden="true" />
            <span className="truncate">{fileSelectionReferenceChipLabel(reference)}</span>
          </span>
          {mode === 'draft' && onRemove && (
            <button
              type="button"
              aria-label={t('fileEditor.reference.remove')}
              data-testid={`file-selection-draft-chip-remove-${reference.id}`}
              onClick={() => onRemove(reference.id)}
              className="shrink-0 rounded-full text-muted-foreground transition-colors hover:text-foreground"
            >
              <X className="h-3 w-3" aria-hidden="true" />
            </button>
          )}
        </span>
      ))}
    </div>
  )
}
