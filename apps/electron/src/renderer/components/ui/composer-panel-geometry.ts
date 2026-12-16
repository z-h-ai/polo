/**
 * POO-402 — the composer floats' shared geometry helper.
 *
 * `clampComposerPanelWidth` moves here verbatim from PickerBigPanel (the
 * tabbed panel retires with POO-402; the equal-width clamp is rule 01 and
 * now serves the flat panels instead).
 */
import { FLOAT_VIEWPORT_MARGIN } from '@/components/ui/viewport-portal'

/** 规则 01 的等宽 clamp：输入框容器宽度 → `[420, viewport − 2×8]`；拿不到
 * 容器宽度（SSR / markup 测试 / 0 宽）时安全回退 480，永不出 NaN。 */
export function clampComposerPanelWidth(composerWidth: number | undefined): number {
  const fallback = 480
  const min = 420
  if (typeof window === 'undefined') return fallback
  const viewportMax = Math.max(min, window.innerWidth - 2 * FLOAT_VIEWPORT_MARGIN)
  const base = typeof composerWidth === 'number' && Number.isFinite(composerWidth) && composerWidth > 0
    ? composerWidth
    : fallback
  return Math.min(Math.max(min, base), viewportMax)
}
