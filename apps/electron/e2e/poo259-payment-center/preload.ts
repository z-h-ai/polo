/**
 * poo259-payment-center fixture preload: an EXPLICIT method table (the Electron
 * context bridge cannot clone a Proxy) exposing only the harness channels the
 * host page needs. The launch info carries the Main-derived scoped tab-app
 * partition and the masked-later handoff URL; the ticket itself stays in Main
 * memory and is never logged.
 */
import { contextBridge, ipcRenderer } from 'electron'

const invoke = (channel: string, ...args: unknown[]) => ipcRenderer.invoke(channel, ...args)

export interface HarnessLaunchInfo {
  adminOrigin: string
  outsideOrigin: string
  partition: string
  handoffUrl: string
  handoffUrlMasked: string
  directUrl: string
  consumptionPath: string
}

const api: Record<string, unknown> = {
  isChannelAvailable: () => true,
  /** Launch info for the host page (handoff URL with fragment rides IPC memory only). */
  harnessLaunch: (): Promise<HarnessLaunchInfo> => invoke('poo259-harness', 'launch'),
  /** Generic harness control (navigate/set-src/…) resolved by the orchestrator. */
  harnessControl: (method: string, args?: unknown): Promise<unknown> =>
    invoke('poo259-harness', method, args),
}

contextBridge.exposeInMainWorld('electronAPI', api)
