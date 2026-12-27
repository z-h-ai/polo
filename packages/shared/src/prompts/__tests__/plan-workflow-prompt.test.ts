import { describe, it, expect } from 'bun:test'

import { getSystemPrompt } from '../system'

// POO-566 D7: the structured plan workflow (reconnoiter → ask before assuming
// → the four-element plan → the SubmitPlan handoff) is the plan-mode contract
// the model sees in the system prompt. These tests pin the RENDERED prompt per
// backend (getSystemPrompt's backendName): the four stages and the four plan
// elements exist on both backends, the Codex-only planning block stays
// Codex-only, and the retired four-step guidance never comes back.

/** The Pi backend's actual backendName (pi-agent.ts:4697). */
const PI_BACKEND_NAME = 'Polo AI Backend'

const PLAN_STAGES = [
  'Reconnoiter first',
  'Ask before assuming',
  'Write the plan with exactly these four elements',
  'Hand the plan over via',
]

const PLAN_FOUR_ELEMENTS = [
  'the goal (what outcome the user wants)',
  'a numbered step list',
  'the exact locations the work will touch',
  'how completion will be verified',
]

/** The retired Explore-era guidance the D7 rewrite replaced. */
const RETIRED_FOUR_STEP_GUIDANCE = [
  'Be decisive',
  'Ready for a plan?',
  'Recommended flow',
]

function promptFor(backendName: string): string {
  return getSystemPrompt(
    undefined,
    undefined,
    '/tmp/workspace',
    '/tmp/workspace',
    undefined,
    backendName,
  )
}

describe('POO-566 D7 plan workflow prompt — Pi backend', () => {
  const prompt = promptFor(PI_BACKEND_NAME)

  it('renders the four workflow stages', () => {
    for (const stage of PLAN_STAGES) {
      expect(prompt).toContain(stage)
    }
  })

  it('renders the four plan elements (goal / steps / locations / verification)', () => {
    for (const element of PLAN_FOUR_ELEMENTS) {
      expect(prompt).toContain(element)
    }
    expect(prompt).toContain('SubmitPlan')
  })

  it('carries no Codex-specific planning block and no Explore residue', () => {
    expect(prompt).not.toContain('Planning tools (Codex)')
    expect(prompt).not.toContain('Writing plan files (Codex)')
    expect(prompt).not.toContain('Explore')
  })
})

describe('POO-566 D7 plan workflow prompt — Codex backend', () => {
  const prompt = promptFor('Codex')

  it('renders the same four workflow stages', () => {
    for (const stage of PLAN_STAGES) {
      expect(prompt).toContain(stage)
    }
  })

  it('renders the four plan elements and the Codex planning block', () => {
    for (const element of PLAN_FOUR_ELEMENTS) {
      expect(prompt).toContain(element)
    }
    expect(prompt).toContain('Planning tools (Codex)')
    expect(prompt).toContain('Writing plan files (Codex)')
  })

  it('carries no retired four-step guidance and no Explore residue', () => {
    for (const retired of RETIRED_FOUR_STEP_GUIDANCE) {
      expect(prompt).not.toContain(retired)
    }
    expect(prompt).not.toContain('Explore')
  })
})
