import { describe, expect, it } from 'bun:test'
import { Linter } from 'eslint'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const rule = require('../no-lucide-namespace-import.cjs')

function runRule(code: string) {
  const linter = new Linter({ configType: 'eslintrc' })
  linter.defineRule('craft-icons/no-lucide-namespace-import', rule)

  return linter.verify(code, {
    parserOptions: {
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
})
