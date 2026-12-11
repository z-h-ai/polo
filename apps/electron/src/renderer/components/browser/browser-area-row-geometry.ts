/**
 * POO-323 — the browser sidebar's TWO rows (the tab strip and the nav /
 * address row) share one row geometry: the row CONTAINER base classes and the
 * row-end icon button box. Both rows must keep the SAME values so their LAST
 * icons share one right edge — changing one side alone breaks the alignment,
 * and these constants (imported by both components and pinned by both sides'
 * tests) make any single-sided drift fail. Each row's divergent classes —
 * its own background tint, bottom border, state overlays, etc. — stay OUT of
 * these constants and are composed alongside them at the call site.
 */

/** Row container base both browser-area rows render with (flex row, h-9, gap-1, px-1.5 right/left inset). */
export const BROWSER_AREA_ROW_BASE_CLASSNAME = 'flex h-9 items-center gap-1 px-1.5'

/** Row-end icon button box both rows' last icons render with (28 tall × 24 wide, 14px glyph inside). */
export const BROWSER_AREA_TRAILING_ICON_CLASSNAME = 'h-7 w-6'
