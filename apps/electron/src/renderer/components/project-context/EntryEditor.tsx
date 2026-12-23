import * as React from 'react'
import { useTranslation } from 'react-i18next'
import { Check, ChevronDown, CircleSlash, FileText, MessagesSquare, Plug } from 'lucide-react'
import { toast } from 'sonner'
import type { PcAssetDto, PcEntryDto, PcEntrySource } from '@polo-ai/shared/protocol'
import { PC_ENTRY_BODY_MAX_CHARS, PC_ENTRY_TITLE_MAX_CHARS, PC_LIST_LIMIT_MAX } from '@polo-ai/shared/protocol'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Textarea } from '@/components/ui/textarea'
import {
  DropdownMenu,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import {
  StyledDropdownMenuContent,
  StyledDropdownMenuItem,
  StyledDropdownMenuSeparator,
} from '@/components/ui/styled-dropdown'
import { readRpcErrorCode } from '../../../shared/rpc-error-bridge'
import { RelatedEntriesBox } from './RelatedEntriesBox'
import { factsErrorKey, type PcScope } from './useProjectFacts'

/**
 * POO-261 D13/Spec 规则 15/16: the create-and-edit entry editor — title
 * (≤200, counted), body (≤10000, the count shows near the ceiling), source
 * (none / a project file picked from the CURRENT asset list; a conversation
 * source carried over from distill is preserved but not hand-pickable) and
 * save. Every write carries `expectedRevision` (CAS) — a 409 shows
 * 「这条被别人改过，请刷新后再改」 with a refresh exit, never a silent
 * overwrite. The 相关条目 box is permanently resident below the fields
 * (Spec 规则 06) and never blocks saving.
 */

/** When the body counter appears (接近上限显示计数). */
const PC_BODY_COUNT_NEAR_MAX = PC_ENTRY_BODY_MAX_CHARS - 1_000

export interface EntryEditorProps {
  scope: PcScope
  /** Non-null edits that entry; null creates a new one. */
  entry: PcEntryDto | null
  onSaved: (entry: PcEntryDto) => void
  onCancel: () => void
  /**
   * POO-358 review round 4 (缺陷 1+2): classifies THIS editor's own save
   * failure. The CREATE path never rode the detail panel's write wrapper,
   * so a `pc_forbidden` here answered the generic facts copy and never
   * converged the capability face. Same contract as
   * FactDetailPanel.onWriteForbidden: the host invalidates the shared store
   * and AWAITS the refreshed answer — the precise policy copy key when the
   * new verdict says member+!canShare on a writable space, else the caller's
   * shared table copy. Absent → the shared facts table.
   */
  onWriteForbidden?: (error: unknown) => Promise<string>
}

interface AssetFilesState {
  status: 'unloaded' | 'loading' | 'ready' | 'failed'
  files: PcAssetDto[]
}

export function EntryEditor({ scope, entry, onSaved, onCancel, onWriteForbidden }: EntryEditorProps) {
  const { t } = useTranslation()
  const editing = entry !== null

  const [title, setTitle] = React.useState(entry?.title ?? '')
  const [body, setBody] = React.useState(entry?.body ?? '')
  // The wire source value, held verbatim so a carried-over session source is
  // preserved unless the user actively replaces it (whole-replacement edit).
  const [source, setSource] = React.useState<PcEntrySource>(entry?.source ?? null)
  const [assetFiles, setAssetFiles] = React.useState<AssetFilesState>({ status: 'unloaded', files: [] })
  const [saving, setSaving] = React.useState(false)
  const [errorKey, setErrorKey] = React.useState<string | null>(null)
  const [conflict, setConflict] = React.useState(false)

  const trimmedTitle = title.trim()
  const trimmedBody = body.trim()
  const canSave = trimmedTitle.length > 0 && trimmedBody.length > 0 && !saving

  /** The picker's file list: loaded on mount (the trigger names a picked
   * asset even before the menu opens) and retried on each menu open. */
  const loadAssetFiles = React.useCallback(() => {
    setAssetFiles((prev) => {
      if (prev.status === 'loading' || prev.status === 'ready') return prev
      return { ...prev, status: 'loading' }
    })
    window.electronAPI.pcListAssets({
      workspaceId: scope.workspaceId,
      productSpaceId: scope.productSpaceId,
      projectId: scope.projectId,
      view: 'active',
      limit: PC_LIST_LIMIT_MAX,
    }).then((response) => {
      setAssetFiles({ status: 'ready', files: response.assets })
    }).catch(() => {
      // The picker degrades to the none-option; reopening retries.
      setAssetFiles((prev) => ({ ...prev, status: 'failed' }))
    })
  }, [scope.workspaceId, scope.productSpaceId, scope.projectId])

  React.useEffect(() => {
    loadAssetFiles()
  }, [loadAssetFiles])

  const pickSource = (asset: PcAssetDto | null) => {
    setSource(asset === null ? null : { kind: 'asset', assetId: asset.id, version: asset.current.version })
  }

  const refreshAfterConflict = async () => {
    if (!entry) return
    setErrorKey(null)
    try {
      const response = await window.electronAPI.pcGetEntry({
        workspaceId: scope.workspaceId,
        productSpaceId: scope.productSpaceId,
        projectId: scope.projectId,
        entryId: entry.id,
      })
      // 请刷新后再改: the server state becomes the editing baseline — local
      // edits are discarded so the next save starts from the current
      // revision instead of racing it again.
      setTitle(response.entry.title)
      setBody(response.entry.body)
      setSource(response.entry.source)
      setConflict(false)
    } catch (error) {
      setErrorKey(factsErrorKey(error))
    }
  }

  const handleSave = () => {
    if (!canSave) return
    setSaving(true)
    setErrorKey(null)
    setConflict(false)
    const sourceInput: PcEntrySource = source
    const write = editing
      ? window.electronAPI.pcUpdateEntry({
        workspaceId: scope.workspaceId,
        productSpaceId: scope.productSpaceId,
        projectId: scope.projectId,
        entryId: entry.id,
        input: {
          expectedRevision: entry.revision,
          title: trimmedTitle,
          body: trimmedBody,
          source: sourceInput,
        },
      })
      : window.electronAPI.pcCreateEntry({
        workspaceId: scope.workspaceId,
        productSpaceId: scope.productSpaceId,
        projectId: scope.projectId,
        input: {
          title: trimmedTitle,
          body: trimmedBody,
          source: sourceInput,
        },
      })
    write.then((response) => {
      toast.success(t('projectContext.toast.entrySaved'))
      onSaved(response.entry)
    }).catch(async (error: unknown) => {
      if (readRpcErrorCode(error) === 'pc_revision_conflict') {
        setConflict(true)
      } else {
        // POO-358 review round 4 (缺陷 1+2): a `pc_forbidden` save awaits
        // the REFRESHED capability answer (the host classifier also
        // invalidates, so the page behind flips read-only via the store's
        // write-through) and shows the judged copy — the precise policy key
        // only for member+!canShare on a writable space; everything else
        // keeps the shared facts table.
        setErrorKey(onWriteForbidden ? await onWriteForbidden(error) : factsErrorKey(error))
      }
    }).finally(() => {
      setSaving(false)
    })
  }

  const sourceLabel = source === null
    ? t('projectContext.entry.sourceEmpty')
    : source.kind === 'session'
      ? t('projectContext.entry.sourceFromSession', { title: source.title ?? '' })
      : source.kind === 'connector'
        // POO-486: connector placeholders carry their provenance in `note`.
        ? (source.note?.trim() ? source.note.trim() : t('projectContext.entry.sourceFromConnector'))
        : (assetFiles.files.find((file) => file.id === source.assetId)?.name
          ?? t('projectContext.entry.sourceFromFile', { name: `#${source.assetId.slice(0, 8)}` }))

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3" data-testid="pc-entry-editor" data-mode={editing ? 'edit' : 'create'}>
      <h3 className="m-0 text-[14px] font-medium text-foreground" data-testid="pc-entry-editor-heading">
        {editing ? t('projectContext.entry.edit') : t('projectContext.facts.newEntry')}
      </h3>

      <div>
        <div className="flex items-baseline justify-between gap-2">
          <label htmlFor="pc-entry-title-input" className="text-[12px] text-muted-foreground">
            {t('projectContext.entry.titlePlaceholder')}
          </label>
          <span className="text-[11px] tabular-nums text-muted-foreground" data-testid="pc-entry-title-count">
            {t('projectContext.entry.charCount', { count: title.length, max: PC_ENTRY_TITLE_MAX_CHARS })}
          </span>
        </div>
        <Input
          id="pc-entry-title-input"
          value={title}
          maxLength={PC_ENTRY_TITLE_MAX_CHARS}
          onChange={(event) => setTitle(event.target.value)}
          placeholder={t('projectContext.entry.titlePlaceholder')}
          className="mt-1 h-8 text-[13px]"
          data-testid="pc-entry-title-input"
        />
      </div>

      <div className="flex min-h-0 flex-col">
        <div className="flex items-baseline justify-between gap-2">
          <label htmlFor="pc-entry-body-input" className="text-[12px] text-muted-foreground">
            {t('projectContext.entry.bodyLabel')}
          </label>
          {body.length >= PC_BODY_COUNT_NEAR_MAX && (
            <span className="text-[11px] tabular-nums text-muted-foreground" data-testid="pc-entry-body-count">
              {t('projectContext.entry.charCount', { count: body.length, max: PC_ENTRY_BODY_MAX_CHARS })}
            </span>
          )}
        </div>
        <Textarea
          id="pc-entry-body-input"
          value={body}
          maxLength={PC_ENTRY_BODY_MAX_CHARS}
          onChange={(event) => setBody(event.target.value)}
          placeholder={t('projectContext.entry.bodyPlaceholder')}
          className="mt-1 min-h-[120px] text-[13px]"
          data-testid="pc-entry-body-input"
        />
      </div>

      <div>
        <p className="m-0 text-[12px] text-muted-foreground">{t('projectContext.entry.sourceLabel')}</p>
        <DropdownMenu onOpenChange={(open) => { if (open) loadAssetFiles() }}>
          <DropdownMenuTrigger asChild>
            <Button
              variant="outline"
              className="mt-1 h-8 w-full justify-between gap-2 px-2.5 text-[12px] font-normal"
              data-testid="pc-entry-source-trigger"
            >
              <span className="min-w-0 truncate">{sourceLabel}</span>
              <ChevronDown className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
            </Button>
          </DropdownMenuTrigger>
          <StyledDropdownMenuContent align="start" sideOffset={6} className="max-h-[240px] overflow-y-auto">
            <StyledDropdownMenuItem
              onClick={() => pickSource(null)}
              data-testid="pc-entry-source-none"
            >
              <CircleSlash className="h-3.5 w-3.5" />
              <span className="flex-1">{t('projectContext.entry.sourceEmpty')}</span>
              {source === null && <Check className="h-3.5 w-3.5 text-accent" />}
            </StyledDropdownMenuItem>
            {/* A carried-over conversation source is preserved as-is — shown
                selected but not re-pickable (no conversation picker here). */}
            {source?.kind === 'session' && (
              <StyledDropdownMenuItem disabled data-testid="pc-entry-source-session">
                <MessagesSquare className="h-3.5 w-3.5" />
                <span className="flex-1">{t('projectContext.entry.sourceFromSession', { title: source.title ?? '' })}</span>
                <Check className="h-3.5 w-3.5 text-accent" />
              </StyledDropdownMenuItem>
            )}
            {/* POO-486: a connector placeholder source is preserved the same
                way — shown, never re-pickable (the connector owns it). */}
            {source?.kind === 'connector' && (
              <StyledDropdownMenuItem disabled data-testid="pc-entry-source-connector">
                <Plug className="h-3.5 w-3.5" />
                <span className="flex-1">{source.note?.trim() ? source.note.trim() : t('projectContext.entry.sourceFromConnector')}</span>
                <Check className="h-3.5 w-3.5 text-accent" />
              </StyledDropdownMenuItem>
            )}
            {assetFiles.files.length > 0 && <StyledDropdownMenuSeparator />}
            {assetFiles.status === 'loading' && (
              <StyledDropdownMenuItem disabled data-testid="pc-entry-source-loading">
                <span className="flex-1">{t('projectContext.facts.loading')}</span>
              </StyledDropdownMenuItem>
            )}
            {assetFiles.files.map((file) => (
              <StyledDropdownMenuItem
                key={file.id}
                onClick={() => pickSource(file)}
                data-testid={`pc-entry-source-asset-${file.id}`}
              >
                <FileText className="h-3.5 w-3.5" />
                <span className="flex-1 truncate">{file.name}</span>
                {source?.kind === 'asset' && source.assetId === file.id && (
                  <Check className="h-3.5 w-3.5 text-accent" />
                )}
              </StyledDropdownMenuItem>
            ))}
          </StyledDropdownMenuContent>
        </DropdownMenu>
      </div>

      {conflict && (
        <div
          className="flex flex-wrap items-center gap-2 rounded-xl border border-destructive/25 bg-destructive/10 px-3 py-2 text-[12px] text-destructive"
          role="alert"
          data-testid="pc-entry-conflict"
        >
          <span className="flex-1">{t('projectContext.errors.entryRevisionConflict')}</span>
          <Button
            variant="ghost"
            className="h-6 px-2 text-[12px] text-destructive"
            onClick={() => void refreshAfterConflict()}
            data-testid="pc-entry-conflict-refresh"
          >
            {t('projectContext.trash.refresh')}
          </Button>
        </div>
      )}
      {!conflict && errorKey && (
        <p className="m-0 rounded-xl border border-destructive/25 bg-destructive/10 px-3 py-2 text-[12px] text-destructive" role="alert" data-testid="pc-entry-error">
          {t(errorKey)}
        </p>
      )}

      {/* Spec 规则 06: the related-entries precheck is ALWAYS resident below
          the fields and never gates the save. */}
      <RelatedEntriesBox
        scope={scope}
        title={trimmedTitle}
        body={trimmedBody}
        excludeEntryId={editing ? entry.id : undefined}
      />

      <div className="flex items-center justify-end gap-2 pb-1">
        <Button
          variant="outline"
          className="h-8 px-3 text-[12px]"
          onClick={onCancel}
          disabled={saving}
          data-testid="pc-entry-cancel"
        >
          {t('projectContext.entry.cancel')}
        </Button>
        <Button
          className="h-8 px-3 text-[12px]"
          onClick={handleSave}
          disabled={!canSave}
          data-testid="pc-entry-save"
        >
          {t('projectContext.entry.save')}
        </Button>
      </div>
    </div>
  )
}
