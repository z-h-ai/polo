/**
 * 星野科技 · 万能编辑器阅读辅助示例代码（合成样例，POO-449 夹具）。
 * 用途：代码查看器的复制场景（>50 行）。
 */

export interface ReadingPrefs {
  /** 适合宽度 or 适合整页 */
  fit: 'width' | 'page'
  /** 记住页码（UEV-01/02） */
  rememberPage: boolean
  /** 渲染门上限（字节） */
  maxRenderBytes: number
}

export const DEFAULT_PREFS: ReadingPrefs = {
  fit: 'width',
  rememberPage: true,
  maxRenderBytes: 100 * 1024 * 1024,
}

/** 档位表：与计划 U5 的 pdf-zoom 约定一致。 */
export const ZOOM_STEPS = [0.25, 0.33, 0.5, 0.67, 0.75, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2, 2.5, 3, 4] as const

export function nextZoomStep(current: number): number {
  for (const step of ZOOM_STEPS) {
    if (step > current + 1e-6) return step
  }
  return ZOOM_STEPS[ZOOM_STEPS.length - 1]
}

export function prevZoomStep(current: number): number {
  let prev = ZOOM_STEPS[0]
  for (const step of ZOOM_STEPS) {
    if (step >= current - 1e-6) break
    prev = step
  }
  return prev
}

export interface OutlineEntry {
  level: number
  text: string
  lineNumber: number
}

/** 从渲染后的标题行采集大纲（U7 的纯函数示意）。 */
export function collectOutline(lines: readonly string[]): OutlineEntry[] {
  const entries: OutlineEntry[] = []
  lines.forEach((line, idx) => {
    const match = /^(#{1,6})\s+(.*)$/.exec(line)
    if (!match) return
    entries.push({ level: match[1].length, text: match[2].trim(), lineNumber: idx + 1 })
  })
  return entries
}

/** 老格式 → 新格式的扩展名映射（U10 的纯映射示意）。 */
export function convertTarget(ext: string): string | null {
  switch (ext.toLowerCase()) {
    case 'doc': return 'docx'
    case 'xls': return 'xlsx'
    case 'ppt': return 'pptx'
    default: return null
  }
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  const units = ['KB', 'MB', 'GB']
  let value = bytes / 1024
  let unit = 0
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024
    unit += 1
  }
  return `${value.toFixed(1)} ${units[unit]}`
}
