/**
 * POO-259 U7 seam module: the REAL production payment-center modules, re-exported
 * under one import path so main.ts stays identical across trees. On the baseline
 * (before) tree build.mjs aliases THIS module away to payment-center-compat.ts —
 * the baseline has none of the three files re-exported here.
 */
export {
  installPaymentCenterPolicy,
  resolvePaymentCenterEntry,
  setPaymentCenterTheme,
  registerPaymentCenterPartition,
  revokePaymentCenterSessions,
} from '../../src/main/payment-center'
export { registerPaymentCenterHandlers } from '../../src/main/handlers/payment-center'
export { paymentCenterPartitionForScope } from '../../src/shared/tab-browser-partition'
export {
  PAYMENT_CENTER_PROBE_SCRIPT,
  parsePaymentCenterProbeSnapshot,
  classifyPaymentCenterProbe,
  type PaymentCenterProbeSnapshot,
  type PaymentCenterSessionState,
} from '../../src/renderer/lib/payment-center-session'
