import * as React from 'react'
import { BrowserActionPermissionRequest } from './BrowserActionPermissionRequest'
import { useTranslation } from 'react-i18next'
import { ShieldAlert, Check, X, RefreshCw } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'
import { useOptionalAppShellContext } from '@/context/AppShellContext'
import type { PermissionRequest as PermissionRequestType } from '../../../../../shared/types'
import type { PermissionGrantTarget } from '@polo-ai/core/types'
import type { PermissionResponse } from './types'

interface PermissionRequestProps {
  request: PermissionRequestType
  onResponse: (response: PermissionResponse) => void
  /** When true, removes container styling (shadow, rounded) - used when wrapped by InputContainer */
  unstyled?: boolean
}

/**
 * PermissionRequest - Self-contained structured input for permission approval
 *
 * Card shapes (POO-425, spec rule 03):
 * - browser_action → BrowserActionPermissionRequest (unchanged)
 * - computer_search / catastrophic_command → 「允许一次 / 不允许」 only,
 *   never autofocus, never rememberable
 * - request.grant → 「允许一次」+ optional 「这次对话都允许」/「以后都不再问」
 *   + 「不允许」; the project answer carries `options.persistent`. A bash
 *   card with a grant speaks the localized `subject.bash` sentence; subjects
 *   with `parentDir` (shared parent roots) use the dedicated parent phrasing;
 *   subjects with `access` (write/delete/move call) use the neutral access
 *   phrasing, and `withProject` the combined app + other-project sentence
 *   (parentDir/access are ignored there)
 * - legacy requests (no grant, no subject) → the existing three-button path
 *   with the original copy keys
 */
export function PermissionRequest(props: PermissionRequestProps) {
  if (props.request.type === 'browser_action') return <BrowserActionPermissionRequest request={props.request} onResponse={props.onResponse} unstyled={props.unstyled}/>
  return <PermissionApprovalCard {...props} />
}

/** True when focus currently sits in a text field the user may be typing in. */
function isEditableElement(element: Element): boolean {
  if (!(element instanceof HTMLElement)) return false
  const tag = element.tagName
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || element.isContentEditable
}

/**
 * POO-425 review M5: the pipeline pins `subject.app` to one display language,
 * so the card resolves the app name in the UI language from `subject.appId`
 * through the `chat.permission.appName.*` locale keys instead. IDs absent
 * from this table fall back to `subject.app`. Keys are string literals so
 * the repo's i18n static checks see every referenced key.
 */
const APP_NAME_KEYS: Record<string, string> = {
  containers: 'chat.permission.appName.containers',
  groupContainers: 'chat.permission.appName.groupContainers',
  cloudStorage: 'chat.permission.appName.cloudStorage',
  icloud: 'chat.permission.appName.icloud',
  mail: 'chat.permission.appName.mail',
  messages: 'chat.permission.appName.messages',
  safari: 'chat.permission.appName.safari',
  cookies: 'chat.permission.appName.cookies',
  keychains: 'chat.permission.appName.keychains',
  calendars: 'chat.permission.appName.calendars',
  appSupport: 'chat.permission.appName.appSupport',
  wecom: 'chat.permission.appName.wecom',
  dingtalk: 'chat.permission.appName.dingtalk',
  wechat: 'chat.permission.appName.wechat',
  qq: 'chat.permission.appName.qq',
  chrome: 'chat.permission.appName.chrome',
  edge: 'chat.permission.appName.edge',
  firefox: 'chat.permission.appName.firefox',
  thunderbird: 'chat.permission.appName.thunderbird',
  outlook: 'chat.permission.appName.outlook',
  winCredentials: 'chat.permission.appName.winCredentials',
  winVault: 'chat.permission.appName.winVault',
  chromium: 'chat.permission.appName.chromium',
  evolution: 'chat.permission.appName.evolution',
  notes: 'chat.permission.appName.notes',
  photos: 'chat.permission.appName.photos',
}

/** App name in the UI language: `appId` → locale key, otherwise the pipeline-provided name. */
function appFolderName(app: { app: string; appId?: string }, translate: ReturnType<typeof useTranslation>['t']) {
  const key = app.appId === undefined ? undefined : APP_NAME_KEYS[app.appId]
  return key === undefined ? app.app : translate(key)
}

/**
 * What 「以后都不再问」 would remember, phrased for the card's confirmation
 * line (spec rule 04). The key follows `grant.projectTarget.kind`.
 * `resolvedApp` overrides the app_folder target's pinned app name with the
 * subject-resolved UI-language name (review M5).
 */
function grantTargetText(target: PermissionGrantTarget, translate: ReturnType<typeof useTranslation>['t'], resolvedApp?: string) {
  switch (target.kind) {
    case 'app_folder': return translate('chat.permission.target.appFolder', { app: resolvedApp ?? target.app })
    case 'project': return translate('chat.permission.target.project', { name: target.name })
    case 'file': return translate('chat.permission.target.file', { path: target.path })
    case 'command_prefix': return translate('chat.permission.target.commandPrefix', { command: target.command })
    case 'command_exact': return translate('chat.permission.target.commandExact', { command: target.command })
    case 'mcp_tool': return translate('chat.permission.target.mcpTool', { tool: target.tool })
  }
}

function PermissionApprovalCard({ request, onResponse, unstyled = false }: PermissionRequestProps) {
  const { t } = useTranslation()
  const appShellContext = useOptionalAppShellContext()
  // POO-425 focus safety: same panel-focus gate as InputContainer — a split
  // pane that is not the focused panel never grabs focus for its buttons.
  const isFocusedPanel = appShellContext?.isFocusedPanel ?? true
  const allowButtonRef = React.useRef<HTMLButtonElement>(null)

  // POO-179: read-only presentation metadata from the request origin. Only a
  // strict `true` may show the legacy session-remember action — missing,
  // unknown or false origins (Pi, legacy servers, dangerous/no-domain
  // commands, mismatched legacy targets) hide it without any placeholder or
  // extra copy.
  const canRememberForSession = request.canRememberForSession === true

  // POO-365: folder access cards swap the description and the session-remember
  // tip for folder-specific copy; structure, buttons and the command preview
  // (which carries the actual command for this type) stay unchanged.
  const isFolderAccess = request.type === 'local_folder_access'

  // POO-425 card shapes. computer_search / catastrophic_command never offer a
  // remember action; grant-driven cards offer exactly the levels their origin
  // marked strict-true. Subject without grant (old server on a mixed version
  // matrix) still renders the plain-language card but only ask-once actions.
  const isAskOnceOnlyCard = request.type === 'computer_search' || request.type === 'catastrophic_command'
  const grant = request.grant
  const showSessionButton = grant?.session === true
  const showProjectButton = grant?.project === true
  const isLegacyCard = !isAskOnceOnlyCard && !grant && !request.subject

  const handleAllowOnce = () => {
    onResponse({ type: 'permission', allowed: true, alwaysAllow: false })
  }

  const handleAllowSession = () => {
    onResponse({ type: 'permission', allowed: true, alwaysAllow: true })
  }

  const handleAllowProject = () => {
    onResponse({ type: 'permission', allowed: true, alwaysAllow: true, options: { persistent: true } })
  }

  const handleDeny = () => {
    onResponse({ type: 'permission', allowed: false, alwaysAllow: false })
  }

  // POO-425 focus safety: the card must not steal focus from a text field the
  // user is typing in, and split panes that are not focused never autofocus.
  // computer_search / catastrophic_command cards never autofocus at all — a
  // stray Enter while typing must never approve them. Decided once at mount;
  // later panel-focus flips never move focus.
  const wantsAutoFocusOnMount = isFocusedPanel && !isAskOnceOnlyCard
  const autoFocusDecisionRef = React.useRef(wantsAutoFocusOnMount)
  React.useEffect(() => {
    if (!autoFocusDecisionRef.current) return
    const active = document.activeElement
    if (active !== null && isEditableElement(active)) return
    allowButtonRef.current?.focus()
  }, [])

  // Enter equals 「允许一次」 only when the CARD itself is focused — the user
  // clicked the card body or Tabbed to it. A focused button handles Enter
  // natively; focus anywhere else is left untouched.
  const handleCardKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== 'Enter') return
    if (event.target !== event.currentTarget) return
    event.preventDefault()
    handleAllowOnce()
  }

  // POO-425 card face. Subject / search cards speak plain language (rule 03:
  // no raw paths in the main sentence); the catastrophic card must show the
  // FULL command. Legacy cards keep their copy keys untouched.
  const isCatastrophicCard = request.type === 'catastrophic_command'
  const subject = request.subject
  const mainSentence = isCatastrophicCard
    ? t('chat.permission.subject.catastrophic')
    : request.type === 'computer_search'
      ? t('chat.permission.subject.computerSearch')
      // POO-425 fix-polish: a new-server bash card (grant present) speaks the
      // localized plain sentence instead of the backend-assembled English
      // `description`; the command itself stays in the preview below. Legacy
      // bash cards (no grant) keep `description` (AUF-17 compatibility).
      : request.type === 'bash' && grant
        ? t('chat.permission.subject.bash')
        : subject
          ? (subject.kind === 'app_folder' && typeof subject.withProject === 'string' && subject.withProject
            // POO-425 fix-r3-ui: the card names app data AND another project's
            // files together; it only offers the session-level memory, so the
            // parentDir / access variants never apply to this combined sentence.
            ? t('chat.permission.subject.appFolderAndProject', { app: appFolderName(subject, t), project: subject.withProject })
            : subject.access === true
              // POO-425 fix-r3-ui: `access` marks a write/delete/move call — the
              // neutral 「访问」 phrasing replaces the read claim, and it has no
              // parentDir variant (parent roots stay read-only phrasings).
              ? (subject.kind === 'app_folder'
                ? t('chat.permission.subject.appFolderAccess', { app: appFolderName(subject, t) })
                : t('chat.permission.subject.otherProjectAccess', { project: subject.project }))
              : (subject.parentDir === true
                // POO-425 fix-polish: the grant root is a SHARED parent directory
                // (app-data catalogs, the project-files root, a space directory) —
                // the regular sentence misdescribed it as ONE app / ONE other
                // project, so parent roots get their own phrasing.
                ? (subject.kind === 'app_folder'
                  ? t('chat.permission.subject.appFolderParent', { app: appFolderName(subject, t) })
                  : t('chat.permission.subject.otherProjectParent', { name: subject.project }))
                : (subject.kind === 'app_folder'
                  ? t('chat.permission.subject.appFolder', { app: appFolderName(subject, t) })
                  : t('chat.permission.subject.otherProject', { project: subject.project }))))
          : null
  const legacyDescriptionText = isFolderAccess
    ? t('chat.permission.folderAccess', { folders: request.folderPaths?.join('、') ?? '' })
    : request.description
  // POO-425 review M3: location cards show the command preview too whenever
  // the pipeline carries one (file-tool triggers send no command) — a
  // deleting/moving call must be visible, while the plain-language main
  // sentence stays free of raw paths (rule 03). Every other card keeps the
  // preview as before (legacy behaviour, and the catastrophic command itself).
  const showCommandPreview = Boolean(request.command)
  const projectTarget = grant?.project === true ? grant?.projectTarget : undefined

  return (
    <div
      tabIndex={0}
      onKeyDown={handleCardKeyDown}
      className={cn(
        'overflow-hidden h-full flex flex-col bg-info/5',
        unstyled
          ? 'border-0'
          : 'border border-info/30 rounded-[8px] shadow-middle'
      )}
      data-tutorial="permission-banner"
    >
      {/* Content - grows to fill available space and scrolls before actions disappear */}
      <div className="p-4 space-y-3 flex-1 min-h-0 flex flex-col overflow-y-auto">
        <div className="space-y-2 pb-1">
          <div className="flex items-center gap-1.5 text-sm font-medium text-foreground">
            <ShieldAlert className="h-3.5 w-3.5 text-info" />
            <span>{t('chat.permissionRequired')}</span>
          </div>
          {mainSentence === null ? (
            // Legacy card: tool line and description share one block, as before.
            <div className="text-xs leading-[18px] text-muted-foreground">
              <span className="font-medium text-foreground">{t('table.tool')}:</span> {request.toolName}
              <br />
              {legacyDescriptionText}
            </div>
          ) : (
            // POO-425 card face: tool line, then the plain-language main
            // sentence in its own block (no raw paths), plus the
            // cannot-be-undone hint on the catastrophic card.
            <>
              <div className="text-xs leading-[18px] text-muted-foreground">
                <span className="font-medium text-foreground">{t('table.tool')}:</span> {request.toolName}
              </div>
              <div className="text-xs leading-[18px] text-foreground">{mainSentence}</div>
              {isCatastrophicCard && (
                <div className="text-xs leading-[18px] text-muted-foreground">
                  {t('chat.permission.subject.catastrophicHint')}
                </div>
              )}
            </>
          )}
        </div>

        {/* Command preview */}
        {showCommandPreview && (
          <div className="bg-foreground/5 rounded-md p-3 font-mono text-xs text-foreground/90 whitespace-pre-wrap break-all max-h-24 overflow-y-auto">
            {request.command}
          </div>
        )}
      </div>

      {/* Action buttons */}
      <div className="shrink-0 flex flex-wrap items-center gap-2 px-3 py-2 border-t border-border/50">
        <Button
          ref={allowButtonRef}
          size="sm"
          variant="default"
          className="h-7 gap-1.5"
          onClick={handleAllowOnce}
          data-tutorial="permission-allow-button"
        >
          <Check className="h-3.5 w-3.5" />
          {isLegacyCard ? t('chat.permission.allow') : t('chat.permission.allowOnce')}
        </Button>
        {(showSessionButton || (isLegacyCard && canRememberForSession)) && (
          <Button
            size="sm"
            variant="ghost"
            className="h-7 gap-1.5 border border-foreground/10 hover:bg-foreground/5 active:bg-foreground/10"
            onClick={handleAllowSession}
          >
            <RefreshCw className="h-3.5 w-3.5" />
            {showSessionButton ? t('chat.permission.allowSession') : t('chat.permission.alwaysAllow')}
          </Button>
        )}
        {showProjectButton && (
          <Button
            size="sm"
            variant="ghost"
            className="h-7 gap-1.5 border border-foreground/10 hover:bg-foreground/5 active:bg-foreground/10"
            onClick={handleAllowProject}
          >
            <RefreshCw className="h-3.5 w-3.5" />
            {t('chat.permission.allowProject')}
          </Button>
        )}
        <Button
          size="sm"
          variant="ghost"
          className="h-7 gap-1.5 text-destructive hover:text-destructive border border-dashed border-destructive/50 hover:bg-destructive/10 hover:border-destructive/70 active:bg-destructive/20"
          onClick={handleDeny}
        >
          <X className="h-3.5 w-3.5" />
          {isLegacyCard ? t('chat.permission.deny') : t('chat.permission.denyOnce')}
        </Button>

        {/* Tip text */}
        {isLegacyCard && canRememberForSession && (
          <span className="min-w-0 flex-1 basis-full text-[14px] text-muted-foreground sm:basis-auto sm:text-right">
            {isFolderAccess
              ? t('chat.permission.rememberFolderForSession')
              : t('chat.permission.rememberForSession', { action: t('chat.permission.alwaysAllow') })}
          </span>
        )}

        {/* POO-425: what the project level would remember (spec rule 04) */}
        {showProjectButton && projectTarget && (
          <span className="min-w-0 basis-full text-[14px] text-muted-foreground">
            {t('chat.permission.rememberProjectTarget', {
              target: grantTargetText(
                projectTarget,
                t,
                subject?.kind === 'app_folder' ? appFolderName(subject, t) : undefined,
              ),
            })}
          </span>
        )}
      </div>
    </div>
  )
}
