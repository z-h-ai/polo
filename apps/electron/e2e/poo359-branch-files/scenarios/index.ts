/**
 * Scenario registry for the POO-359 branch session files E2E harness. Every
 * entry is 'implemented' — the harness runs all of them SERIALLY by default
 * (POO359_SCENARIOS selects a subset; each failing scenario is retried once).
 */
import type { Scenario } from './types'
import { brfe01 } from './BRFE-01'
import { brfe02 } from './BRFE-02'
import { brfe03 } from './BRFE-03'
import { brfe04 } from './BRFE-04'
import { brfe05 } from './BRFE-05'
import { brfe06 } from './BRFE-06'
import { brfe07 } from './BRFE-07'
import { brfe08 } from './BRFE-08'

export const scenarios: Scenario[] = [
  brfe01,
  brfe02,
  brfe03,
  brfe04,
  brfe05,
  brfe06,
  brfe07,
  brfe08,
]
