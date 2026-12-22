/**
 * POO-450 universal-editor scenario registry. U14 ships every UEE scenario of
 * the dispatch scope as status 'implemented' — this harness never skips. The
 * UEE→scenario mapping table lives in the README next to the run commands.
 */
import type { Scenario } from './types'
import { MINI_INPUT_BEHAVIOR, MINI_INPUT_CAP_40 } from './mini-input'
import { CHECKLIST_SIX_PLACES, CHECKLIST_ALL_UNDONE } from './checklist'
import { CHECKLIST_COLLAPSE_DIAG } from './checklist-diag'
import { QUIET_MARKER_CMD_Z } from './quiet-undo'
import { MARKDOWN_DIRECT_EDIT, FORMAT_STRIP, GUARD_SOURCE_DOWNGRADE } from './markdown-direct'
import { AUTOSAVE_IO_ERROR_RETRY } from './autosave'
import { HISTORY_VERSIONS } from './history'
import { BOUNDARIES_GATE_AND_NARROW } from './boundaries'
import { PLAN_MODE_CARD } from './plan-mode'
import { IDLE_DOM_CLEAN } from './idle-dom'
import { POPOUT_CONSISTENCY } from './popout'
import { EDITOR_I18N_LANGS } from './i18n'

export const scenarios: Scenario[] = [
  MINI_INPUT_BEHAVIOR, // UEE-04
  CHECKLIST_SIX_PLACES,
  CHECKLIST_ALL_UNDONE, // UEE-06 (+ UEE-07 flow)
  CHECKLIST_COLLAPSE_DIAG, // UEE-06-DIAG（status 'manual'：显式跑诊断，不进默认全集）
  QUIET_MARKER_CMD_Z, // UEE-08
  MARKDOWN_DIRECT_EDIT, // UEE-12
  FORMAT_STRIP, // UEE-13
  GUARD_SOURCE_DOWNGRADE, // UEE-14
  AUTOSAVE_IO_ERROR_RETRY, // UEE-25
  HISTORY_VERSIONS, // UEE-15
  MINI_INPUT_CAP_40, // UEE-21
  BOUNDARIES_GATE_AND_NARROW, // UEE-23
  PLAN_MODE_CARD, // UEE-28
  IDLE_DOM_CLEAN, // UEE-33
  POPOUT_CONSISTENCY, // UEE-35
  EDITOR_I18N_LANGS, // UEE-14-I18N（七语言收口）
]
