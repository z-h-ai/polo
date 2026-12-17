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
 * By-name DYNAMIC icon lookup (`Icons[name]`) cannot be expressed as named
 * imports; the single such call site (app-menu/WorkbenchAccountMenu.tsx) keeps
 * the namespace import under an inline eslint-disable with that reason.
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
        const namespace = node.specifiers.find((specifier) => specifier.type === 'ImportNamespaceSpecifier')
        if (!namespace) return
        context.report({ node: namespace, messageId: 'namespaceImport' })
      },
    }
  },
}
