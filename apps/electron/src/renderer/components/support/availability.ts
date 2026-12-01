import { RPC_CHANNELS } from '@polo-ai/shared/protocol'
import type { ElectronAPI } from '../../../shared/types'

type SupportApi = Partial<Pick<
  ElectronAPI,
  'supportPreviewReport' | 'supportSubmitReport' | 'supportDiagnosticsInfo' | 'isChannelAvailable'
>>

/**
 * POO-226: the one-click report and the diagnostics page exist only where
 * this build exposes the support channels and the local server answers them
 * (same gate shape as the POO-225 credential-store recovery). A thin client
 * against an older local server hides the entry instead of failing on click.
 */
export function isReportProblemAvailable(api: SupportApi | undefined = window.electronAPI): boolean {
  if (typeof api?.supportPreviewReport !== 'function' || typeof api?.supportSubmitReport !== 'function') return false
  return typeof api.isChannelAvailable === 'function'
    ? api.isChannelAvailable(RPC_CHANNELS.support.PREVIEW_REPORT)
    : true
}

export function isDiagnosticsAvailable(api: SupportApi | undefined = window.electronAPI): boolean {
  return typeof api?.supportDiagnosticsInfo === 'function'
}
