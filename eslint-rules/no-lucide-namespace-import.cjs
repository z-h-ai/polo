/**
 * ESLint Rule: no-lucide-namespace-import (POO-414 R4)
 *
 * Bans namespace imports of `lucide-react` (`import * as Icons from 'lucide-react'`).
 * They defeat tree-shaking and pulled all ~1600 icon modules into the renderer's
 * first-screen static closure (10.18 MB baseline). Import exactly the icons a
 * file uses:
 *
 * Bad:
 *   import * as Icons from 'lucide-react'
 *   <Icons.Plus />
 *
 * Good:
 *   import { Plus, X } from 'lucide-react'
 *   <Plus />
 *
 * Lives at the repo-root eslint-rules/ so the electron app, packages/ui and
 * packages/shared register the SAME rule (review fix: it used to cover only
 * apps/electron/src).
 */

/** @type {import('eslint').Rule.RuleModule} */
module.exports = {
  meta: {
    type: 'problem',
    docs: {
      description:
        "Disallow namespace imports of 'lucide-react'. Import only the icons used — namespace imports pull every icon module into the renderer bundle.",
      category: 'Best Practices',
      recommended: true,
    },
    messages: {
      namespaceImport:
        "Do not namespace-import 'lucide-react'. Import only the icons this file uses: `import { Plus, X } from 'lucide-react'`.",
    },
    schema: [],
  },

  create(context) {
    return {
      ImportDeclaration(node) {
        if (node.source.value !== 'lucide-react') return
        // Type-only namespace imports (`import type * as Icons …`) are erased
        // at compile time — no runtime import exists, so tree-shaking is not
        // affected. Only VALUE namespace imports are banned.
        if (node.importKind === 'type') return
        const namespace = node.specifiers.find((specifier) => specifier.type === 'ImportNamespaceSpecifier')
        if (!namespace) return
        context.report({ node: namespace, messageId: 'namespaceImport' })
      },
    }
  },
}
