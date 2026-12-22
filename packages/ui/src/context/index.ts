/**
 * Context exports for @polo-ai/ui
 */

export {
  PlatformProvider,
  usePlatform,
  type PlatformActions,
  type PlatformProviderProps,
} from './PlatformContext'

export {
  ShikiThemeProvider,
  useShikiTheme,
  type ShikiThemeProviderProps,
} from './ShikiThemeContext'

export {
  SaveToProjectProvider,
  useSaveToProject,
  type SaveToProjectEntryActions,
  type SaveToProjectEntryStatus,
} from './SaveToProjectContext'

export {
  BodyLayerScopeProvider,
  useRegisterBodyLayer,
  type BodyLayerScopeProviderProps,
} from './body-layer-scope'

export {
  ViewerStateKeyProvider,
  useViewerViewState,
  useUpdateViewerViewState,
  type ViewerStateKeyProviderProps,
} from './viewer-state'
