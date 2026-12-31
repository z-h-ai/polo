/**
 * @polo-ai/messaging-gateway
 *
 * Messaging gateway for Polo AI — Telegram & WhatsApp.
 */

export { MessagingGateway, type GatewayOptions } from './gateway'
export { TelegramAdapter } from './adapters/telegram/index'
export {
  WhatsAppAdapter,
  type WhatsAppConfig,
  type WhatsAppEvent,
} from './adapters/whatsapp/index'
export {
  WeChatAdapter,
  type WeChatConfig,
  type WeChatEvent,
} from './adapters/wechat/index'
export { BridgedAdapter, type BridgedAdapterOptions } from './adapters/bridged/index'
export { BindingStore } from './binding-store'
export { ConfigStore } from './config-store'
export { PairingCodeManager, PAIRING_TTL_MS, PAIRING_RATE_LIMIT_PER_MINUTE } from './pairing'
export type { PairingEntry, GeneratedPairing } from './pairing'
export { Router, resolveIncomingAttachments } from './router'
export { Commands, type PairingCodeConsumer } from './commands'
export { Renderer, type OutboundMessageRecorder } from './renderer'
export {
  OwnerGate,
  StrangerReplyCooldown,
  STRANGER_REPLY_COOLDOWN_MS,
  parseClaimCodeText,
  senderIdMatches,
  stripImSuffix,
  type OwnerGateDeps,
  type OwnerGateVerdict,
} from './owner-gate'
export {
  OutboundLog,
  OUTBOUND_LOG_MAX_PER_PLATFORM,
  type OutboundLogEntry,
} from './outbound-log'
// POO-664 U2: the chat processing-feedback surface. 665's merge layer
// consumes `isChatRetryText` (exclude a bare retry word from merging) and
// `begin(adapter, targets[])` (one token per batch).
export {
  ProcessingFeedbackCoordinator,
  classifyFailure,
  isChatRetryText,
  type FailureCategory,
  type FeedbackBinding,
  type FeedbackOutcome,
  type FeedbackTarget,
  type FeedbackToken,
  type FrontDeskSettleInput,
  type ProcessingFeedbackChannel,
  type ProcessingFeedbackOptions,
  type RetryRecord,
} from './processing-feedback'

export type {
  PlatformType,
  PlatformAdapter,
  PlatformConfig,
  AdapterCapabilities,
  IncomingMessage,
  SentMessage,
  InlineButton,
  ButtonPress,
  ChannelBinding,
  BindingConfig,
  MessagingConfig,
  MessagingLogger,
  MessagingLogContext,
  MessagingLogMeta,
  MessagingPlatformRuntimeInfo,
  MessagingPlatformRuntimeState,
  ConnectorChannelDeps,
  ConnectorMessagingCopy,
  FrontDeskRouteContext,
  FrontDeskRouteDecision,
} from './types'

export {
  DEFAULT_BINDING_CONFIG,
  DEFAULT_MESSAGING_CONFIG,
  getDefaultBindingConfig,
  normalizeBindingConfig,
} from './types'

export { createFanOutSink, type EventSinkFn } from './event-fanout'
export {
  MessagingGatewayRegistry,
  type MessagingGatewayRegistryOptions,
  type WechatEventSubscriber,
} from './registry'
export {
  createMessagingBootstrap,
  type MessagingBootstrapOptions,
  type MessagingBootstrapHandle,
  type PublishEventFn,
} from './bootstrap'
