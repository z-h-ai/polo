/**
 * POO-486 — the brand tile of a cloud-service connector card (飞书/钉钉/
 * 企业微信/微信) in the connector market.
 *
 * Follows the MessagingPlatformIcon pattern (real brand SVG imports + colored
 * platform-initial badge if the SVG import fails at runtime). The 42px tile
 * mirrors the Apple HIG app-icon look: 22.4% continuous-rounded corners (9.4px
 * of 42px) on a white ground for the glyph-style marks (企业微信/微信) or the
 * full-bleed official app-icon square/circle for 飞书/钉钉. The folder cards
 * keep their own tile in ConnectCard.
 */

// 飞书用官方 App Store 应用图标（App Store 512px 位图，白底彩色标）；lark.svg
// 是 Lark 国际版的旋涡标，不属于国内飞书品牌（MessagingPlatformIcon 里的
// lark.svg 是消息渠道 Lark 用的，与此无关）。
import feishuAppIcon from '@/assets/messaging-icons/feishu-app-icon.jpg'
import dingtalkIcon from '@/assets/messaging-icons/dingtalk.svg'
import wecomIcon from '@/assets/messaging-icons/wecom.svg'
import wechatIcon from '@/assets/messaging-icons/wechat.svg'

export type ConnectorBrand = 'feishu' | 'dingtalk' | 'wecom' | 'wechat'

const brandIcons: Record<ConnectorBrand, string> = {
  feishu: feishuAppIcon,
  dingtalk: dingtalkIcon,
  wecom: wecomIcon,
  wechat: wechatIcon,
}

/** Glyph-style marks sit inset on a white ground; full-bleed marks fill the tile. */
const glyphInset: Partial<Record<ConnectorBrand, boolean>> = { wecom: true, wechat: true }

const brandFallback: Record<ConnectorBrand, { bg: string; initial: string }> = {
  feishu: { bg: '#3370FF', initial: '飞' }, // uio3-exempt: 飞书品牌色
  dingtalk: { bg: '#007FFF', initial: '钉' }, // uio3-exempt: 钉钉品牌色
  wecom: { bg: '#3B7BF6', initial: '企' }, // uio3-exempt: 企业微信品牌色
  wechat: { bg: '#07C160', initial: '微' }, // uio3-exempt: 微信品牌色
}

interface ConnectorBrandIconProps {
  platform: ConnectorBrand
  className?: string
}

export function ConnectorBrandIcon({ platform, className = '' }: ConnectorBrandIconProps) {
  const src = brandIcons[platform]
  if (src) {
    return (
      <span
        aria-hidden
        className={`flex size-[42px] flex-none items-center justify-center overflow-hidden rounded-[9.4px] ${className}`}
      > {/* uio3-exempt: Q14-A 应用图标 tile，9.4px = 22.4% of 42px（Apple HIG 应用图标圆角），是图标形状组成部分 */}
        <span className={`grid size-full place-items-center ${glyphInset[platform] ? 'border border-border bg-white p-[7px]' : ''}`}>
          <img src={src} alt="" className="size-full" />
        </span>
      </span>
    )
  }

  const { bg, initial } = brandFallback[platform]
  return (
    <span
      aria-hidden
      className={`grid size-[42px] flex-none place-items-center rounded-[9.4px] text-[20px] font-bold leading-none text-white ${className}`}
      style={{ backgroundColor: bg }}
    > {/* uio3-exempt: 品牌色 fallback 徽标 */}
      {initial}
    </span>
  )
}
