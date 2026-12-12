import { describe, it, expect } from 'bun:test'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

/**
 * POO-342: the shipped Generative UI guide must use the "app" naming (never
 * "canvas app"), point at the polo-create-app skill for the choice rules, and
 * state the third-party catalog status. The doc is copied verbatim into the
 * packaged resources, so it is pinned at the source.
 */
const DOC_PATH = fileURLToPath(new URL('../../../../../apps/electron/resources/docs/genui.md', import.meta.url))
const doc = readFileSync(DOC_PATH, 'utf-8')

describe('genui.md wording (POO-342)', () => {
  it('does not call the feature a canvas app — only the config key generativeUI.canvas keeps the word', () => {
    const withoutConfigKey = doc.replace(/generativeUI\.canvas/gi, '')
    // Narrowed to the wordings that mean this feature: a bare `canvas` could
    // legitimately name a future <canvas> element, so only the app wordings
    // (case-insensitive) are banned.
    for (const pattern of ['canvas app', 'canvas apps', 'Canvas App', 'Canvas Apps', 'open in canvas', 'show in canvas', '画布']) {
      expect(withoutConfigKey.toLowerCase()).not.toContain(pattern.toLowerCase())
    }
  })

  it('points at the polo-create-app skill for the choice rules', () => {
    expect(doc).toContain('polo-create-app')
    expect(doc).toContain('read it before your first `generate_app` call')
  })

  it('states that third-party component catalogs are not available', () => {
    expect(doc).toContain('Third-party component catalogs: not available.')
    expect(doc).toContain('only the seven builtin components above')
  })
})
