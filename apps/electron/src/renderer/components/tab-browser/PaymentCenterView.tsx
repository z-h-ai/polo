/**
 * POO-259: the embedded payment center tab (「积分与用量」) controller.
 *
 * POO-326 U5: the implementation moved verbatim into the kind-driven
 * `EmbeddedAdminTabView` (one component + per-kind config; this file keeps
 * the export name and path that the existing tests and the poo259 E2E host
 * reference). Only the user-visible seams (copy keys, testids) are
 * kind-configured; the payment behavior — probe schedule, renewal budget,
 * scope fencing, cookie/theme mirror, leave reporting — is unchanged.
 */
import type { PaymentCenterTimerPort } from '@/lib/payment-center-session'
import type { TabInstance } from '../../../shared/tab-browser-types'
import { EmbeddedAdminTabView } from './EmbeddedAdminTabView'

export interface PaymentCenterViewProps {
  tab: TabInstance
  active: boolean
  timerPort?: PaymentCenterTimerPort
}

export function PaymentCenterView({ tab, active, timerPort }: PaymentCenterViewProps): JSX.Element | null {
  return <EmbeddedAdminTabView tab={tab} active={active} timerPort={timerPort} />
}
