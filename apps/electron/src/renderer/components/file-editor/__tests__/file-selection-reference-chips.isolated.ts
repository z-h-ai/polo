/**
 * POO-450 U8 — FileSelectionReferenceChips.isolated: the two chip modes
 * (mirroring ElementReferenceChips).
 *
 * - draft mode: removable chips — clicking × removes exactly that reference
 *   and never touches the typed text;
 * - message mode: read-only chips with the file tooltip;
 * - empty input renders nothing.
 *
 * Run per-file:
 * `bun test ./apps/electron/src/renderer/components/file-editor/__tests__/file-selection-reference-chips.isolated.ts`
 */

import { afterEach, describe, expect, it, mock } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

if (typeof window === 'undefined') GlobalRegistrator.register()

const stubT = (key: string) => key
mock.module('react-i18next', () => ({
  useTranslation: () => ({ t: stubT }),
  Trans: ({ children }: { children?: unknown }) => children ?? null,
}))

const React = await import('react')
const { createElement } = React
const { render, cleanup, fireEvent } = await import('@testing-library/react')
const { FileSelectionReferenceChips } = await import('../FileSelectionReferenceChips')
import type { FileSelectionReference } from '@polo-ai/shared/protocol'

function makeReference(id: string, text: string): FileSelectionReference {
  return {
    id,
    fileName: 'notes.md',
    filePath: '/tmp/session/notes.md',
    format: 'text',
    anchor: { kind: 'whole-file' },
    text,
    locate: {},
  }
}

afterEach(() => {
  cleanup()
})

describe('FileSelectionReferenceChips (POO-450 U8)', () => {
  it('draft mode: chips render and a click removes exactly that reference', () => {
    const references = [makeReference('fsr-1', '第一处的文字'), makeReference('fsr-2', '第二处的文字')]
    const removed: string[] = []
    const { container } = render(
      createElement(FileSelectionReferenceChips, {
        references,
        mode: 'draft',
        onRemove: (id: string) => removed.push(id),
      }),
    )
    expect(container.querySelector('[data-testid="file-selection-draft-chips"]')).not.toBeNull()
    const removeSecond = container.querySelector('[data-testid="file-selection-draft-chip-remove-fsr-2"]') as HTMLButtonElement
    expect(removeSecond).not.toBeNull()
    fireEvent.click(removeSecond)
    expect(removed).toEqual(['fsr-2'])
  })

  it('message mode: read-only chips with no remove buttons', () => {
    const { container } = render(
      createElement(FileSelectionReferenceChips, {
        references: [makeReference('fsr-3', '已发送的引用')],
        mode: 'message',
      }),
    )
    expect(container.querySelector('[data-testid="file-reference-chips"]')).not.toBeNull()
    expect(container.querySelector('[data-testid^="file-selection-draft-chip-remove-"]')).toBeNull()
  })

  it('empty references render nothing', () => {
    const { container } = render(
      createElement(FileSelectionReferenceChips, { references: [], mode: 'draft', onRemove: () => {} }),
    )
    expect(container.firstElementChild).toBeNull()
  })
})
