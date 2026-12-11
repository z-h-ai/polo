import * as React from "react"
import { X, Image as ImageIcon } from "lucide-react"
import { useTranslation } from "react-i18next"
import { Spinner, FileTypeIcon, getFileTypeLabel, FolderAttachmentIcon, folderCountLabel } from "@polo-ai/ui"
import { formatBytes } from "@polo-ai/shared/utils/format-bytes"
import { cn } from "@/lib/utils"
import type { FileAttachment } from "../../../shared/types"
import type { StoringAttachmentProgress } from "@/atoms/attachment-store"

// Re-export for backward compatibility
export { FileTypeIcon, getFileTypeLabel }

interface AttachmentPreviewProps {
  attachments: FileAttachment[]
  onRemove: (index: number) => void
  disabled?: boolean
  loadingCount?: number
  /** POO-330 (A4): path-flow stores in flight — percent + thin bar (q5-a). */
  storing?: StoringAttachmentProgress[]
  /** POO-330 (D2): folder stats walks in flight — 「正在统计…」 chip (q4-a-counting). */
  counting?: Array<{ key: string; name: string }>
}

/**
 * AttachmentPreview - ChatGPT-style attachment preview strip
 *
 * Shows attached files as small bubbles above the textarea:
 * - Image thumbnails for image files (48x48px)
 * - Icon + filename for text/PDF/code files
 * - Folder chips (POO-330 D2): folder icon + name + gray「N 个文件 · X MB」
 * - X button on hover to remove
 * - Horizontally scrollable when many files
 * - Loading placeholders while files are being read
 */
export function AttachmentPreview({ attachments, onRemove, disabled, loadingCount = 0, storing, counting }: AttachmentPreviewProps) {
  if (attachments.length === 0 && loadingCount === 0 && (storing?.length ?? 0) === 0 && (counting?.length ?? 0) === 0) return null

  return (
    <div className="flex gap-2 px-4 py-3 border-b border-border/50 overflow-x-auto">
      {attachments.map((attachment, index) => (
        <AttachmentBubble
          key={`${attachment.path}-${index}`}
          attachment={attachment}
          onRemove={() => onRemove(index)}
          disabled={disabled}
        />
      ))}
      {/* POO-330 (D2): a folder whose bounded stats walk is still running —
          folder icon + name + 「正在统计…」 (q4-a-counting). Transient; the
          composer removes it when the describe RPC settles. */}
      {counting?.map(entry => (
        <CountingFolderBubble key={entry.key} name={entry.name} />
      ))}
      {/* POO-330 (A4): path-flow stores in flight — percent + thin bar, gone
          when the store RPC returns. Transient; no remove affordance (the
          send has already consumed the attachment). */}
      {storing?.map(progress => (
        <StoringAttachmentBubble key={progress.progressKey} storing={progress} />
      ))}
      {/* Loading placeholders */}
      {Array.from({ length: loadingCount }).map((_, i) => (
        <LoadingBubble key={`loading-${i}`} />
      ))}
    </div>
  )
}

function LoadingBubble() {
  return (
    <div className="h-16 w-16 rounded-[8px] bg-background shadow-minimal flex items-center justify-center shrink-0">
      <Spinner className="text-muted-foreground" />
    </div>
  )
}

/**
 * POO-330 (D2): the folder chip while its bounded stats walk (describe with
 * includeFolderStats) is in flight — folder icon + name + 「正在统计…」
 * (design q4-a-counting). Same document-bubble layout as the settled chip.
 */
function CountingFolderBubble({ name }: { name: string }) {
  const { t } = useTranslation()
  return (
    <div className="relative group shrink-0 select-none" data-testid="counting-folder">
      <div className="h-16 flex items-center gap-2.5 rounded-[8px] bg-foreground/5 pl-1.5 pr-3">
        <div className="h-12 w-9 rounded-[6px] overflow-hidden bg-background shadow-minimal flex items-center justify-center shrink-0">
          <FolderAttachmentIcon className="h-5 w-5" />
        </div>
        <div className="flex flex-col min-w-0 max-w-[160px]">
          <span className="text-xs font-medium truncate" title={name}>
            {name}
          </span>
          <span className="text-[14px] text-muted-foreground">
            {t('chat.attachmentFolder.counting')}
          </span>
        </div>
      </div>
    </div>
  )
}

/**
 * POO-330 (A4): a path-flow attachment being stream-copied into the session
 * dir at send time — same document-bubble layout as the staged chip, with
 * the type-label row replaced by a thin progress bar + percentage (design
 * q5-a). Existing tokens only (h-1 bar, bg-muted track, bg-accent fill,
 * muted-foreground percent — the GenUICard running-progress pattern).
 */
function StoringAttachmentBubble({ storing }: { storing: StoringAttachmentProgress }) {
  const percent = storing.totalBytes > 0
    ? Math.min(100, Math.floor((storing.copiedBytes / storing.totalBytes) * 100))
    : 0

  return (
    <div
      className="relative group shrink-0 select-none"
      data-testid="storing-attachment"
      data-storing-key={storing.progressKey}
    >
      <div className="h-16 flex items-center gap-2.5 rounded-[8px] bg-foreground/5 pl-1.5 pr-3">
        {/* A4-like preview */}
        <div className="h-12 w-9 rounded-[6px] overflow-hidden bg-background shadow-minimal flex items-center justify-center shrink-0">
          <FileTypeIcon type={storing.type} mimeType={storing.mimeType} className="h-5 w-5" />
        </div>
        {/* Filename + thin progress bar + percent */}
        <div className="flex flex-col min-w-0 max-w-[160px] gap-1.5">
          <span className="text-xs font-medium truncate" title={storing.name}>
            {storing.name}
          </span>
          <div className="flex items-center gap-1.5">
            <div className="h-1 flex-1 rounded-full bg-muted overflow-hidden">
              <div
                className="h-full rounded-full bg-accent transition-all duration-300"
                style={{ width: `${percent}%` }}
              />
            </div>
            <span className="shrink-0 text-[14px] text-muted-foreground tabular-nums">{percent}%</span>
          </div>
        </div>
      </div>
    </div>
  )
}

interface AttachmentBubbleProps {
  attachment: FileAttachment
  onRemove: () => void
  disabled?: boolean
}

function AttachmentBubble({ attachment, onRemove, disabled }: AttachmentBubbleProps) {
  const { t } = useTranslation()
  const isImage = attachment.type === 'image'
  const isFolder = attachment.type === 'folder'
  const hasThumbnail = !!attachment.thumbnailBase64
  const hasImageBase64 = isImage && attachment.base64

  // For images, use full base64; for docs, use Quick Look thumbnail
  const imageSrc = hasImageBase64
    ? `data:${attachment.mimeType};base64,${attachment.base64}`
    : hasThumbnail
      ? `data:image/png;base64,${attachment.thumbnailBase64}`
      : null

  return (
    <div className="relative group shrink-0 select-none">
      {/* Remove button - appears on hover */}
      {!disabled && (
        <button
          onClick={onRemove}
          data-touch-reveal="true"
          className={cn(
            "absolute -top-1.5 -right-1.5 z-10",
            "h-5 w-5 rounded-full",
            "bg-muted-foreground/90 text-background",
            "flex items-center justify-center",
            "opacity-0 group-hover:opacity-100 transition-opacity",
            "hover:bg-muted-foreground"
          )}
        >
          <X className="h-3 w-3" />
        </button>
      )}

      {isFolder ? (
        /* POO-330 (D2) FOLDER: folder icon + name + gray「N 个文件 · X MB」
           (design q4-a). The size uses formatBytes; a walk that hit the 10k
           cap shows the capped「1 万+ 个文件」wording. */
        <div className="h-16 flex items-center gap-2.5 rounded-[8px] bg-foreground/5 pl-1.5 pr-3">
          <div className="h-12 w-9 rounded-[6px] overflow-hidden bg-background shadow-minimal flex items-center justify-center shrink-0">
            <FolderAttachmentIcon className="h-5 w-5" />
          </div>
          <div className="flex flex-col min-w-0 max-w-[160px]">
            <span className="text-xs font-medium line-clamp-2 break-all" title={attachment.name}>
              {attachment.name}
            </span>
            <span className="text-[14px] text-muted-foreground" data-testid="folder-stats-line">
              {attachment.folderStats
                ? `${folderCountLabel(attachment.folderStats, t)} · ${formatBytes(attachment.folderStats.totalBytes)}`
                : t('chat.attachmentFolder.counting')}
            </span>
          </div>
        </div>
      ) : isImage ? (
        /* IMAGE: Square thumbnail only */
        <div className="h-16 w-16 rounded-[8px] overflow-hidden bg-background shadow-minimal">
          {imageSrc ? (
            <img src={imageSrc} alt={attachment.name} className="h-full w-full object-cover" />
          ) : (
            <div className="h-full w-full flex items-center justify-center">
              <ImageIcon className="h-5 w-5 text-muted-foreground" />
            </div>
          )}
        </div>
      ) : (
        /* DOCUMENT: Bubble with thumbnail/icon + 2-line text */
        <div className="h-16 flex items-center gap-2.5 rounded-[8px] bg-foreground/5 pl-1.5 pr-3">
          {/* A4-like preview */}
          <div className="h-12 w-9 rounded-[6px] overflow-hidden bg-background shadow-minimal flex items-center justify-center shrink-0">
            {hasThumbnail ? (
              <img
                src={`data:image/png;base64,${attachment.thumbnailBase64}`}
                alt={attachment.name}
                className="h-full w-full object-cover object-top"
              />
            ) : (
              <FileTypeIcon type={attachment.type} mimeType={attachment.mimeType} className="h-5 w-5" />
            )}
          </div>
          {/* 2-line filename + type */}
          <div className="flex flex-col min-w-0 max-w-[120px]">
            <span className="text-xs font-medium line-clamp-2 break-all" title={attachment.name}>
              {attachment.name}
            </span>
            <span className="text-[14px] text-muted-foreground">
              {getFileTypeLabel(attachment.type, attachment.mimeType, attachment.name)}
            </span>
          </div>
        </div>
      )}
    </div>
  )
}
