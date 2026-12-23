/**
 * MessagingPlatformIcon
 *
 * Parallel of ConnectionIcon (for LLM providers) but for messaging platforms.
 * Renders the brand mark for Telegram / WhatsApp. Falls back to a colored
 * platform-initial badge if the SVG import fails at runtime.
 *
 * SVGs in `assets/messaging-icons/` are shorthand brand marks tuned for a
 * prototype — for production we should swap in the official marks from each
 * platform's press kit.
 */

import telegramIcon from '@/assets/messaging-icons/telegram.svg'
import whatsappIcon from '@/assets/messaging-icons/whatsapp.svg'
import larkIcon from '@/assets/messaging-icons/lark.svg'

type MessagingPlatform = 'telegram' | 'whatsapp' | 'lark' | 'wechat'

const platformIcons: Record<MessagingPlatform, string> = {
  telegram: telegramIcon,
  whatsapp: whatsappIcon,
  lark: larkIcon,
  // No brand SVG yet — empty string falls through to the colored-initial
  // badge below (微信 glyph).
  wechat: '',
}

const platformFallback: Record<MessagingPlatform, { bg: string; initial: string }> = {
  telegram: { bg: '#229ED9', initial: 'T' }, // uio3-exempt: Telegram 品牌色（Q7-B 派生色不含品牌识别）
  whatsapp: { bg: '#25D366', initial: 'W' }, // uio3-exempt: WhatsApp 品牌色
  lark: { bg: '#00D6B9', initial: 'L' }, // uio3-exempt: Lark 品牌色
  wechat: { bg: '#07C160', initial: '微' }, // uio3-exempt: 微信品牌色
}

interface MessagingPlatformIconProps {
  platform: MessagingPlatform
  /** Size in pixels (default: 16). */
  size?: number
  className?: string
}

export function MessagingPlatformIcon({
  platform,
  size = 16,
  className = '',
}: MessagingPlatformIconProps) {
  const src = platformIcons[platform]
  if (src) {
    return (
      <img
        src={src}
        alt=""
        width={size}
        height={size}
        className={`rounded-sm flex-shrink-0 ${className}`}
        style={{ width: size, height: size }}
      />
    )
  }

  const { bg, initial } = platformFallback[platform]
  return (
    <div
      className={`rounded-sm flex items-center justify-center flex-shrink-0 text-white font-semibold ${className}`}
      style={{ width: size, height: size, backgroundColor: bg, fontSize: Math.round(size * 0.6) }}
    >
      {initial}
    </div>
  )
}
