import { atom } from 'jotai'

/**
 * POO-391 U0: window-level jotai mirrors of the cross-surface user settings.
 * Settings pages write them; chat input and the zoom surfaces read them
 * reactively. The write/hydrate wiring (config.json <-> atom) lands
 * with the per-page units (U3 对话 / U4 界面大小); the defaults here
 * mirror FALLBACK_CONFIG_DEFAULTS in @polo-ai/shared config/storage.ts.
 *
 * POO-468 review m7: there is NO notifications atom — the desktop-notifications
 * master switch is read at send time from the shared config by the main
 * process (its single notification exit); a renderer mirror would be
 * write-only residue.
 */

/** POO-391 U3: chat input behaviour. Defaults match the config defaults
 * (`autoCapitalisation` flipped to false by POO-391; spellCheck ships off). */
export interface InputSettings {
  autoCapitalisation: boolean
  sendMessageKey: 'enter' | 'cmd-enter'
  spellCheck: boolean
}

export const inputSettingsAtom = atom<InputSettings>({
  autoCapitalisation: false,
  sendMessageKey: 'enter',
  spellCheck: false,
})

/** POO-391 U4: persisted UI zoom level. `null` = never written (system
 * default 100%); see getUiZoomLevel/setUiZoomLevel in config/storage.ts. */
export const uiZoomLevelAtom = atom<number | null>(null)

/**
 * POO-391 review-B (H1): app-level refresh channel for the ACTIVE workspace's
 * permission defaults. AppShell owns the reload (it holds the loaded state and
 * the request fencing), but the settings TAB renders OUTSIDE AppShell's own
 * provider subtree — the settings pages can only reach an App-level context
 * that does not carry the callback. AppShell publishes `{ run }` here on mount
 * / workspace switch and clears it on unmount; pages invoke `run` after a
 * successful save. Object-wrapped on purpose: jotai treats a bare function
 * written to an atom as an updater and would call it immediately.
 */
export const workspacePermissionDefaultsRefresherAtom = atom<{ run: () => void } | null>(null)
