/**
 * Scenario registry for the POO-304 chat file preview E2E harness.
 * Every entry is 'implemented' — the harness runs all of them by default
 * (POO304_SCENARIOS selects a subset).
 */
import type { Scenario } from './types'
import { office01, office02, office03 } from './OFFICE'
import { realdoc01, realdoc02, realdoc03, realdoc04, realdoc05 } from './REALDOC'
import { text01 } from './TEXT-01'
import { sec01, sec02, sec03 } from './SEC'
import { img01 } from './IMG-01'
import { ref01, ref02, ref03 } from './REF'
import { link01, link02, link03 } from './LINK'
import { tab01, tab02, tab03, tab04 } from './TAB'
import { wt01 } from './WT-01'

export const scenarios: Scenario[] = [
  office01,
  office02,
  office03,
  realdoc01,
  realdoc02,
  realdoc03,
  realdoc04,
  realdoc05,
  text01,
  sec01,
  sec02,
  sec03,
  img01,
  ref01,
  ref02,
  ref03,
  link01,
  link02,
  link03,
  tab01,
  tab02,
  tab03,
  tab04,
  // POO-318 WT-01 —— 环境变量驱动（POO318_WT01_FILE），未设置时按前置跳过
  // 返回；追加在注册表末尾，避免改变既有场景的相邻假设。
  wt01,
]
