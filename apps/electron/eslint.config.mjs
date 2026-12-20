/**
 * ESLint Configuration for Electron App
 *
 * Uses flat config format (ESLint 9+).
 * Includes custom navigation rule to enforce navigate() usage.
 */

import tsParser from '@typescript-eslint/parser'
import tsPlugin from '@typescript-eslint/eslint-plugin'
import reactPlugin from 'eslint-plugin-react'
import reactHooksPlugin from 'eslint-plugin-react-hooks'
import noDirectNavigationState from './eslint-rules/no-direct-navigation-state.cjs'
import noLocalStorage from './eslint-rules/no-localstorage.cjs'
import noDirectPlatformCheck from './eslint-rules/no-direct-platform-check.cjs'
import noHardcodedPathSeparator from './eslint-rules/no-hardcoded-path-separator.cjs'
import noDirectFileOpen from './eslint-rules/no-direct-file-open.cjs'
import noInlineSourceAuthCheck from './eslint-rules/no-inline-source-auth-check.cjs'
import noHardcodedZIndex from './eslint-rules/no-hardcoded-z-index.cjs'
import noNonstandardShadows from './eslint-rules/no-nonstandard-shadows.cjs'
import noLucideNamespaceImport from '../../eslint-rules/no-lucide-namespace-import.cjs'

export default [
  // Ignore patterns
  {
    ignores: [
      'dist/**',
      'node_modules/**',
      'release/**',
      '*.cjs',
      'eslint-rules/**',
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
      '@typescript-eslint': tsPlugin,
      react: reactPlugin,
      'react-hooks': reactHooksPlugin,
      // Custom plugin for Polo AI rules
      'polo-ai': {
        rules: {
          'no-direct-navigation-state': noDirectNavigationState,
          'no-localstorage': noLocalStorage,
        },
      },
      // Custom plugin for platform detection rules
      'craft-platform': {
        rules: {
          'no-direct-platform-check': noDirectPlatformCheck,
        },
      },
      // Custom plugin for cross-platform path rules
      'craft-paths': {
        rules: {
          'no-hardcoded-path-separator': noHardcodedPathSeparator,
        },
      },
      // Custom plugin for link interceptor enforcement
      'craft-links': {
        rules: {
          'no-direct-file-open': noDirectFileOpen,
        },
      },
      // Custom plugin for source auth checks (shared with packages/shared)
      'craft-sources': {
        rules: {
          'no-inline-source-auth-check': noInlineSourceAuthCheck,
        },
      },
      // Custom style rules
      'craft-styles': {
        rules: {
          'no-hardcoded-z-index': noHardcodedZIndex,
          'no-nonstandard-shadows': noNonstandardShadows,
        },
      },
      // Custom icon rules
      'craft-icons': {
        rules: {
          'no-lucide-namespace-import': noLucideNamespaceImport,
        },
      },
    },
    settings: {
      react: {
        version: 'detect',
      },
    },
    rules: {
      // React Hooks rules
      'react-hooks/rules-of-hooks': 'error',
      'react-hooks/exhaustive-deps': 'warn',

      // Custom Polo AI rules
      'polo-ai/no-direct-navigation-state': 'error',
      'polo-ai/no-localstorage': 'warn',

      // Custom platform detection rule
      'craft-platform/no-direct-platform-check': 'error',

      // Custom cross-platform path rule
      'craft-paths/no-hardcoded-path-separator': 'warn',

      // Custom link interceptor rule — prevents bypassing in-app file preview
      'craft-links/no-direct-file-open': 'error',

      // Custom source auth check rule — use isSourceUsable() instead of inline checks
      'craft-sources/no-inline-source-auth-check': 'error',

      // Custom style rule — use z-index token scale instead of hardcoded literals
      'craft-styles/no-hardcoded-z-index': 'error',

      // Custom style rule — enforce approved shadow classes/tokens only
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

      // POO-414 R4: namespace imports of lucide-react defeat tree-shaking and
      // pulled every icon module into the first-screen renderer closure.
      'craft-icons/no-lucide-namespace-import': 'error',

      // Enforce centralized action registry for keyboard shortcuts
      'no-restricted-imports': ['error', {
        paths: [
          {
            name: 'react-hotkeys-hook',
            message: 'Use useAction from @/actions instead. See actions/index.ts'
          }
        ],
      }],
    },
  },

  // Temporary exceptions for unresolved shadow migrations.
  {
    files: [
      'src/renderer/components/ui/sortable-list.tsx',
      'src/main/browser-pane-manager.ts',
      'src/shared/browser-live-fx.ts',
      'src/renderer/components/KeyboardShortcutsDialog.tsx',
      'src/renderer/playground/**/*.{ts,tsx}',
    ],
    rules: {
      'craft-styles/no-nonstandard-shadows': 'off',
    },
  },

  // Enforce backend abstraction boundary in Electron main process.
  {
    files: ['src/main/**/*.{ts,tsx}'],
    rules: {
      'no-restricted-imports': ['error', {
        paths: [
          {
            name: '@polo-ai/shared/codex',
            message: 'Use provider-agnostic APIs from @polo-ai/shared/agent/backend instead.',
          },
          {
            name: '@polo-ai/shared/agent/claude-agent',
            message: 'Provider backends must stay behind @polo-ai/shared/agent/backend.',
          },
          {
            name: '@polo-ai/shared/agent/pi-agent',
            message: 'Provider backends must stay behind @polo-ai/shared/agent/backend.',
          },
        ],
      }],
    },
  },

  // Keep the renderer bundle free of main-process-only shared modules. The
  // support report client builds on AdminClient, whose dependency chain reaches
  // the credential store (koffi) and the config file storage; importing it from
  // the renderer fails the Vite build. The renderer uses the contract entry.
  // POO-403 R1: the skills barrel has the same failure mode — it re-exports
  // storage.ts/bundled.ts, whose chain reaches the koffi native plugin. Type
  // imports are erased at compile time, so they stay allowed; constants and
  // types come from the leaf @polo-ai/shared/skills/types subpath instead.
  {
    files: ['src/renderer/**/*.{ts,tsx}'],
    // POO-403 R1: bun test files never go through the Vite renderer bundle, so
    // the koffi-chain rationale below does not apply to them; they may keep
    // importing values from shared barrels.
    ignores: ['**/__tests__/**', '**/*.test.ts', '**/*.isolated.ts', '**/*.isolated.tsx'],
    rules: {
      'no-restricted-imports': ['error', {
        paths: [
          {
            name: '@polo-ai/shared/support/report-client',
            message: 'Submission runs in the main process. Import the contract from @polo-ai/shared/support instead.',
          },
          {
            name: '@polo-ai/shared/skills',
            allowTypeImports: true,
            message: 'The skills barrel pulls storage.ts/bundled.ts into the renderer bundle (koffi) and fails the Vite build. Import constants and types from @polo-ai/shared/skills/types instead.',
          },
        ],
      }],
    },
  },

  // POO-422 review: the preload import graph must stay on zod-free leaf
  // modules. The three barrels below re-export the whole protocol schema
  // chain (zod) or the server.ts ws/http chain onto the preload startup
  // path, so RUNTIME imports of them are banned in preload/ and transport/;
  // type imports are erased by esbuild and stay allowed (POO-403 R1
  // precedent). The built-artifact side of this rule is the zod gate in
  // scripts/assert-production-electron-output.ts; the three src/transport
  // facade files (index/server/codec) exist to re-export the server-core
  // barrel for the MAIN process and are not on the preload graph, so they
  // are exempt.
  {
    files: ['src/preload/**/*.{ts,tsx}', 'src/transport/**/*.{ts,tsx}'],
    ignores: [
      '**/__tests__/**',
      '**/*.test.ts',
      '**/*.isolated.ts',
      '**/*.isolated.tsx',
      'src/transport/index.ts',
      'src/transport/server.ts',
      'src/transport/codec.ts',
    ],
    rules: {
      'no-restricted-imports': ['error', {
        paths: [
          {
            name: '../shared/types',
            allowTypeImports: true,
            message: 'The electron shared/types barrel re-exports the whole protocol schema chain (zod) onto the preload startup path. Import values from the zod-free leaf (e.g. ../shared/shell-channels, @polo-ai/shared/protocol/channels|types); type-only imports are fine.',
          },
          {
            name: '@polo-ai/shared/protocol',
            allowTypeImports: true,
            message: 'The protocol barrel re-exports the whole zod schema chain onto the preload startup path. Import from the leaves (@polo-ai/shared/protocol/channels|routing|types); type-only imports are fine.',
          },
          {
            name: '@polo-ai/server-core/transport',
            allowTypeImports: true,
            message: 'The server-core transport barrel re-exports server.ts (ws + node:http/https) onto the preload startup path. Import from the leaves (@polo-ai/server-core/transport/client|capabilities|browser-capability|types); type-only imports are fine.',
          },
        ],
      }],
    },
  },

  // Keep main model fetchers provider-agnostic (delegate to shared backend APIs only).
  {
    files: ['src/main/model-fetchers/**/*.{ts,tsx}'],
    rules: {
      'no-restricted-syntax': ['error',
        {
          selector: "CallExpression[callee.name='fetch']",
          message: 'Do not call provider APIs directly in Electron model fetchers. Delegate to fetchBackendModels() from @polo-ai/shared/agent/backend.',
        },
        {
          selector: "ImportDeclaration[source.value='@anthropic-ai/claude-agent-sdk']",
          message: 'Provider SDK usage must stay in backend drivers under packages/shared/src/agent/backend/internal/drivers.',
        },
        {
          selector: "ImportDeclaration[source.value='@mariozechner/pi-ai']",
          message: 'Provider SDK usage must stay in backend drivers under packages/shared/src/agent/backend/internal/drivers.',
        },
        {
          selector: "ImportDeclaration[source.value='@mariozechner/pi-coding-agent']",
          message: 'Provider SDK usage must stay in backend drivers under packages/shared/src/agent/backend/internal/drivers.',
        },
      ],
    },
  },
]
