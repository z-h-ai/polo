/**
 * Scenario registry for the POO-265 unified-browser E2E harness.
 *
 * status:'implemented' (runs by default): SMOKE-01 (harness smoke on the U4b
 * browser-area world), BROWSER-01/03/04/05/12 (U4b), BROWSER-06/08 (U6
 * independent window + narrow layout), BROWSER-09 (U5 canvas tabs),
 * BROWSER-02 (U8b file tabs), BROWSER-10 (U7 context menu / find / zoom /
 * ⌘W-⌘⇧T) and — since U9 — BROWSER-07 (desktop overlay / take-over / stop),
 * BROWSER-11 (authorization gate), BROWSER-13 (retired-copy scan) and
 * SMOKE-APP-BLANK (the B13 `_blank` handoff smoke). SMOKE-CDN (U8b) is
 * status:'smoke' — only runs when explicitly selected, failures never fail
 * the exit code. All BROWSER-xx placeholders are now 'implemented'.
 *
 * Selection: run.mjs env POO265_SCENARIOS=<comma ids> runs exactly those;
 * by default every status:'implemented' scenario runs.
 */
import type { Scenario } from './types'
import { smoke01 } from './smoke'
import { smokeCdn } from './SMOKE-CDN'
import { smokeAppBlank } from './SMOKE-APP-BLANK'
import { browser01 } from './BROWSER-01'
import { browser02 } from './BROWSER-02'
import { browser03 } from './BROWSER-03'
import { browser04 } from './BROWSER-04'
import { browser05 } from './BROWSER-05'
import { browser06 } from './BROWSER-06'
import { browser07 } from './BROWSER-07'
import { browser08 } from './BROWSER-08'
import { browser09 } from './BROWSER-09'
import { browser10 } from './BROWSER-10'
import { browser11 } from './BROWSER-11'
import { browser12 } from './BROWSER-12'
import { browser13 } from './BROWSER-13'

export const scenarios: Scenario[] = [
  smoke01,
  // U8b: the real-CDN network smoke — status 'smoke': excluded from the
  // default run set, failures recorded without failing the exit code.
  smokeCdn,
  // U9: the B13 app-tab `_blank` smoke — runs by default with the U9 batch.
  smokeAppBlank,
  browser01,
  browser02,
  browser03,
  browser04,
  browser05,
  browser06,
  browser07,
  browser08,
  browser09,
  browser10,
  browser11,
  browser12,
  browser13,
]
