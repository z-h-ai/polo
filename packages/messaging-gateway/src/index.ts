/**
 * @polo-ai/messaging-gateway
 *
 * Messaging gateway for Polo AI — Telegram & WhatsApp.
 */

export { MessagingGateway, type GatewayOptions } from './gateway'
export { TelegramAdapter } from './adapters/telegram/index'
// POO-665 U6: the feishu host media module renames downloaded images with
// the SAME magic-byte rule as the lark adapter (一处事实一个识别器).
export { sniffImageExtension } from './adapters/lark/index'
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

// POO-665 U1/U2: the inbound merge + enrichment surface (constants, the
// manual-clock scheduler seam, the landing-text composer).
export {
  InboundMergeLayer,
  composeBatchMessage,
  defaultMergeScheduler,
  isMergeExemptBuiltIn,
  DEFAULT_MERGE_CONFIG,
  MERGE_SILENCE_MS,
  MERGE_IMAGE_PAIR_WAIT_MS,
  MERGE_MAX_MESSAGES,
  MERGE_MAX_CHARS,
  MERGE_MEDIA_PREPARE_TIMEOUT_MS,
  type MergeConfig,
  type MergeFlushMode,
  type MergeScheduler,
} from './inbound-merge'
export {
  composeLandingText,
  enrichInboundBatch,
  landingTextOf,
  QUOTE_TEXT_MAX_CHARS,
} from './inbound-enrich'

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
  ConnectorInboundMediaPort,
  FrontDeskRouteContext,
  FrontDeskRouteDecision,
  IncomingAttachment,
  MergedBatchMeta,
  QuotedOriginal,
} from './types'

export {
  DEFAULT_BINDING_CONFIG,
  DEFAULT_MESSAGING_CONFIG,
  getDefaultBindingConfig,
  normalizeBindingConfig,
} from './types'

// POO-665 U6: the copy resolver for the host-side media receipts (下载失败/
// 超限回执走同一张文案表 — one fact, one table).
export { attachmentCopy, setAttachmentCopyResolver, type AttachmentCopyParams } from './attachment-copy'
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
