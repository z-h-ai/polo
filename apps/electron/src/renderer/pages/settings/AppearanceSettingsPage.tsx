/**
 * AppearanceSettingsPage
 *
 * Visual customization settings (Polo scope): language, theme mode, color
 * theme, font, and the persisted interface size (POO-391 U4).
 *
 * POO-391 U4: the "Workspace theme" and "Tool icons" sections remain ONLY in
 * the pre-space legacy interface (`committedSpaceKindAtom === null`); the
 * tool-icon table moves to the conversation page for the space interface
 * (U3 reuses this code). The connection-icons toggle is gone entirely.
 */

import { useState, useEffect, useMemo, useCallback } from 'react'
import { useTranslation } from 'react-i18next'
import { useAtomValue, useSetAtom } from 'jotai'
import { toast } from 'sonner'
import { LANGUAGES, type LanguageCode } from '@polo-ai/shared/i18n'
import { useUiLanguageSwitch } from './useUiLanguageSwitch'
import type { ColumnDef } from '@tanstack/react-table'
import { PanelHeader } from '@/components/app-shell/PanelHeader'
import { ScrollArea } from '@/components/ui/scroll-area'
import { HeaderMenu } from '@/components/ui/HeaderMenu'
import { EditPopover, EditButton, getEditConfig } from '@/components/ui/EditPopover'
import { useTheme } from '@/context/ThemeContext'
import { useAppShellContext } from '@/context/AppShellContext'
import { routes } from '@/lib/navigate'
import { Monitor, Sun, Moon } from 'lucide-react'
import type { DetailsPageMeta } from '@/lib/navigation-registry'
import type { ToolIconMapping } from '../../../shared/types'
// POO-391 review-A: one shared scale ↔ zoomLevel conversion (the main
// process's ui-zoom.ts re-exports the same module), so both sides compare
// equal 3-decimal preset values.
import { UI_ZOOM_PRESET_LEVELS, scalePercentForLevel } from '../../../shared/ui-zoom-levels'
import { committedSpaceKindAtom } from '@/atoms/tab-browser'
import { uiZoomLevelAtom } from '@/atoms/app-settings'
import { useUiZoomLevel } from '@/hooks/useUiZoomLevel'

import {
  SettingsSection,
  SettingsCard,
  SettingsRow,
  SettingsSegmentedControl,
  SettingsMenuSelect,
} from '@/components/settings'
import { useWorkspaceIcons } from '@/hooks/useWorkspaceIcon'
import { Info_DataTable, SortableHeader } from '@/components/info/Info_DataTable'
import { Info_Badge } from '@/components/info/Info_Badge'
import type { PresetTheme } from '@config/theme'

export const meta: DetailsPageMeta = {
  navigator: 'settings',
  slug: 'appearance',
}

// ============================================
// Interface size (POO-391 U4)
// ============================================
// The preset levels and the percent conversion come from the shared
// ui-zoom-levels module (imported above) — no local copy any more.

// ============================================
// Tool Icons Table
// ============================================

/**
 * Column definitions for the tool icon mappings table.
 * Shows a preview icon, tool name, and the CLI commands that trigger it.
 */
const getToolIconColumns = (t: (key: string) => string): ColumnDef<ToolIconMapping>[] => [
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

// ============================================
// Main Component
// ============================================

export default function AppearanceSettingsPage() {
  const { t, i18n } = useTranslation()
  const toolIconColumns = useMemo(() => getToolIconColumns(t), [t])

  // POO-420 review items 3/4/6 — explicit language switches load the pack
  // first (the UI never lands on a failed language), persist only real
  // success, ignore stale results of rapid switching, and are honest about
  // failure. See useUiLanguageSwitch.
  const handleUiLanguageChange = useUiLanguageSwitch(i18n)

  const {
    mode,
    setMode,
    colorTheme,
    setColorTheme,
    font,
    setFont,
    activeWorkspaceId,
    setWorkspaceColorTheme,
    themeLoadError,
    themeResolvedFrom,
    presetTheme,
  } = useTheme()
  const { workspaces } = useAppShellContext()

  // POO-391 U4: the Workspace-theme and Tool-icon sections belong to the
  // pre-space legacy interface only — the space interface dropped them.
  const committedSpaceKind = useAtomValue(committedSpaceKindAtom)
  const legacyInterface = committedSpaceKind === null

  // POO-391 U4: persisted interface size. The hook hydrates the atom once on
  // mount and keeps it in step with `uiZoom:changed` pushes from the main
  // process (menu / ⌘± / another window's settings page).
  useUiZoomLevel()
  const uiZoomLevel = useAtomValue(uiZoomLevelAtom)
  const setAtomZoomLevel = useSetAtom(uiZoomLevelAtom)

  // Dark-only themes force dark even in light mode (same verdict as
  // ThemeContext) — say so under the mode group instead of silently overriding.
  const isDarkOnlyTheme = presetTheme?.supportedModes?.length === 1 && presetTheme.supportedModes[0] === 'dark'
  const showDarkOnlyNotice = mode === 'light' && isDarkOnlyTheme

  const uiSizeOptions = useMemo(() => [
    { value: String(UI_ZOOM_PRESET_LEVELS[0]), label: t('settings.appearance.uiSizeSmall') },
    { value: String(UI_ZOOM_PRESET_LEVELS[1]), label: t('settings.appearance.uiSizeStandard') },
    { value: String(UI_ZOOM_PRESET_LEVELS[2]), label: t('settings.appearance.uiSizeLarge') },
    { value: String(UI_ZOOM_PRESET_LEVELS[3]), label: t('settings.appearance.uiSizeXlarge') },
  ], [t])

  // A ⌘±-stepped level sits between presets: no segment highlights and the
  // custom percentage shows instead (SettingsSegmentedControl matches by
  // strict equality, so any off-preset value leaves every button unselected).
  const uiSizeOnPreset = uiZoomLevel !== null && UI_ZOOM_PRESET_LEVELS.includes(uiZoomLevel)
  const uiSizePercent = uiZoomLevel !== null
    ? scalePercentForLevel(uiZoomLevel)
    : null

  // Optimistic switch, honest rollback: the segment moves immediately; if
  // the main process rejects or fails the write, the display reverts and a
  // toast says the change did not stick.
  const handleUiSizeChange = useCallback((level: number) => {
    const previous = uiZoomLevel
    setAtomZoomLevel(level)
    if (!window.electronAPI?.setUiZoomLevel) return
    void window.electronAPI.setUiZoomLevel(level)
      .then((applied) => { setAtomZoomLevel(applied) })
      .catch((error) => {
        console.warn('[AppearanceSettingsPage] setUiZoomLevel failed:', error)
        setAtomZoomLevel(previous)
        toast.error(t('common.failed'))
      })
  }, [uiZoomLevel, setAtomZoomLevel, t])

  // Fetch workspace icons as data URLs (file:// URLs don't work in renderer)
  const workspaceIconMap = useWorkspaceIcons(workspaces)

  // Preset themes for the color theme dropdown
  const [presetThemes, setPresetThemes] = useState<PresetTheme[]>([])

  // Per-workspace theme overrides (workspaceId -> themeId or undefined)
  const [workspaceThemes, setWorkspaceThemes] = useState<Record<string, string | undefined>>({})

  // Tool icon mappings loaded from main process
  const [toolIcons, setToolIcons] = useState<ToolIconMapping[]>([])

  // Resolved path to tool-icons.json (needed for EditPopover and "Edit File" action)
  const [toolIconsJsonPath, setToolIconsJsonPath] = useState<string | null>(null)

  // Load preset themes on mount
  useEffect(() => {
    const loadThemes = async () => {
      if (!window.electronAPI) {
        setPresetThemes([])
        return
      }
      try {
        const themes = await window.electronAPI.loadPresetThemes()
        setPresetThemes(themes)
      } catch (error) {
        console.error('Failed to load preset themes:', error)
        setPresetThemes([])
      }
    }
    loadThemes()
  }, [])

  // Error-feedback friendliness: the UI shows a friendly, localized notice
  // only; the raw technical diagnostic from ThemeContext stays in the console.
  useEffect(() => {
    if (themeLoadError) {
      console.warn('[AppearanceSettingsPage] theme load error:', themeLoadError)
    }
  }, [themeLoadError])

  // Load workspace themes on mount
  useEffect(() => {
    const loadWorkspaceThemes = async () => {
      if (!window.electronAPI?.getAllWorkspaceThemes) return
      try {
        const themes = await window.electronAPI.getAllWorkspaceThemes()
        setWorkspaceThemes(themes)
      } catch (error) {
        console.error('Failed to load workspace themes:', error)
      }
    }
    loadWorkspaceThemes()
  }, [])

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

  // Handler for workspace theme change
  // Uses ThemeContext for the active workspace (immediate visual update) and IPC for other workspaces
  const handleWorkspaceThemeChange = useCallback(
    async (workspaceId: string, value: string) => {
      // 'default' means inherit from app default (null in storage)
      const themeId = value === 'default' ? null : value

      // If changing the current workspace, use context for immediate update
      if (workspaceId === activeWorkspaceId) {
        setWorkspaceColorTheme(themeId)
      } else {
        // For other workspaces, just persist via IPC
        await window.electronAPI?.setWorkspaceColorTheme?.(workspaceId, themeId)
      }

      // Update local state for UI
      setWorkspaceThemes(prev => ({
        ...prev,
        [workspaceId]: themeId ?? undefined
      }))
    },
    [activeWorkspaceId, setWorkspaceColorTheme]
  )

  // Theme options for dropdowns
  const themeOptions = useMemo(() => [
    { value: 'default', label: t("settings.appearance.useDefault") },
    ...presetThemes
      .filter(t => t.id !== 'default')
      .map(t => ({
        value: t.id,
        label: t.theme.name || t.id,
      })),
  ], [presetThemes, t])

  // Get current app default theme label for display (null when using 'default' to avoid redundant "Use Default (Default)")
  const appDefaultLabel = useMemo(() => {
    if (colorTheme === 'default') return null
    const preset = presetThemes.find(t => t.id === colorTheme)
    return preset?.theme.name || colorTheme
  }, [colorTheme, presetThemes])

  return (
    <div className="h-full flex flex-col">
      <PanelHeader
        title={t("settings.appearance.title")}
        actions={<HeaderMenu route={routes.view.settings('appearance')} helpFeature="themes" />}
      />
      <div className="flex-1 min-h-0 mask-fade-y">
        <ScrollArea className="h-full">
          <div className="px-5 py-7 max-w-3xl mx-auto">
            <div className="space-y-8">

              {/* Default Theme */}
              <SettingsSection title={t("settings.appearance.defaultTheme")}>
                <SettingsCard>
                  <SettingsRow label={t("settings.appearance.mode")}>
                    <SettingsSegmentedControl
                      value={mode}
                      onValueChange={setMode}
                      options={[
                        { value: 'system', label: t("settings.appearance.system"), icon: <Monitor className="w-4 h-4" /> },
                        { value: 'light', label: t("settings.appearance.light"), icon: <Sun className="w-4 h-4" /> },
                        { value: 'dark', label: t("settings.appearance.dark"), icon: <Moon className="w-4 h-4" /> },
                      ]}
                    />
                  </SettingsRow>
                  <SettingsRow label={t("settings.appearance.colorTheme")}>
                    <SettingsMenuSelect
                      value={colorTheme}
                      onValueChange={setColorTheme}
                      options={themeOptions}
                    />
                  </SettingsRow>
                  <SettingsRow label={t("settings.appearance.font")}>
                    <SettingsSegmentedControl
                      value={font}
                      onValueChange={setFont}
                      options={[
                        { value: 'inter', label: t("settings.appearance.fontInter") },
                        { value: 'system', label: t("settings.appearance.fontSystem") },
                      ]}
                    />
                  </SettingsRow>
                  <SettingsRow label={t("settings.appearance.language")}>
                    <SettingsMenuSelect
                      value={(i18n.resolvedLanguage ?? i18n.language) as LanguageCode}
                      onValueChange={(value) => handleUiLanguageChange(value as LanguageCode)}
                      options={Object.entries(LANGUAGES).map(([code, config]) => ({
                        value: code,
                        label: config.nativeName,
                      }))}
                    />
                  </SettingsRow>
                </SettingsCard>
                {/* D3 复审小尾巴：提示文字 text-info-text。 */}
                {themeLoadError && (
                  <p className="mt-2 text-xs text-info-text">
                    {t("settings.appearance.themeLoadFailed")} ({themeResolvedFrom === 'fallback' ? t("settings.appearance.usingBundledFallback") : t("settings.appearance.usingDefaultTheme")})
                  </p>
                )}
                {showDarkOnlyNotice && (
                  <p className="mt-2 text-xs text-muted-foreground" data-testid="appearance-dark-only-notice">
                    {t("settings.appearance.darkOnlyNotice")}
                  </p>
                )}
              </SettingsSection>

              {/* Interface size (POO-391 U4) — persisted and applied to every
                  window by the main process; ⌘± steps land between presets. */}
              <SettingsSection
                title={t("settings.appearance.uiSize")}
                description={t("settings.appearance.uiSizeDesc")}
              >
                <SettingsCard>
                  <SettingsRow label={t("settings.appearance.uiSize")}>
                    <div data-testid="appearance-ui-size">
                      {/* Segment values are the zoomLevel numbers rendered as
                          strings — SettingsSegmentedControl's generic is
                          string-keyed; selection converts back to the exact
                          level (both sides round to 3 decimals, so the
                          string form round-trips losslessly). */}
                      <SettingsSegmentedControl
                        value={uiZoomLevel === null ? '' : String(uiZoomLevel)}
                        onValueChange={(value) => handleUiSizeChange(Number(value))}
                        options={uiSizeOptions}
                      />
                    </div>
                  </SettingsRow>
                  {!uiSizeOnPreset && uiSizePercent !== null && (
                    <div className="px-4 pb-3.5">
                      <p className="text-xs text-muted-foreground" data-testid="appearance-ui-size-custom">
                        {t("settings.appearance.uiSizeCustom", { percent: uiSizePercent })}
                      </p>
                    </div>
                  )}
                </SettingsCard>
              </SettingsSection>

              {/* Workspace Themes — POO-391 U4: legacy interface only. */}
              {legacyInterface && workspaces.length > 0 && (
                <SettingsSection
                  title={t("settings.appearance.workspaceThemes")}
                  description={t("settings.appearance.workspaceThemesDesc")}
                >
                  <SettingsCard>
                    {workspaces.map((workspace) => {
                      const wsTheme = workspaceThemes[workspace.id]
                      const hasCustomTheme = wsTheme !== undefined
                      return (
                        <SettingsRow
                          key={workspace.id}
                          label={
                            <div className="flex items-center gap-2">
                              {workspaceIconMap.get(workspace.id) ? (
                                <img
                                  src={workspaceIconMap.get(workspace.id)}
                                  alt=""
                                  className="w-4 h-4 rounded object-cover"
                                />
                              ) : (
                                <div className="w-4 h-4 rounded bg-foreground/10" />
                              )}
                              <span>{workspace.name}</span>
                            </div>
                          }
                        >
                          <SettingsMenuSelect
                            value={hasCustomTheme ? wsTheme : 'default'}
                            onValueChange={(value) => handleWorkspaceThemeChange(workspace.id, value)}
                            options={[
                              { value: 'default', label: appDefaultLabel ? t("settings.appearance.useDefaultWithTheme", { theme: appDefaultLabel }) : t("settings.appearance.useDefault") },
                              ...presetThemes
                                .filter(t => t.id !== 'default')
                                .map(t => ({
                                  value: t.id,
                                  label: t.theme.name || t.id,
                                })),
                            ]}
                          />
                        </SettingsRow>
                      )
                    })}
                  </SettingsCard>
                </SettingsSection>
              )}

              {/* Tool Icons — shows the command → icon mapping used in turn cards.
                  POO-391 U4: legacy interface only; the space interface's copy
                  lives in the conversation page (U3 reuses this section). */}
              {legacyInterface && (
              <SettingsSection
                title={t("settings.appearance.toolIcons")}
                description={t("settings.appearance.toolIconsDesc")}
                action={
                  toolIconsJsonPath ? (
                    <EditPopover
                      trigger={<EditButton />}
                      {...getEditConfig('edit-tool-icons', toolIconsJsonPath)}
                      secondaryAction={{
                        label: t("settings.appearance.editFile"),
                        filePath: toolIconsJsonPath,
                      }}
                    />
                  ) : undefined
                }
              >
                <SettingsCard>
                  <Info_DataTable
                    columns={toolIconColumns}
                    data={toolIcons}
                    searchable={{ placeholder: t("settings.appearance.searchTools") }}
                    maxHeight={480}
                    emptyContent={t("settings.appearance.noToolIcons")}
                  />
                </SettingsCard>
              </SettingsSection>
              )}

            </div>
          </div>
        </ScrollArea>
      </div>
    </div>
  )
}
