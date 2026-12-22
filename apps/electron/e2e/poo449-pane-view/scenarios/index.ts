/**
 * POO-449 pane-view scenario registry.
 *
 * U0 ships: the REPRO matrix (unit 'U0-REPRO' — POO449_SCENARIOS=REPRO
 * expands to the whole group) plus the skeleton slots for the later units
 * (status 'defined': they fail loudly if explicitly selected, and stay out
 * of the default implemented-only set).
 */
import type { Scenario } from './types'
import { REPRO_SCENARIOS } from './residue'
import { PDF_60P, PDF_TOC } from './pdf'
import { PPTX_CHROME } from './pptx'
import { MARKDOWN_OUTLINE, CODE_COPY } from './markdown-code'
import { PREVIEW_ZOOM } from './preview-zoom'
import { FIND_GATING } from './find-gating'
import { LEGACY_OFFICE } from './legacy-office'
import { POPOUT_CARRIER } from './popout'
import { I18N_LANGS, NARROW_25 } from './i18n-narrow'
import { RENDER_GATES } from './gates'

export const scenarios: Scenario[] = [
  // U0 reproduction matrix (修前基线)
  ...REPRO_SCENARIOS,
  // Later units (placeholders, status 'defined')
  PDF_60P,
  PDF_TOC,
  PPTX_CHROME,
  MARKDOWN_OUTLINE,
  CODE_COPY,
  PREVIEW_ZOOM,
  FIND_GATING,
  LEGACY_OFFICE,
  POPOUT_CARRIER,
  I18N_LANGS,
  NARROW_25,
  RENDER_GATES,
]
