/**
 * POO-304 U3 (D12, Q9-A) — the @ project-asset chip's OPEN affordance, in
 * isolation: with `onOpen` a resolved message-mode chip renders as a BUTTON
 * whose LOOK is unchanged (the hover adds only the light surface + pointer —
 * `cursor-pointer hover:bg-foreground/[0.04]`), the click carries the whole
 * reference (assetId + referenced version + name); FAILED chips stay inert
 * spans (they never promised a working reference); draft mode never opens;
 * without `onOpen` everything renders exactly as before.
 *
 * Run per-file:
 * `bun test ./apps/electron/src/renderer/components/project-context/__tests__/ProjectAssetChip.open.isolated.tsx`
 */

import { afterEach, describe, expect, it, mock } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

if (typeof window === 'undefined') {
  GlobalRegistrator.register({
    settings: {
      navigator: {
        userAgent:
          'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
      },
    },
  })
}

const stubT = (key: string) => key
mock.module('react-i18next', () => ({
  useTranslation: () => ({ t: stubT }),
  Trans: ({ children }: any) => children ?? null,
}))

const { render, cleanup, screen, fireEvent } = await import('@testing-library/react')
const { createElement } = await import('react')
const { ProjectAssetChip } = await import('../ProjectAssetChip')

type ProjectAssetReferenceLike = {
  assetId: string
  version: number
  name: string
  status: 'ok' | 'missing' | 'stale' | 'failed'
  snippet: string | null
}

function reference(partial: Partial<ProjectAssetReferenceLike> & { assetId: string }): ProjectAssetReferenceLike {
  return {
    version: 2,
    name: `File ${partial.assetId}`,
    status: 'ok',
    snippet: null,
    ...partial,
  }
}

afterEach(() => { cleanup() })

describe('POO-304 U3: the chip opens the preview (Q9-A)', () => {
  it('with onOpen a resolved chip renders as a button carrying the hover affordance', () => {
    render(createElement(ProjectAssetChip, {
      references: [reference({ assetId: 'a-1' })],
      mode: 'message',
      onOpen: () => {},
    }))
    const chip = screen.getByTestId('project-asset-ref-open-a-1')
    expect(chip.tagName).toBe('BUTTON')
    expect(chip.className).toContain('cursor-pointer')
    expect(chip.className).toContain('hover:bg-foreground/[0.04]')
    // The LOOK is otherwise unchanged: name + version chip content intact.
    expect(chip.textContent).toContain('File a-1')
    expect(chip.textContent).toContain('v2')
  })

  it('the click carries the whole reference (assetId + referenced version + name)', () => {
    const opened: Array<Record<string, unknown>> = []
    render(createElement(ProjectAssetChip, {
      references: [reference({ assetId: 'a-1', version: 3, name: '需求说明.md' })],
      mode: 'message',
      onOpen: (reference) => opened.push({ ...reference }),
    }))
    fireEvent.click(screen.getByTestId('project-asset-ref-open-a-1'))
    expect(opened).toEqual([{ assetId: 'a-1', version: 3, name: '需求说明.md', status: 'ok', snippet: null }])
  })

  it('a FAILED chip stays an inert span even with onOpen (it never resolved)', () => {
    render(createElement(ProjectAssetChip, {
      references: [reference({ assetId: 'a-x', status: 'missing' })],
      mode: 'message',
      onOpen: () => {},
    }))
    expect(screen.queryByTestId('project-asset-ref-open-a-x')).toBeNull()
    const chip = screen.getByTestId('project-asset-reference-chips').querySelector('span')!
    expect(chip.className).not.toContain('cursor-pointer')
    expect(chip.textContent).toContain('projectContext.referenceStatus.missing')
  })

  it('draft mode never opens (the composer chips stay removable spans)', () => {
    render(createElement(ProjectAssetChip, {
      references: [reference({ assetId: 'a-1' })],
      mode: 'draft',
      onOpen: () => {},
      onRemove: () => {},
    }))
    expect(screen.queryByTestId('project-asset-ref-open-a-1')).toBeNull()
    expect(screen.getByTestId('project-asset-draft-chip-remove-a-1')).toBeTruthy()
  })

  it('without onOpen the message chips render as before (no button, no hover affordance)', () => {
    render(createElement(ProjectAssetChip, {
      references: [reference({ assetId: 'a-1' })],
      mode: 'message',
    }))
    expect(screen.queryByTestId('project-asset-ref-open-a-1')).toBeNull()
    const chip = screen.getByTestId('project-asset-reference-chips').querySelector('span')!
    expect(chip.className).not.toContain('cursor-pointer')
    expect(chip.textContent).toContain('File a-1')
  })
})
