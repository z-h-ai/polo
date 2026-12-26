import { mkdtempSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

/**
 * Hermetic config root for SessionManager-level suites — import for its SIDE
 * EFFECT only, as the test file's FIRST static import (no binding).
 *
 * `@polo-ai/shared/config/paths` captures CONFIG_DIR from
 * `process.env.POLO_AI_CONFIG_DIR` at module load. Without this header the
 * machine's real ~/.polo-ai (its adminUrl + admin-managed default connection)
 * leaks into the fixture, and the session-creation/send resolution chain
 * (createSession → resolveAssistantBackendContext) enters the Admin-managed
 * path that only the desktop Admin session owner (`registerAdminHandlers`)
 * can serve — the 'Admin session owner is unavailable' / 'Original assistant
 * compute scope is unavailable' cascade seen in the v0.99.0 sync gate.
 *
 * ESM evaluates static imports in declaration order, so importing this module
 * first guarantees the assignment below lands before any later import reaches
 * the shared config. `config-defaults.json` is then seeded synchronously,
 * because without it `loadConfigDefaults()` throws on every desktop send
 * (applyTurnInvocationSource → computeRenderUiEligibility). The seeded shape
 * MIRRORS `FALLBACK_CONFIG_DEFAULTS` (`packages/shared/src/config/storage.ts`)
 * — the same shape `syncConfigDefaults()` writes when no bundled assets dir
 * resolves (running `bun test` from the repo root resolves none) — and must be
 * kept in step with it like the other two-source mirrors (rule: the
 * permission-mode agreement test guards the trio). Do NOT import the constant
 * here instead: any `@polo-ai` import in this module breaks `bun test
 * --isolate` chunks — the package-resolved modules are cached across files, so
 * a later file's seeding can no-op on the cached instance while its own fresh
 * module graph captured THIS file's new root. No config.json is written, so
 * the fixture sees a fresh machine: no connections, therefore no admin-managed
 * default and no Admin-owner resolve on the session paths.
 *
 * Each importing file gets its OWN throwaway root (unconditional on purpose:
 * no coupling to another suite's root or cleanup); the directory is
 * intentionally not deleted at runtime — the file-edit `.isolated.ts` suites
 * leave theirs the same way.
 */
export const hermeticConfigRoot = mkdtempSync(join(tmpdir(), 'polo-hermetic-config-'))
process.env.POLO_AI_CONFIG_DIR = hermeticConfigRoot
writeFileSync(
  join(hermeticConfigRoot, 'config-defaults.json'),
  JSON.stringify({
    version: '1.0',
    description: 'Default configuration values for Polo AI',
    defaults: {
      notificationsEnabled: true,
      notificationSoundEnabled: true,
      autoUpdateEnabled: true,
      colorTheme: 'default',
      autoCapitalisation: false,
      sendMessageKey: 'enter',
      spellCheck: false,
      keepAwakeWhileRunning: true,
      richToolDescriptions: true,
      extendedPromptCache: false,
      contextStablePrefix: true,
      contextOnDemand: 'auto',
      browserToolEnabled: true,
      adminUrl: 'https://polo-admin.z-h-ai.com/',
      allowRemoteEvaluate: true,
      generativeUiInlineEnabled: true,
      generativeUiCanvasEnabled: true,
      errorReportingEnabled: true,
    },
    workspaceDefaults: {
      thinkingLevel: 'max',
      // Mirrors DEFAULT_PERMISSION_MODE / DEFAULT_CYCLABLE_PERMISSION_MODES
      // (agent/mode-types.ts) — kept in step with FALLBACK_CONFIG_DEFAULTS.
      permissionMode: 'allow-all',
      cyclablePermissionModes: ['safe', 'allow-all'],
      localMcpServers: { enabled: true },
    },
  }, null, 2),
  'utf-8',
)
