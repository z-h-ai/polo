/**
 * Preload script for the native agent overlay capsule (POO-265 U3b, Spec D8).
 *
 * Loaded by the BrowserPaneManager's overlay BrowserViews (legacy instances at
 * creation, assistant area tabs lazily on first mount). Exposes a minimal,
 * Node-free bridge: the page receives display-ready state (texts are resolved
 * in Main via i18n) and forwards the capsule button actions to Main, which
 * validates the sender and routes them into the `sessions.browserControl`
 * RPC (take over → 'taken_over', hand back → 'none', stop → 'stopped').
 */

import { contextBridge, ipcRenderer } from 'electron'

const CHANNELS = {
  TAKE_OVER: 'browser-overlay:take-over',
  HAND_BACK: 'browser-overlay:hand-back',
  STOP: 'browser-overlay:stop',
  STATE: 'browser-overlay:state',
} as const

contextBridge.exposeInMainWorld('browserOverlay', {
  onState: (callback: (state: unknown) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, state: unknown) => callback(state)
    ipcRenderer.on(CHANNELS.STATE, handler)
    return () => { ipcRenderer.removeListener(CHANNELS.STATE, handler) }
  },
  takeOver: () => ipcRenderer.invoke(CHANNELS.TAKE_OVER),
  stop: () => ipcRenderer.invoke(CHANNELS.STOP),
  handBack: () => ipcRenderer.invoke(CHANNELS.HAND_BACK),
})
