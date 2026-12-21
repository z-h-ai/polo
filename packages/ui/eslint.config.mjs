/**
 * ESLint Configuration for UI Package
 *
 * Uses flat config format (ESLint 9+).
 * Enforces use of StyledDropdown wrappers instead of raw Radix primitives.
 */

import tsParser from '@typescript-eslint/parser'
import noHardcodedZIndex from './eslint-rules/no-hardcoded-z-index.cjs'
import noFloatingZTokensInIsland from './eslint-rules/no-floating-z-tokens-in-island.cjs'
import noNonstandardShadows from './eslint-rules/no-nonstandard-shadows.cjs'
import noLucideNamespaceImport from '../../eslint-rules/no-lucide-namespace-import.cjs'

export default [
  // Ignore patterns
  {
    ignores: [
      'dist/**',
      'node_modules/**',
    ],
  },

  // TypeScript/React files
  {
    files: ['src/**/*.{ts,tsx}'],
    languageOptions: {
      parser: tsParser,
      parserOptions: {
        ecmaVersion: 'latest',
        sourceType: 'module',
        ecmaFeatures: {
          jsx: true,
        },
      },
    },
    plugins: {
      'craft-styles': {
        rules: {
          'no-hardcoded-z-index': noHardcodedZIndex,
          'no-floating-z-tokens-in-island': noFloatingZTokensInIsland,
          'no-nonstandard-shadows': noNonstandardShadows,
        },
      },
      // Shared icon rule (repo-root eslint-rules/) — same registration as the
      // electron app (POO-414 R4).
      'craft-icons': {
        rules: {
          'no-lucide-namespace-import': noLucideNamespaceImport,
        },
      },
    },
    rules: {
      // Prevent direct Radix dropdown imports — use StyledDropdown wrappers instead
      'no-restricted-imports': ['error', {
        paths: [
          {
            name: '@radix-ui/react-dropdown-menu',
            message: 'Use StyledDropdownMenuContent, StyledDropdownMenuItem, etc. from components/ui/StyledDropdown instead.',
          },
        ],
      }],

      // Enforce centralized z-index token scale
      'craft-styles/no-hardcoded-z-index': 'error',

      // Enforce dedicated island z-index tokens in island components
      'craft-styles/no-floating-z-tokens-in-island': 'error',

      // Enforce approved shadow utility classes/tokens only
      'craft-styles/no-nonstandard-shadows': ['error', {
        allowedClasses: [
          'shadow-none',
          'shadow-xs',
          'shadow-minimal',
          'shadow-tinted',
          'shadow-thin',
          'shadow-middle',
          'shadow-strong',
          'shadow-panel-focused',
          'shadow-modal-small',
          'shadow-bottom-border',
          'shadow-bottom-border-thin',
        ],
        allowInlineNone: true,
      }],

      // POO-414 R4: namespace imports of lucide-react defeat tree-shaking.
      // Shared repo-root rule, same registration as the electron app.
      'craft-icons/no-lucide-namespace-import': 'error',
    },
  },

  // Temporary exceptions for unresolved shadow migrations.
  // POO-452 B2 (D2): ImageCardStack（shadow-[…] 已退 shadow-thin）移出例外表。
  // BrowserControls 例外未过期——Plan 勘误：该文件 :272 有内联 boxShadow，但那是
  // 地址栏聚焦环（0 0 0 1.5px var(--tb-focus-ring)，工具栏专属令牌），不是卡片
  // 阴影；换 shadow-minimal 会改聚焦反馈的颜色与宽度，超出本批「只去真阴影」范围。
  {
    files: [
      'src/components/ui/BrowserControls.tsx',
      'src/components/ui/__tests__/styled-dropdown.test.ts',
    ],
    rules: {
      'craft-styles/no-nonstandard-shadows': 'off',
    },
  },

  // Allow raw Radix import in the styled wrapper itself
  {
    files: ['src/components/ui/StyledDropdown.tsx'],
    rules: {
      'no-restricted-imports': 'off',
    },
  },
]
