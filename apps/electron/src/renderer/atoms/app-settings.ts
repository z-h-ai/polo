import { atom } from 'jotai'

/**
 * POO-391 U0: window-level jotai mirrors of the cross-surface user settings.
 * Settings pages write them; chat input, notifications and the zoom surfaces
 * read them reactively. The write/hydrate wiring (config.json <-> atom) lands
 * with the per-page units (U2 通知 / U3 对话 / U4 界面大小); the defaults here
 * mirror FALLBACK_CONFIG_DEFAULTS in @polo-ai/shared config/storage.ts.
 */

/** POO-391 U2: desktop notifications master switch (default on). */
export const notificationsEnabledAtom = atom<boolean>(true)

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
