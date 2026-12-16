/**
 * POO-392/393 tab-nav scenario registry. Every entry maps one acceptance
 * scenario number of card POO-392 (NAV) / POO-393 (PTB); 'skipped' entries
 * carry their reason and are never run (the EVIDENCE table lists them).
 */
import type { Scenario } from './types'
import { navScenarios } from './nav'
import { ptbScenarios } from './ptb'

export const scenarios: Scenario[] = [...navScenarios, ...ptbScenarios]
