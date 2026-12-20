import { describe, expect, it } from 'bun:test'
import { Linter } from 'eslint'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const rule = require('../no-lucide-namespace-import.cjs')

function runRule(code: string, parser?: unknown) {
  // Flat config (ESLint 9), same shape the repo's eslint.config.mjs files use
  // — required anyway for the `import type` case, which needs the TS parser.
  const linter = new Linter({ configType: 'flat' })
  return linter.verify(code, {
    plugins: {
      'craft-icons': {
        rules: {
          'no-lucide-namespace-import': rule,
        },
      },
    },
    languageOptions: {
      ...(parser ? { parser: parser as never } : {}),
      ecmaVersion: 'latest',
      sourceType: 'module',
    },
    rules: {
      'craft-icons/no-lucide-namespace-import': 'error',
    },
  })
}

describe('no-lucide-namespace-import (shared rule: electron + ui + shared)', () => {
  it('flags a namespace import of lucide-react', () => {
    const messages = runRule("import * as Icons from 'lucide-react'\nconst x = Icons.Plus")
    expect(messages.length).toBe(1)
    expect(messages[0]?.message).toContain('Do not namespace-import')
  })

  it('flags the double-quoted variant', () => {
    const messages = runRule('import * as Icons from "lucide-react"')
    expect(messages.length).toBe(1)
  })

  it('allows named imports of lucide-react', () => {
    const messages = runRule("import { Plus, X } from 'lucide-react'")
    expect(messages.length).toBe(0)
  })

  it('allows namespace imports of other modules', () => {
    const messages = runRule("import * as React from 'react'")
    expect(messages.length).toBe(0)
  })

  it('ignores other modules with a similar name', () => {
    const messages = runRule("import * as Icons from 'lucide-react-dynamic'")
    expect(messages.length).toBe(0)
  })

  it('allows a TYPE-ONLY namespace import of lucide-react (erased at compile time)', () => {
    // `import type` is TypeScript syntax — needs the TS parser.
    const tsParser = require('@typescript-eslint/parser')
    const messages = runRule("import type * as Icons from 'lucide-react'\nconst x: Icons.Plus = null!", tsParser)
    expect(messages.length).toBe(0)
  })

  it('still flags a VALUE namespace import written with the TS parser', () => {
    const tsParser = require('@typescript-eslint/parser')
    const messages = runRule("import * as Icons from 'lucide-react'", tsParser)
    expect(messages.length).toBe(1)
  })
})
