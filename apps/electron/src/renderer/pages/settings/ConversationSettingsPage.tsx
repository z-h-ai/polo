/**
 * ConversationSettingsPage (POO-391 U3) — 「对话」.
 *
 * Input behaviour (send key / spell check / auto-capitalisation — the shared
 * `inputSettingsAtom` triple), what may appear in the conversation
 * (generative-UI inline / canvas / built-in browser), and a collapsed
 * 「高级」 group (rich tool descriptions; the tool-icon table, shown only in
 * the space interface — the pre-space legacy interface keeps its copy in the
 * appearance page). Every control saves immediately and mirrors/rolls back
 * honestly; remote capability gates show admin-disabled features as off +
 * disabled. Loaded lazily via React.lazy from settings-pages.ts (never
 * through the settings index barrel) so the code stays out of the renderer's
 * first-screen closure.
 */

import { useCallback, useEffect, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useAtomValue, useStore } from 'jotai'
import type { TFunction } from 'i18next'
import { toast } from 'sonner'
import { ChevronRight } from 'lucide-react'
import type { ColumnDef } from '@tanstack/react-table'
import { PanelHeader } from '@/components/app-shell/PanelHeader'
import { ScrollArea } from '@/components/ui/scroll-area'
import { EditPopover, EditButton, getEditConfig } from '@/components/ui/EditPopover'
import { isMac } from '@/lib/platform'
import { cn } from '@/lib/utils'
import type { DetailsPageMeta } from '@/lib/navigation-registry'
import type { ToolIconMapping } from '../../../shared/types'
import { committedSpaceKindAtom } from '@/atoms/tab-browser'
import { inputSettingsAtom, type InputSettings } from '@/atoms/app-settings'

import {
  SettingsSection,
  SettingsCard,
  SettingsToggle,
  SettingsRow,
  SettingsSegmentedControl,
} from '@/components/settings'
import { Info_DataTable, SortableHeader } from '@/components/info/Info_DataTable'
import { Info_Badge } from '@/components/info/Info_Badge'

export const meta: DetailsPageMeta = {
  navigator: 'settings',
  slug: 'conversation',
}

// ============================================
// Tool Icons Table — copied verbatim from the appearance page (POO-391 U3
// moved the section here for the space interface; functionality unchanged).
// ============================================

/**
 * Column definitions for the tool icon mappings table.
 * Shows a preview icon, tool name, and the CLI commands that trigger it.
 */
const getToolIconColumns = (t: TFunction): ColumnDef<ToolIconMapping>[] => [
  {
    accessorKey: 'iconDataUrl',
    header: () => <span className="p-1.5 pl-2.5">{t("settings.appearance.iconHeader")}</span>,
    cell: ({ row }) => (
      <div className="p-1.5 pl-2.5">
        <img
          src={row.original.iconDataUrl}
          alt={row.original.displayName}
          className="w-5 h-5 object-contain"
        />
      </div>
    ),
    size: 60,
    enableSorting: false,
  },
  {
    accessorKey: 'displayName',
    header: ({ column }) => <SortableHeader column={column} title={t("settings.appearance.toolHeader")} />,
    cell: ({ row }) => (
      <div className="p-1.5 pl-2.5 font-medium">
        {row.original.displayName}
      </div>
    ),
    size: 150,
  },
  {
    accessorKey: 'commands',
    header: () => <span className="p-1.5 pl-2.5">{t("settings.appearance.commandsHeader")}</span>,
    cell: ({ row }) => (
      <div className="p-1.5 pl-2.5 flex flex-wrap gap-1">
        {row.original.commands.map(cmd => (
          <Info_Badge key={cmd} color="muted" className="font-mono">
            {cmd}
          </Info_Badge>
        ))}
      </div>
    ),
    meta: { fillWidth: true },
    enableSorting: false,
  },
]

/** The 「工具图标」 command → icon mapping table (space interface only). */
function ToolIconsSection({ t }: { t: TFunction }) {
  const toolIconColumns = useMemo(() => getToolIconColumns(t), [t])

  // Tool icon mappings loaded from main process
  const [toolIcons, setToolIcons] = useState<ToolIconMapping[]>([])

  // Resolved path to tool-icons.json (needed for EditPopover and "Edit File" action)
  const [toolIconsJsonPath, setToolIconsJsonPath] = useState<string | null>(null)

  // Load tool icon mappings and resolve the config file path on mount
  useEffect(() => {
    const load = async () => {
      if (!window.electronAPI) return
      // POO-551 review: the two channels fail independently. Mappings ride a
      // local channel and must keep filling the table; the config path is
      // remote-eligible, so a legacy server can reject it (CHANNEL_NOT_FOUND)
      // — a path failure only hides the edit entry, never empties the table.
      try {
        const mappings = await window.electronAPI.getToolIconMappings()
        setToolIcons(mappings)
      } catch (error) {
        console.error('Failed to load tool icon mappings:', error)
      }
      try {
        // POO-551: the real path comes from the backend (follows the config dir).
        setToolIconsJsonPath(await window.electronAPI.getToolIconConfigPath())
      } catch (error) {
        console.warn('Failed to resolve the tool icon config path:', error)
        setToolIconsJsonPath(null)
      }
    }
    load()
  }, [])

  return (
    <div className="border-t border-border px-4 py-3.5">
      <div className="flex items-center justify-between gap-3">
        <div className="min-w-0">
          <div className="text-sm font-medium">{t("settings.appearance.toolIcons")}</div>
          <div className="mt-1 text-xs text-muted-foreground">{t("settings.appearance.toolIconsDesc")}</div>
        </div>
        {toolIconsJsonPath && (
          <EditPopover
            trigger={<EditButton />}
            {...getEditConfig('edit-tool-icons', toolIconsJsonPath)}
            secondaryAction={{
              label: t("settings.appearance.editFile"),
              filePath: toolIconsJsonPath,
            }}
          />
        )}
      </div>
      <div className="mt-3">
        <Info_DataTable
          columns={toolIconColumns}
          data={toolIcons}
          searchable={{ placeholder: t("settings.appearance.searchTools") }}
          maxHeight={480}
          emptyContent={t("settings.appearance.noToolIcons")}
        />
      </div>
    </div>
  )
}

// ============================================
// Remote-disabled toggle wrapper
// ============================================

interface CapabilityToggleProps {
  /** testid suffix, e.g. 'generative-ui-inline' → conversation-toggle-… */
  suffix: string
  /** Marker id for the gated state, e.g. 'inline' → conversation-remote-disabled-… */
  gateId?: string
  label: string
  description: string
  /** The remote-disabled description copy. */
  remoteDisabledText: string
  checked: boolean
  remoteDisabled: boolean
  /** Review-B: the gate query has not answered yet — render disabled (never
   * as「可用且开」) until the real state lands. */
  pendingGate?: boolean
  onCheckedChange: (checked: boolean) => void
}

/** Capability toggle with the admin gate applied: disabled, forced off, and
 * the copy swapped to 「已由管理员关闭」 (marker element only while gated).
 * While the gate query is pending the row is disabled but keeps its own copy. */
function CapabilityToggle({
  suffix,
  gateId,
  label,
  description,
  remoteDisabledText,
  checked,
  remoteDisabled,
  pendingGate = false,
  onCheckedChange,
}: CapabilityToggleProps) {
  const row = (
    <div data-testid={`conversation-toggle-${suffix}`}>
      <SettingsToggle
        label={label}
        description={remoteDisabled ? remoteDisabledText : description}
        checked={remoteDisabled ? false : checked}
        disabled={remoteDisabled || pendingGate}
        onCheckedChange={onCheckedChange}
      />
    </div>
  )
  return remoteDisabled && gateId
    ? <div data-testid={`conversation-remote-disabled-${gateId}`}>{row}</div>
    : row
}

// ============================================
// Main Component
// ============================================

export default function ConversationSettingsPage() {
  const { t } = useTranslation()

  // The space interface hosts this page; the pre-space legacy interface keeps
  // its tool-icon table in the appearance page instead.
  const committedSpaceKind = useAtomValue(committedSpaceKindAtom)
  const inSpace = committedSpaceKind !== null

  // POO-391 U3: the input triple lives in the shared atom — chat surfaces
  // read it reactively, so this page mirrors every write into it (and loads
  // the persisted values once, in case no composer has mounted yet).
  const inputSettings = useAtomValue(inputSettingsAtom)

  // POO-391 真机验收缺陷①: the load/save below must ride the AMBIENT jotai
  // store (the <JotaiProvider> context store) — the production provider
  // creates its own store, so a getDefaultStore() write lands in a different
  // store the UI (useAtomValue readers) never sees. Same discipline as
  // RightSidebarPane / use-browser-pane-events.
  const store = useStore()

  // Capability toggles (persisted via their own channels; defaults match the
  // config defaults until the persisted values land).
  const [browserToolEnabled, setBrowserToolEnabled] = useState(true)
  const [generativeUiInlineEnabled, setGenerativeUiInlineEnabled] = useState(true)
  const [generativeUiCanvasEnabled, setGenerativeUiCanvasEnabled] = useState(true)
  const [richToolDescriptions, setRichToolDescriptions] = useState(true)

  // Remote capability gates (true = the admin disabled that capability).
  const [capabilityGates, setCapabilityGates] = useState<{ inline: boolean; canvas: boolean }>({ inline: false, canvas: false })
  // Review-B: until the gate query answers, the three capability toggles must
  // not present as「可用且开」— they render disabled; the answer re-enables
  // them (a failed query also re-enables: fail open to local control).
  const [capabilityGatesLoaded, setCapabilityGatesLoaded] = useState(false)

  const [advancedOpen, setAdvancedOpen] = useState(false)

  // Load persisted values on mount (input triple → atom; capabilities → local)
  useEffect(() => {
    const load = async () => {
      if (!window.electronAPI) return
      try {
        const [autoCapitalisation, sendMessageKey, spellCheck] = await Promise.all([
          window.electronAPI.getAutoCapitalisation(),
          window.electronAPI.getSendMessageKey(),
          window.electronAPI.getSpellCheck(),
        ])
        store.set(inputSettingsAtom, { autoCapitalisation, sendMessageKey: sendMessageKey ?? 'enter', spellCheck })
      } catch (error) {
        console.error('Failed to load input settings:', error)
      }
      try {
        const [browserToolOn, inlineOn, canvasOn, richDescriptionsOn] = await Promise.all([
          window.electronAPI.getBrowserToolEnabled(),
          window.electronAPI.getGenerativeUiInlineEnabled(),
          window.electronAPI.getGenerativeUiCanvasEnabled(),
          window.electronAPI?.getRichToolDescriptions?.() ?? true,
        ])
        setBrowserToolEnabled(browserToolOn)
        setGenerativeUiInlineEnabled(inlineOn)
        setGenerativeUiCanvasEnabled(canvasOn)
        setRichToolDescriptions(richDescriptionsOn)
      } catch (error) {
        console.error('Failed to load tool settings:', error)
      }
      try {
        setCapabilityGates(await window.electronAPI.getCapabilityGates())
      } catch (error) {
        console.error('Failed to load capability gates:', error)
      } finally {
        setCapabilityGatesLoaded(true)
      }
    }
    load()
    // `store` is the ambient jotai store — stable per provider, so this stays
    // a once-per-mount load.
  }, [store])

  // Optimistic atom write with honest rollback: the control moves at once; a
  // failed write flips it back and toasts. Review-B: the rollback restores
  // ONLY the keys this save touched — a whole-snapshot restore would revert
  // an earlier field that a concurrent later save had already persisted.
  const saveInputSetting = useCallback(async (patch: Partial<InputSettings>, persist: () => Promise<void> | void) => {
    const previous = store.get(inputSettingsAtom)
    const previousTouchedFields = Object.fromEntries(
      (Object.keys(patch) as Array<keyof InputSettings>).map((key) => [key, previous[key]]),
    ) as Partial<InputSettings>
    store.set(inputSettingsAtom, { ...previous, ...patch })
    try {
      await persist()
    } catch (error) {
      console.warn('[ConversationSettingsPage] save failed:', error)
      store.set(inputSettingsAtom, { ...store.get(inputSettingsAtom), ...previousTouchedFields })
      toast.error(t('common.failed'))
    }
  }, [t, store])

  const handleSendKeyChange = useCallback((value: string) => {
    const key = value as InputSettings['sendMessageKey']
    void saveInputSetting({ sendMessageKey: key }, () => window.electronAPI?.setSendMessageKey(key))
  }, [saveInputSetting])

  const handleSpellCheckChange = useCallback((enabled: boolean) => {
    void saveInputSetting({ spellCheck: enabled }, () => window.electronAPI?.setSpellCheck(enabled))
  }, [saveInputSetting])

  const handleAutoCapitalisationChange = useCallback((enabled: boolean) => {
    void saveInputSetting({ autoCapitalisation: enabled }, () => window.electronAPI?.setAutoCapitalisation(enabled))
  }, [saveInputSetting])

  // Capability toggles: optimistic local write, rollback on failure.
  const saveCapability = useCallback(async (
    apply: () => void,
    revert: () => void,
    persist: () => Promise<void> | void,
  ) => {
    apply()
    try {
      await persist()
    } catch (error) {
      console.warn('[ConversationSettingsPage] save failed:', error)
      revert()
      toast.error(t('common.failed'))
    }
  }, [t])

  const handleGenerativeUiInlineChange = useCallback((enabled: boolean) => {
    void saveCapability(
      () => setGenerativeUiInlineEnabled(enabled),
      () => setGenerativeUiInlineEnabled(!enabled),
      () => window.electronAPI?.setGenerativeUiInlineEnabled(enabled),
    )
  }, [saveCapability])

  const handleGenerativeUiCanvasChange = useCallback((enabled: boolean) => {
    void saveCapability(
      () => setGenerativeUiCanvasEnabled(enabled),
      () => setGenerativeUiCanvasEnabled(!enabled),
      () => window.electronAPI?.setGenerativeUiCanvasEnabled(enabled),
    )
  }, [saveCapability])

  const handleBrowserToolChange = useCallback((enabled: boolean) => {
    void saveCapability(
      () => setBrowserToolEnabled(enabled),
      () => setBrowserToolEnabled(!enabled),
      () => window.electronAPI?.setBrowserToolEnabled(enabled),
    )
  }, [saveCapability])

  const handleRichToolDescriptionsChange = useCallback((checked: boolean) => {
    void saveCapability(
      () => setRichToolDescriptions(checked),
      () => setRichToolDescriptions(!checked),
      () => window.electronAPI?.setRichToolDescriptions?.(checked),
    )
  }, [saveCapability])

  const sendKeyOptions = useMemo(() => [
    { value: 'enter' as const, label: t("settings.conversation.sendKeyEnter") },
    { value: 'cmd-enter' as const, label: isMac ? t("settings.conversation.sendKeyCmdEnter") : t("settings.conversation.sendKeyCtrlEnter") },
  ], [t])

  return (
    <div className="h-full flex flex-col">
      <PanelHeader title={t("settings.conversation.title")} />
      <div className="flex-1 min-h-0 mask-fade-y">
        <ScrollArea className="h-full">
          <div className="px-5 py-7 max-w-3xl mx-auto">
            <div className="space-y-8">

              {/* Input — no group description: the section title alone covers
                  it (review-B: the old description was the whole page's copy). */}
              <SettingsSection title={t("settings.conversation.inputSection")}>
                <SettingsCard>
                  <SettingsRow label={t("settings.conversation.sendMessage")}>
                    <div data-testid="conversation-send-key">
                      <SettingsSegmentedControl
                        value={inputSettings.sendMessageKey}
                        onValueChange={handleSendKeyChange}
                        options={sendKeyOptions}
                      />
                    </div>
                  </SettingsRow>
                  <div data-testid="conversation-toggle-spellcheck">
                    <SettingsToggle
                      label={t("settings.conversation.spellCheck")}
                      description={t("settings.conversation.spellCheckDesc")}
                      checked={inputSettings.spellCheck}
                      onCheckedChange={handleSpellCheckChange}
                    />
                  </div>
                  <div data-testid="conversation-toggle-autocapitalize">
                    <SettingsToggle
                      label={t("settings.conversation.autoCapitalisation")}
                      description={t("settings.conversation.autoCapitalisationDesc")}
                      checked={inputSettings.autoCapitalisation}
                      onCheckedChange={handleAutoCapitalisationChange}
                    />
                  </div>
                </SettingsCard>
              </SettingsSection>

              {/* What may appear in the conversation */}
              <SettingsSection title={t("settings.conversation.contentSection")}>
                <SettingsCard>
                  <CapabilityToggle
                    suffix="generative-ui-inline"
                    gateId="inline"
                    label={t("settings.conversation.generativeUiInline")}
                    description={t("settings.conversation.generativeUiInlineDesc")}
                    remoteDisabledText={t("settings.conversation.remoteDisabled")}
                    checked={generativeUiInlineEnabled}
                    remoteDisabled={capabilityGates.inline}
                    pendingGate={!capabilityGatesLoaded}
                    onCheckedChange={handleGenerativeUiInlineChange}
                  />
                  <CapabilityToggle
                    suffix="generative-ui-canvas"
                    gateId="canvas"
                    label={t("settings.conversation.generativeUiCanvas")}
                    description={t("settings.conversation.generativeUiCanvasDesc")}
                    remoteDisabledText={t("settings.conversation.remoteDisabled")}
                    checked={generativeUiCanvasEnabled}
                    remoteDisabled={capabilityGates.canvas}
                    pendingGate={!capabilityGatesLoaded}
                    onCheckedChange={handleGenerativeUiCanvasChange}
                  />
                  <CapabilityToggle
                    suffix="browser"
                    label={t("settings.conversation.browser")}
                    description={t("settings.conversation.browserDesc")}
                    remoteDisabledText={t("settings.conversation.remoteDisabled")}
                    checked={browserToolEnabled}
                    remoteDisabled={false}
                    pendingGate={!capabilityGatesLoaded}
                    onCheckedChange={handleBrowserToolChange}
                  />
                </SettingsCard>
              </SettingsSection>

              {/* Advanced — collapsed by default; the tool-icon table only in
                  the space interface (the legacy interface keeps its copy in
                  the appearance page). */}
              <div className="space-y-2">
                <button
                  type="button"
                  data-testid="conversation-advanced-toggle"
                  aria-expanded={advancedOpen}
                  onClick={() => setAdvancedOpen(value => !value)}
                  className="flex w-full items-center gap-1.5 px-1 py-1.5 text-sm font-medium text-muted-foreground transition-colors hover:text-foreground"
                >
                  <ChevronRight className={cn('h-4 w-4 transition-transform', advancedOpen && 'rotate-90')} />
                  {t("settings.conversation.advancedSection")}
                </button>
                {advancedOpen && (
                  <SettingsCard>
                    <SettingsToggle
                      label={t("settings.tools.richToolDescriptions")}
                      description={t("settings.tools.richToolDescriptionsDesc")}
                      checked={richToolDescriptions}
                      onCheckedChange={handleRichToolDescriptionsChange}
                    />
                    {inSpace && <ToolIconsSection t={t} />}
                  </SettingsCard>
                )}
              </div>

            </div>
          </div>
        </ScrollArea>
      </div>
    </div>
  )
}
