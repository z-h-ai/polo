import { describe, expect, it } from 'bun:test'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AUDIT_PRODUCING_MODES, LEGAL_MODES } from '../release-validation-modes'
import { findPiAgentImageMarkerProblems } from '../assert-production-electron-output'

const root = join(import.meta.dir, '..', '..')
const read = (relativePath: string) => readFileSync(join(root, relativePath), 'utf8')

describe('Electron final artifact validation pipeline', () => {
  // The session MCP sidecar was removed from the product (POO-53): every
  // packaging/validator entry point must agree on its deletion, and the Pi
  // agent server must remain the staged subprocess bundle. A regression here
  // must fail on ALL THREE platform entry points (Docker, macOS/Linux shell,
  // Windows PowerShell) — not just the one a local build happens to exercise.
  it('keeps the removed session-mcp-server sidecar out of every packaging entry point', () => {
    const dockerfile = read('Dockerfile.server')
    expect(dockerfile).not.toContain('session-mcp-server')
    expect(dockerfile).toContain('packages/pi-agent-server/package.json')
    // The Docker build routes through the SHARED build args entry — it must
    // never re-declare a bun target (that would crash the Node production host).
    expect(dockerfile).toContain('cd packages/pi-agent-server && bun run build')
    expect(dockerfile).toContain('scripts/build/build-pi-agent-server.ts')
    expect(dockerfile).not.toContain('--target bun')
    expect(dockerfile).not.toContain('--target=bun')

    const unixValidator = read('apps/electron/scripts/validate-final-artifacts.sh')
    // The shell validator mentions the sidecar ONLY inside its removal
    // check — never as a staged or required artifact path.
    expect((unixValidator.match(/session-mcp-server/g) ?? []).length).toBe(3)
    expect(unixValidator).toContain('still contains the removed session-mcp-server sidecar')
    expect(unixValidator).not.toContain('resources/session-mcp-server/index.js')
    expect(unixValidator).toContain('resources/pi-agent-server/index.js')

    const windowsValidator = read('apps/electron/scripts/validate-final-artifacts.ps1')
    expect(windowsValidator).not.toContain('sessionServerPath')
    expect(windowsValidator).not.toContain('resources\\session-mcp-server\\index.js')
    expect(windowsValidator).toContain('removed session-mcp-server sidecar')
    expect(windowsValidator).toContain('pi-agent-server')

    const builderManifest = read('apps/electron/electron-builder.yml')
    expect(builderManifest).not.toContain('resources/session-mcp-server')
    expect(builderManifest).toContain('resources/pi-agent-server/**/*')

    // The repo-wide source tree must not resurrect the sidecar: only the
    // mandated spawn-spec leaf contract may name it (as a contract comment).
    for (const file of [
      'scripts/build-server.ts',
      'scripts/build/common.ts',
      'scripts/electron-build-main.ts',
      'scripts/electron-dev.ts',
      'scripts/prepare-platform-runtime.ts',
      'packages/server-core/src/sessions/SessionManager.ts',
      'packages/shared/src/agent/backend/internal/runtime-resolver.ts',
    ]) {
      expect(read(file)).not.toContain('session-mcp-server')
    }
  })

  it('makes final container smoke a builder gate', () => {
    const builder = read('apps/electron/electron-builder.yml')
    const hook = read('apps/electron/scripts/afterAllArtifactBuild.cjs')

    expect(builder).toContain('afterAllArtifactBuild: scripts/afterAllArtifactBuild.cjs')
    expect(hook).toContain('validate-final-artifacts.sh')
    expect(hook).toContain('validate-final-artifacts.ps1')
    expect(hook).toContain("POLO_AI_ARTIFACT_VALIDATION_MODE || 'smoke'")
    expect(hook).toContain('POLO_AI_PREVIOUS_ARTIFACT')
    expect(hook).toContain('full artifact validation requires')
    expect(hook).toContain("'notarytool', 'submit'")
    expect(hook).toContain("'stapler', 'staple'")
    expect(hook).toContain('outer macOS DMG')
    expect(hook).toContain('final artifact validation failed')
  })

  it('validates final Unix containers and real cross-version lifecycle mode', () => {
    const validator = read('apps/electron/scripts/validate-final-artifacts.sh')

    expect(validator).toContain('Polo-AI-${ARCH}.dmg')
    expect(validator).toContain('Polo-AI-${ARCH}.zip')
    expect(validator).toContain('hdiutil attach')
    expect(validator).toContain('ditto -x -k')
    expect(validator).toContain('--appimage-extract')
    expect(validator).toContain('Full validation requires --previous-artifact')
    expect(validator).toContain('POLO_AI_INSTALL_ARTIFACT')
    expect(validator).toContain('bash "$INSTALL_SCRIPT"')
    expect(validator).toContain('bash "$UNINSTALL_SCRIPT"')
    expect(validator).toContain('--polo-terminal-integration install')
    expect(validator).toContain('--polo-terminal-integration uninstall')
    expect(validator).toContain('test_macos_settings_integration "$installed_app"')
    expect(validator).toContain('validate_legacy_app_bundle')
    expect(validator).toContain('previous ZIP preflight (POO-14)')
    expect(validator).toContain('previous AppImage preflight (POO-14)')
    expect(validator).toContain('app/dist/cli/artifact-manifest.json')
    expect(validator).toContain('validate-legacy-electron-layout.ts')
    expect(validator).toContain('legacy container contract passed')
    expect(validator).toContain('POLO_AI_PREVIOUS_INSTALL_SCRIPT')
    expect(validator).toContain('run_previous_release_installer')
    expect(validator).toContain('bash "$PREVIOUS_INSTALL_SCRIPT"')
    expect(validator).toContain('POLO_AI_LEGACY_ARTIFACT')
    expect(validator).toContain('Previous artifact version must differ')
    expect(validator).toContain('"$uv" --version')
    expect(validator).toContain('runtime-manifest.json')
    expect(validator).toContain('uv-runtime-lock.json')
    expect(validator).toContain('linux-terminal-integration.sh')
    expect(validator).toContain('Pinned uv runtime manifest mismatch')
    expect(validator).toContain('mode=smoke acceptance=development-only')
    expect(validator).toContain('Full macOS validation requires the release Team ID')
    expect(validator).toContain('validate_macos_release_identity')
    expect(validator).toContain('validate_macos_dmg_release_identity')
    expect(validator).not.toContain('codesign --verify --strict "$dmg"')
    expect(validator).not.toContain('macos_team_id "$dmg"')
    expect(validator).toContain('A DMG is not a code object')
    expect(validator).toContain('spctl --assess --type open --context context:primary-signature')
    expect(validator).toContain('macOS DMG Gatekeeper assessment:')
    // v0.19.0 wraps stapler validation in the macos_stapler_validate retry
    // helper (Apple ticket-service flake); both containers go through it.
    expect(validator).toContain('macos_stapler_validate "$dmg"')
    expect(validator).toContain('xcrun stapler validate "$target"')
    expect(validator).toContain('for attempt in 1 2 3')
    expect(validator).toContain('A valid stapled Apple ticket')
    expect(validator).toContain('verify-macos-dmg')
    expect(validator).toContain('--label "DMG outer"')
    expect(validator).toContain('codesign --verify --strict --deep "$app_bundle"')
    expect(validator).toContain('spctl --assess --type execute')
    expect(validator).toContain('macos_stapler_validate "$app_bundle"')
    expect(validator).toContain('release-signing-contract.ts')
    expect(validator).toContain('release-signing-audit-')
    expect(validator).toContain('polo --help')
    expect(validator).toContain('run_packaged_headless_lifecycle')
    expect(validator).toContain('--base-url')
    expect(validator).toContain("-C '$workspace' --verbose")
    expect(validator).not.toContain("--workspace-dir '$workspace'")
    expect(validator).toContain("'hello'")
    expect(validator).toContain('polo-run-server-*')
    expect(validator).not.toContain('POLO_AI_E2E_RUN_PROBE')
    expect(validator).toContain('polo app')
    expect(validator).toContain('POLO_AI_RUNTIME_DISCOVERY_FILE')
    expect(validator).toContain('launchctl setenv POLO_AI_RUNTIME_DISCOVERY_FILE')
    expect(validator).toContain('test "$focused_app_pid" = "$initial_app_pid"')
    expect(validator).toContain('wait_for_macos_frontmost_state "$initial_app_pid" "cold-launch" true')
    expect(validator).toContain('/usr/bin/open -a Finder "$test_home"')
    expect(validator).toContain('wait_for_macos_frontmost_state "$focused_app_pid" "second-polo-app-focus" true')
    expect(validator).toContain('transition=unavailable continuing=true')
    expect(validator).toContain('transition=restored')
    expect(validator).toContain('macos-focus-state phase=')
    expect(validator).toContain('macos-running-app-state.jxa')
    expect(validator).not.toContain('POLO_AI_E2E_DIRECT_APP')
    expect(validator).toContain('polo sessions')
    expect(validator).toContain('user-owned')
    expect(validator).toContain('"$shell_path" -lic "cd \\"\\$HOME\\"')
    expect(validator).toContain(
      'PATH="$installer_shim:/usr/bin:/bin:/usr/sbin:/sbin" \\\n    POLO_AI_INSTALL_ARTIFACT="$current_install"',
    )
    expect(validator).toContain(
      'PATH="/usr/bin:/bin:/usr/sbin:/sbin" \\\n    POLO_AI_TERMINAL_HOME="$integration_home"',
    )
    expect(validator).toContain('Packaged polo run failed:')
    expect(validator).toContain('cat "$run_output" >&2')
    expect(validator).toContain('macOS terminal integration install did not become ready:')
    expect(validator).toContain('macOS terminal integration uninstall left managed state:')
  })

  // POO-318 release-gate regression: the document-text worker check must sit
  // behind the require_preloads gate next to the preload artifacts. The
  // previous-release upgrade preflights call validate_app_bundle with
  // require_preloads=false, and every published predecessor before v0.56.0
  // lacks the worker chunk — an unconditional check turns every
  // cross-version release validation into a guaranteed failure.
  it('requires the POO-318 document-text worker chunk only for the current release, never for a previous-release preflight', () => {
    const validator = read('apps/electron/scripts/validate-final-artifacts.sh')
    const lines = validator.split('\n')

    // STRUCTURAL: the worker check must live between the require_preloads
    // gate opening and the `fi` that MATCHES it. The matching `fi` is found
    // by keyword pairing — every trimmed `if ...; then` line increments the
    // depth, every standalone `fi` decrements it (`for`/`done` are
    // transparent). "The next fi" is the preload loop's inner `fi` and too
    // fragile.
    const gateIndex = lines.findIndex((line) => line.trim() === 'if [ "$require_preloads" = "true" ]; then')
    expect(gateIndex).toBeGreaterThan(-1)
    let closingIndex = -1
    let depth = 1
    for (let index = gateIndex + 1; index < lines.length; index += 1) {
      const line = lines[index].trim()
      if (/^if .*; ?then$/.test(line)) depth += 1
      if (line === 'fi') {
        depth -= 1
        if (depth === 0) {
          closingIndex = index
          break
        }
      }
    }
    expect(closingIndex).toBeGreaterThan(gateIndex)

    const workerCheck = 'if [ ! -s "$app_root/dist/document-text-worker.cjs" ]; then'
    // Exactly ONE occurrence, and the single hit must sit inside the gate:
    // a merge leftover that leaves an unconditional duplicate outside the
    // gate stays invisible to a first-hit-only findIndex assertion.
    const workerIndices = lines.reduce<number[]>(
      (indices, line, index) => (line.trim() === workerCheck ? [...indices, index] : indices),
      [],
    )
    expect(workerIndices.length).toBe(1)
    expect(workerIndices[0]).toBeGreaterThan(gateIndex)
    expect(workerIndices[0]).toBeLessThan(closingIndex)

    // POO-413: the bootstrap entry joins the same gate with the same shape —
    // exactly ONE check, inside the gate (previous-release preflights pass
    // false; predecessors carry no entry.cjs).
    const entryCheck = 'if [ ! -s "$app_root/dist/entry.cjs" ]; then'
    const entryIndices = lines.reduce<number[]>(
      (indices, line, index) => (line.trim() === entryCheck ? [...indices, index] : indices),
      [],
    )
    expect(entryIndices.length).toBe(1)
    expect(entryIndices[0]).toBeGreaterThan(gateIndex)
    expect(entryIndices[0]).toBeLessThan(closingIndex)

    // PINS behind "the current artifact is still checked": the gate must
    // default ON (5th positional arg), and both previous-release preflight
    // call sites (macOS previous ZIP, Linux previous AppImage) must pass it
    // false — exactly those two.
    expect(validator).toContain('local require_preloads="${5:-true}"')
    expect(validator.split('"$previous_resources" false false false').length - 1).toBe(2)

    // BEHAVIORAL: extract the gate verbatim and execute it under real bash
    // with label/app_root/require_preloads supplied through the environment,
    // the same way validate_app_bundle receives them.
    const gateScript = ['gate() {', ...lines.slice(gateIndex, closingIndex + 1), '}', 'gate', ''].join('\n')
    const tempRoot = mkdtempSync(join(tmpdir(), 'polo-document-text-worker-gate-'))
    const gatePath = join(tempRoot, 'gate.sh')
    writeFileSync(gatePath, gateScript)
    const runGate = (appRoot: string, requirePreloads: string) =>
      Bun.spawnSync(['bash', gatePath], {
        env: {
          ...process.env,
          label: 'gate probe',
          app_root: appRoot,
          require_preloads: requirePreloads,
        },
        stdout: 'pipe',
        stderr: 'pipe',
        timeout: 30000,
      })
    try {
      // Previous-release shape: NO preload artifacts and NO worker chunk at
      // all — the upgrade preflight must pass such a container.
      const previousAppRoot = join(tempRoot, 'previous-app')
      mkdirSync(previousAppRoot, { recursive: true })
      const previous = runGate(previousAppRoot, 'false')
      expect(previous.exitCode).toBe(0)
      expect(previous.stdout.toString()).not.toContain('document-text worker')
      expect(previous.stderr.toString()).not.toContain('document-text worker')

      // Current-release shape: all five preloads present, worker chunk
      // missing — the gate must fail on exactly the worker artifact.
      const currentAppRoot = join(tempRoot, 'current-app', 'app')
      const distDir = join(currentAppRoot, 'dist')
      mkdirSync(distDir, { recursive: true })
      for (const preload of [
        'bootstrap-preload.cjs',
        'app-sdk-preload.cjs',
        'browser-toolbar-preload.cjs',
        'browser-overlay-preload.cjs',
        'browser-file-tab-preload.cjs',
      ]) {
        writeFileSync(join(distDir, preload), 'preload sentinel')
      }
      const current = runGate(currentAppRoot, 'true')
      expect(current.exitCode).not.toBe(0)
      expect(current.stderr.toString()).toContain('is missing a non-empty document-text worker artifact')
      // The failure is the worker check itself, not an earlier preload miss.
      expect(current.stderr.toString()).not.toContain('Electron preload artifact')

      // Current-release shape, worker fixed but the POO-413 bootstrap entry
      // missing — the gate names the entry artifact next.
      writeFileSync(join(distDir, 'document-text-worker.cjs'), 'worker sentinel')
      const missingEntry = runGate(currentAppRoot, 'true')
      expect(missingEntry.exitCode).not.toBe(0)
      expect(missingEntry.stderr.toString()).toContain('is missing a non-empty bootstrap entry artifact')

      // Current-release shape, complete: the five preloads, the worker chunk
      // AND the bootstrap entry all present with require_preloads=true — the
      // gate passes without any diagnostic.
      writeFileSync(join(distDir, 'entry.cjs'), 'bootstrap entry sentinel')
      const complete = runGate(currentAppRoot, 'true')
      expect(complete.exitCode).toBe(0)
      expect(complete.stderr.toString()).not.toContain('missing')
    } finally {
      rmSync(tempRoot, { recursive: true, force: true })
    }
  })

  // POO-399 release-gate regression: the photon image-library wasm check
  // must sit behind the require_run_helpers gate next to the pi agent bundle
  // check. Previous-release upgrade preflights call validate_app_bundle with
  // require_run_helpers=false, and every published predecessor lacks the
  // wasm — an unconditional check would fail every cross-version release
  // validation (the same failure class the POO-318 worker-chunk gate covers).
  it('requires the POO-399 image-library wasm only for the current release, never for a previous-release preflight', () => {
    const validator = read('apps/electron/scripts/validate-final-artifacts.sh')
    const lines = validator.split('\n')

    // STRUCTURAL: the wasm check must live inside the require_run_helpers
    // gate (between its opening and the `fi` that MATCHES it, found by
    // keyword pairing — same algorithm as the POO-318 test above).
    const gateIndex = lines.findIndex((line) => line.trim() === 'if [ "$require_run_helpers" = "true" ]; then')
    expect(gateIndex).toBeGreaterThan(-1)
    let closingIndex = -1
    let depth = 1
    for (let index = gateIndex + 1; index < lines.length; index += 1) {
      const line = lines[index].trim()
      if (/^if .*; ?then$/.test(line)) depth += 1
      if (line === 'fi') {
        depth -= 1
        if (depth === 0) {
          closingIndex = index
          break
        }
      }
    }
    expect(closingIndex).toBeGreaterThan(gateIndex)
    const wasmCheck = 'photon_rs_bg.wasm'
    const gateBody = lines.slice(gateIndex, closingIndex + 1).join('\n')
    expect(gateBody).toContain(wasmCheck)
    // Exactly one wasm mention inside the gate body (the local assignment
    // feeding both messages via $photon_wasm).
    expect((gateBody.match(new RegExp(wasmCheck.replaceAll('.', '\\.'), 'g')) ?? []).length).toBe(1)

    // BEHAVIORAL: extract the gate verbatim and execute it under real bash
    // with label/app_root/require_run_helpers supplied through the
    // environment, the same way validate_app_bundle receives them.
    const gateScript = ['gate() {', ...lines.slice(gateIndex, closingIndex + 1), '}', 'gate', ''].join('\n')
    const tempRoot = mkdtempSync(join(tmpdir(), 'polo-image-library-gate-'))
    const gatePath = join(tempRoot, 'gate.sh')
    writeFileSync(gatePath, gateScript)
    const runGate = (appRoot: string, requireRunHelpers: string) =>
      Bun.spawnSync(['bash', gatePath], {
        env: {
          ...process.env,
          label: 'gate probe',
          app_root: appRoot,
          require_run_helpers: requireRunHelpers,
        },
        stdout: 'pipe',
        stderr: 'pipe',
        timeout: 30000,
      })
    try {
      const stagedIndex = (appRoot: string) => join(appRoot, 'resources', 'pi-agent-server', 'index.js')
      const stagedWasm = (appRoot: string) => join(appRoot, 'resources', 'pi-agent-server', 'photon_rs_bg.wasm')

      // Previous-release shape: NO pi bundle helpers at all — the gate off
      // must pass such a container without mentioning the image library.
      const previousAppRoot = join(tempRoot, 'previous-app')
      mkdirSync(join(previousAppRoot, 'resources', 'pi-agent-server'), { recursive: true })
      const gateOff = runGate(previousAppRoot, 'false')
      expect(gateOff.exitCode).toBe(0)
      expect(gateOff.stdout.toString()).not.toContain('image-library')
      expect(gateOff.stderr.toString()).not.toContain('image-library')

      // Current-release shape: bundle present, wasm missing — the gate must
      // fail with the missing-artifact message naming the exact path.
      const currentAppRoot = join(tempRoot, 'current-app', 'app')
      mkdirSync(join(currentAppRoot, 'resources', 'pi-agent-server'), { recursive: true })
      writeFileSync(stagedIndex(currentAppRoot), 'pi bundle sentinel')
      const missing = runGate(currentAppRoot, 'true')
      expect(missing.exitCode).not.toBe(0)
      expect(missing.stderr.toString()).toContain('is missing required Pi agent image-library artifact')
      expect(missing.stderr.toString()).toContain(stagedWasm(currentAppRoot))

      // Current-release shape, EMPTY wasm — the empty-artifact message.
      writeFileSync(stagedWasm(currentAppRoot), '')
      const empty = runGate(currentAppRoot, 'true')
      expect(empty.exitCode).not.toBe(0)
      expect(empty.stderr.toString()).toContain('has an empty Pi agent image-library artifact')

      // Current-release shape, complete — the gate passes silently.
      writeFileSync(stagedWasm(currentAppRoot), 'photon wasm sentinel')
      const complete = runGate(currentAppRoot, 'true')
      expect(complete.exitCode).toBe(0)
      expect(complete.stderr.toString()).not.toContain('image-library')
    } finally {
      rmSync(tempRoot, { recursive: true, force: true })
    }
  })

  // POO-399: the Windows validator mirrors the Unix gate. The file must keep
  // its UTF-8 BOM (CI parses it with Windows PowerShell before running it),
  // the check must stay inside Test-InstalledContainer's $RequireRunHelpers
  // gate, and Test-LegacyInstalledContainer must NOT require the artifact —
  // published predecessors predate it and the upgrade preflight uses that
  // function.
  it('keeps the POO-399 image-library wasm check inside the current-release Windows gate only', () => {
    const validator = read('apps/electron/scripts/validate-final-artifacts.ps1')
    const validatorBytes = readFileSync(join(root, 'apps/electron/scripts/validate-final-artifacts.ps1'))

    // BOM still present.
    expect(validatorBytes.subarray(0, 3).toString('hex')).toBe('efbbbf')

    // The wasm path and both verbatim messages exist.
    expect(validator).toContain('resources\\pi-agent-server\\photon_rs_bg.wasm')
    expect(validator).toContain('Installed NSIS container is missing the Pi agent image-library artifact')
    expect(validator).toContain('Installed NSIS container has an empty Pi agent image-library artifact')

    // The check lives inside Test-InstalledContainer's $RequireRunHelpers
    // gate: brace-match the gate opening to its closing brace.
    const containerStart = validator.indexOf('function Test-InstalledContainer')
    expect(containerStart).toBeGreaterThan(-1)
    const gateOpening = validator.indexOf('if ($RequireRunHelpers) {', containerStart)
    expect(gateOpening).toBeGreaterThan(-1)
    let gateDepth = 0
    let gateClosing = -1
    for (let index = validator.indexOf('{', gateOpening); index < validator.length; index += 1) {
      const char = validator[index]
      if (char === '{') gateDepth += 1
      else if (char === '}') {
        gateDepth -= 1
        if (gateDepth === 0) {
          gateClosing = index
          break
        }
      }
    }
    expect(gateClosing).toBeGreaterThan(gateOpening)
    const gateBody = validator.slice(gateOpening, gateClosing)
    expect(gateBody).toContain('photon_rs_bg.wasm')
    expect(gateBody).toContain('is missing the Pi agent image-library artifact')
    expect(gateBody).toContain('has an empty Pi agent image-library artifact')

    // Exactly one wasm mention in the whole file — the current-release gate.
    expect((validator.match(/photon_rs_bg\.wasm/g) ?? []).length).toBe(1)

    // Test-LegacyInstalledContainer must NOT require the wasm: extract the
    // function body (up to the next top-level function) and assert absence.
    const legacyStart = validator.indexOf('function Test-LegacyInstalledContainer')
    expect(legacyStart).toBeGreaterThan(-1)
    const nextFunction = validator.indexOf('\nfunction ', legacyStart)
    const legacyBody = nextFunction === -1
      ? validator.slice(legacyStart)
      : validator.slice(legacyStart, nextFunction)
    expect(legacyBody).not.toContain('photon_rs_bg.wasm')
  })

  it('validates the installed NSIS container and real previous-to-current lifecycle', () => {
    const validator = read('apps/electron/scripts/validate-final-artifacts.ps1')
    const validatorBytes = readFileSync(join(root, 'apps/electron/scripts/validate-final-artifacts.ps1'))

    expect(validatorBytes.subarray(0, 3).toString('hex')).toBe('efbbbf')
    expect(validator).toContain('Full validation requires -PreviousArtifact')
    expect(validator).toContain('Invoke-Installer')
    expect(validator).toContain('Test-InstalledContainer')
    expect(validator).toContain('function Invoke-NsisProcess')
    expect(validator).toContain('terminal-integration.json')
    expect(validator).toContain('WaitForExit(180000)')
    expect(validator).toContain('NSIS $Label timed out after 180 seconds')
    expect(validator).toContain('NSIS uninstaller did not complete terminal cleanup within 30 seconds')
    expect(validator).toContain('$deadline = [DateTime]::UtcNow.AddSeconds(30)')
    expect(validator).toContain('Start-Sleep -Milliseconds 250')
    expect(validator).toContain('-RawArgumentLine "/S _?=$installDir"')
    expect(validator).toContain('$startInfo.Arguments = $RawArgumentLine')
    expect(validator).toContain('NSIS uninstaller left the installed application payload behind')
    expect(validator).toContain('terminal-integration-error.log')
    expect(validator).toContain('No terminal integration diagnostic was written.')
    expect(validator).toContain('function Stop-InstalledPoloApp')
    expect(validator).toContain('NSIS validation phase=desktop-app:stop')
    expect(validator).toContain('$env:Path = [Environment]::GetEnvironmentVariable("Path", "Machine")')
    expect(validator).toContain('-Label "conflict-installer" -UseCurrentPath')
    expect(validator).not.toContain('-PassThru -Wait -WindowStyle Hidden')
    const nsis = read('apps/electron/build/installer.nsh')
    expect(nsis).toContain('IfSilent polo_terminal_setup_silent_failure')
    expect(nsis).toContain('ReadEnvStr $R1 "LOCALAPPDATA"')
    expect(nsis).toContain('ReadEnvStr $R1 "LOCALAPPDATA"')
    expect(nsis).toContain('IfFileExists "$R1\\terminal-integration.json" 0 +2')
    expect(nsis).not.toContain('PoloTerminalBinDir')
    expect(nsis).toContain('-BinDir "$R1"')
    expect(nsis).toContain('SetErrorLevel 1')
    expect(nsis).toContain('Quit')
    expect(nsis).toContain('!macro customUnInstall')
    expect(nsis).not.toContain('!macro customUnInit')
    expect(nsis).toContain('IfSilent polo_terminal_uninstall_silent_failure')
    expect(nsis).not.toContain('polo_terminal_uninstall_finished')
    const terminalIntegration = read('apps/electron/resources/scripts/windows-terminal-integration.ps1')
    expect(terminalIntegration).toContain('terminal-integration-error.log')
    expect(terminalIntegration).toContain('The original terminal integration error remains authoritative.')
    expect(terminalIntegration).toContain('bool hasExpectedValue')
    expect(terminalIntegration).toContain('if (hasExpectedValue &&')
    expect(terminalIntegration).toContain('$hasExpectedValue = $null -ne $ExpectedValue')
    expect(validator).toContain('Test-FullLifecycle')
    expect(validator).toContain('Invoke-Installer $PreviousArtifact')
    expect(validator).toContain('Previous artifact version must differ')
    expect(validator).toContain('Get-LegacyNsisArtifactVersion')
    expect(validator).toContain('Get-CurrentNsisArtifactVersion')
    expect(validator).toContain('Test-LegacyInstalledContainer')
    expect(validator).toContain('validate-legacy-electron-layout.ts')
    expect(validator).toContain('Read-only NSIS lifecycle preflight passed')
    expect(validator).toContain('polo --help')
    expect(validator).toContain('Invoke-PackagedRunLifecycle')
    expect(validator).toContain('--base-url')
    expect(validator).toContain('polo app')
    expect(validator).toContain('artifact-manifest.json')
    expect(validator).toContain('uv runtime smoke failed')
    expect(validator).toContain('runtime-manifest.json')
    expect(validator).toContain('uv-runtime-lock.json')
    expect(validator).toContain('pinned uv runtime manifest')
    expect(validator).toContain('Get-AuthenticodeSignature -LiteralPath $uvPath')
    expect(validator).toContain('Full Windows validation requires the release Publisher')
    expect(validator).toContain('Assert-ReleaseAuthenticodeIdentity')
    expect(validator).toContain('release-signing-contract.ts')
    expect(validator).toContain('release-signing-audit-Windows.jsonl')
    expect(validator).toContain('polo sessions')
    expect(validator).toContain('rem user modification')
    expect(validator).toContain('Test-UserCommandConflict')
    expect(validator).toContain('Invoke-Uninstaller')
    expect(validator).toContain('Assert-ManagedPathPresent')
    expect(validator).toContain('Assert-FreshShellCommandAbsent')
    expect(validator).toContain('GetEnvironmentVariable("Path", "Machine")')
    expect(validator).toContain('cd /d')
    expect(validator).toContain('changed User PATH despite a user command conflict')
    expect(validator).not.toContain('$env:Path = "$binDir;')
  })

  it('defines a reusable blocking four-platform release build with an unsigned manual Windows installer', () => {
    const workflow = read('.github/workflows/electron-artifact-full.yml')
    const releaseWorkflow = read('.github/workflows/electron-release.yml')
    const scheduledWorkflow = read('.github/workflows/electron-scheduled-validation.yml')

    expect(workflow).toContain('workflow_call:')
    expect(workflow).not.toContain('release:\n    types:')
    expect(releaseWorkflow).toContain('tags:')
    expect(scheduledWorkflow).toContain('schedule:')
    expect(scheduledWorkflow).toContain('workflow_dispatch:')
    expect(workflow).toContain('previous_release_tag:')
    expect(workflow).toContain('previous_release_version:')
    expect(workflow).toContain('previous_release_commit_sha:')
    expect(workflow).toContain('previous_macos_sha256:')
    expect(workflow).toContain('previous_macos_arm64_name:')
    expect(workflow).toContain('previous_macos_arm64_sha256:')
    expect(workflow).not.toContain('previous_windows_sha256:')
    expect(workflow).toContain('previous_linux_sha256:')
    expect(workflow).toContain('previous_installer_sha256:')
    expect(workflow).toContain('EXPECTED_PREVIOUS_ARTIFACT_SHA256')
    expect(workflow).toContain("inputs.bootstrap && 'bootstrap' || 'full'")
    expect(workflow).toContain('POLO_AI_PREVIOUS_ARTIFACT:')
    expect(workflow).toContain('POLO_AI_PREVIOUS_INSTALL_SCRIPT:')
    // POO-597 (2026-12-29): the 12-28 cross-build switch was based on a
    // misread — GitHub's run records show the Intel pool landed the x64 mac
    // job 9/9 on 12-27/12-28 while the arm64 pool took the queue-time
    // cancellations. x64 is back on macos-15-intel with the upgrade-chain
    // check restored, and the arm64 leg now runs the same check through its
    // own predecessor inputs — so no leg carries a validation-mode override
    // anymore (see the per-architecture routing case below).
    expect(workflow).toContain('runner: macos-15-intel')
    expect(workflow).toContain('runner: macos-15')
    expect(workflow).not.toContain('upgrade_chain_check: false')
    expect(workflow).not.toContain('validation_mode')
    expect(workflow).toContain('runner: windows-latest')
    expect(workflow).toContain('runner: ubuntu-latest')
    const unixPreviousPreflight = read('scripts/preflight-previous-release.sh')
    expect(workflow).toContain('preflight-previous-release.sh')
    expect(unixPreviousPreflight).toContain('gh release download')
    expect(unixPreviousPreflight).toContain('--repo "$GITHUB_REPOSITORY"')
    expect(unixPreviousPreflight).toContain('application/vnd.github.raw+json')
    expect(workflow).toContain('validate-previous-release-contract.ts')
    expect(workflow).toContain('verified-contract-${{ matrix.platform }}.json')
    expect(unixPreviousPreflight).toContain('Previous release version must differ from current')
    expect(unixPreviousPreflight).toContain('is_semver')
    const semverPattern = read('scripts/strict-semver-pattern.txt').trim()
    expect(semverPattern.startsWith('^')).toBe(true)
    expect(semverPattern.endsWith('$')).toBe(true)
    for (const consumer of [unixPreviousPreflight]) {
      expect(consumer).toContain('strict-semver-pattern.txt')
    }
    expect(read('scripts/strict-semver.ts')).toContain(
      "'./strict-semver-pattern.txt'",
    )
    expect(read('scripts/validate-previous-release-contract.ts')).toContain(
      "from './strict-semver'",
    )
    expect(workflow).not.toContain("semver_pattern='^")
    expect(workflow).not.toContain('v[0-9]*.[0-9]*.[0-9]*)')
    expect(workflow).toContain('windows-terminal-integration.test.ps1')
    expect(workflow).not.toContain('windows-terminal-integration-race.test.ps1')
    expect(workflow).toContain('POLO_AI_RELEASE_MACOS_TEAM_ID')
    expect(workflow).toContain('POLO_AI_RELEASE_MACOS_APP_REQUIREMENT')
    expect(workflow).toContain('POLO_AI_RELEASE_MACOS_UV_REQUIREMENT')
    expect(workflow).not.toContain('POLO_AI_RELEASE_WINDOWS_PUBLISHER')
    expect(workflow).not.toContain('POLO_AI_RELEASE_WINDOWS_THUMBPRINT')
    expect(workflow).toContain('secrets.macos_csc_link')
    expect(workflow).not.toContain('secrets.windows_csc_link')
    expect(workflow).toContain('electron:dist:mac --arch=${{ matrix.arch }}')
    expect(workflow).toContain('lookup github.com: no such host')
    expect(workflow).toContain('manual_installer: Polo-AI-x64.dmg')
    expect(workflow).toContain('manual_installer: Polo-AI-arm64.dmg')
    expect(workflow).toContain('manual_installer: Polo-AI-x64.exe')
    expect(workflow).toContain('updater: false')
    expect(workflow).not.toContain("matrix.arch == 'arm64' && 'signing'")
    // POO-597: the mode expression is exactly the bootstrap/full ladder for
    // updater legs — no per-leg override, no arm64 signing special case.
    expect(workflow).toContain("POLO_AI_ARTIFACT_VALIDATION_MODE: ${{ (matrix.updater && (inputs.bootstrap && 'bootstrap' || 'full')) || 'smoke' }}")
    expect(workflow).toContain('Require macOS Developer ID signing audit')
    expect(workflow).toContain('release-signing-audit-macos-${{ matrix.arch }}.jsonl')
    expect(workflow).toContain('"label":"DMG"')
    expect(workflow).toContain('"label":"DMG outer"')
    expect(workflow).toContain('"label":"ZIP"')
    expect(workflow).toContain('electron:dist:win --arch=x64')
    expect(workflow).toContain('EBUSY: resource busy or locked')
    expect(workflow).toContain('Get-AuthenticodeSignature')
    expect(workflow).toContain("$signature.Status -ne 'NotSigned'")
    expect(workflow).toContain('Upload Windows manual installer')
    expect(workflow).toContain('if: matrix.updater')
    expect(workflow).toContain('electron:dist:linux --arch=x64')
    expect(workflow).not.toContain('electron:dist:dev:mac --arch=x64')
    expect(workflow).not.toContain('electron:dist:dev:linux --arch=x64')
    expect(workflow).toContain('prepare-platform-runtime.test.ts')
    expect(workflow).toContain('test ! -e apps/electron/vendor/bun')
    expect(workflow).toContain("find apps/electron/resources/bin -maxdepth 2 -type f -name 'uv*'")
    expect(workflow).toContain('windows-wrapper-smoke.test.ps1')
    expect(workflow).toContain('windows-terminal-integration.test.ps1')
    expect(workflow).toContain('shell: powershell')
    expect(workflow).toContain('Smoke Windows PowerShell installer compatibility')
    expect(workflow).toContain('PowerShell 7-only pass cannot hide an installer failure')
    expect(workflow).toContain('Parse Windows final artifact validator with Windows PowerShell')
    expect(workflow).toContain('[System.Management.Automation.Language.Parser]::ParseFile')
    const wrapperSmoke = read('apps/electron/resources/scripts/tests/windows-wrapper-smoke.test.ps1')
    expect(wrapperSmoke).toContain('Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe')
    expect(wrapperSmoke).toContain('/target:exe')
    expect(wrapperSmoke).not.toContain('-OutputType ConsoleApplication')
    expect(wrapperSmoke).toContain('ConvertFrom-Base64Utf8')
    expect(wrapperSmoke).toContain('[Convert]::FromBase64String')
    expect(wrapperSmoke).not.toContain("$source = @'")
    expect(wrapperSmoke).toContain('[switch]$AsciiOnly')
    expect(wrapperSmoke).toContain('$fixtureInvocationArgument')
    expect(wrapperSmoke).toContain('$rootPathLabel')
    expect(wrapperSmoke).toContain('Invoke-CapturedNativeCommand')
    expect(wrapperSmoke).toContain('$global:LASTEXITCODE = 0')
    expect(workflow.indexOf('Smoke Windows terminal launchers')).toBeLessThan(
      workflow.indexOf('Build and validate unsigned Windows release'),
    )
    expect(workflow).toContain('xvfb-run -a')
    expect(workflow).toContain('full-validation-macos-${{ matrix.arch }}.log')
    expect(workflow).toContain('full-validation-windows-x64.log')
    expect(workflow).toContain('full-validation-linux.log')
    expect(workflow).toContain('release-signing-audit-*.jsonl')
    expect(workflow).toContain('actions/upload-artifact@v4')
    expect(workflow).not.toContain('bun run validate:ci')
    expect(read('scripts/prepare-platform-runtime.ts')).toContain('buildPiAgentServer(config)')
    const macValidator = read('apps/electron/scripts/validate-final-artifacts.sh')
    expect(macValidator).toContain('"$MODE" != "signing"')
    expect(macValidator).toContain('platform=macos mode=$MODE')
    // POO-597: the validator stays architecture-generic so both mac legs —
    // and the offline rehearsal — share one script: the host arch feeds the
    // platform key and the predecessor-fixture manifest, overridable via
    // --arch. A regression toward a hard-coded arch would break the Intel
    // leg or the arm64 leg silently.
    expect(macValidator).toContain('case "$(uname -m)" in')
    expect(macValidator).toContain('arch: $host_arch')
    expect(macValidator).toContain('Darwin) platform_key="darwin-$ARCH"')
  })

  it('routes the macOS predecessor artifact per architecture (POO-597)', () => {
    const workflow = read('.github/workflows/electron-artifact-full.yml')
    // Assert per matrix ENTRY, not per file: `runner: macos-15` is a substring
    // of `runner: macos-15-intel`, so file-level assertions cannot tell which
    // leg carries a key — a dropped arm64 key would otherwise only surface as
    // a red build minutes deep instead of here.
    const entries = workflow
      .slice(workflow.indexOf('matrix:'))
      .split(/\n          - platform:/)
      .slice(1)
    expect(entries).toHaveLength(4)
    const x64Entry = entries.find((entry) => entry.includes('runner: macos-15-intel'))
    const arm64Entry = entries.find((entry) => entry.includes('runner: macos-15\n'))
    const linuxEntry = entries.find((entry) => entry.includes('runner: ubuntu-latest'))
    const windowsEntry = entries.find((entry) => entry.includes('runner: windows-latest'))
    expect(x64Entry).toBeDefined()
    expect(arm64Entry).toBeDefined()
    expect(linuxEntry).toBeDefined()
    expect(windowsEntry).toBeDefined()
    // R6: both mac legs positively carry the upgrade-chain key — losing it on
    // either entry would skip the predecessor fixture silently.
    for (const [label, entry] of [['x64', x64Entry!], ['arm64', arm64Entry!]] as const) {
      expect(entry, `${label} mac leg must run the upgrade-chain check`).toContain(
        'upgrade_chain_check: true',
      )
    }
    expect(x64Entry).toContain('artifact: Polo-AI-x64.zip')
    expect(arm64Entry).toContain('artifact: Polo-AI-arm64.zip')
    // R4: each env clause carries its own full platform+arch guard — no leg
    // can fall through to another architecture's artifact. The arm64 leg's
    // keys must be the FIRST mac clause so an empty arm64 input resolves to
    // '' (fail closed in input validation), never to the x64 predecessor.
    expect(workflow).toContain(
      "EXPECTED_PREVIOUS_ARTIFACT_SHA256: ${{ (matrix.platform == 'macos' && matrix.arch == 'arm64' && inputs.previous_macos_arm64_sha256) || (matrix.platform == 'macos' && matrix.arch != 'arm64' && inputs.previous_macos_sha256) || (matrix.platform != 'macos' && inputs.previous_linux_sha256) || '' }}",
    )
    expect(workflow).toContain(
      "PREVIOUS_ARTIFACT_NAME: ${{ (matrix.platform == 'macos' && matrix.arch == 'arm64' && inputs.previous_macos_arm64_name) || (matrix.platform == 'macos' && matrix.arch != 'arm64' && inputs.previous_macos_name) || (matrix.platform != 'macos' && inputs.previous_linux_name) || '' }}",
    )
    expect(workflow).toContain(
      "POLO_AI_PREVIOUS_ARTIFACT: ${{ github.workspace }}/previous/${{ (matrix.platform == 'macos' && matrix.arch == 'arm64' && inputs.previous_macos_arm64_name) || (matrix.platform == 'macos' && matrix.arch != 'arm64' && inputs.previous_macos_name) || (matrix.platform != 'macos' && inputs.previous_linux_name) || '' }}",
    )
  })

  // POO-593 U4 漂移钉（风险 5）：验证档的能力表曾是四份重复（workflow 矩阵、
  // validate-final-artifacts.sh、afterSign.cjs、备用链 resolveMacValidationMode）。
  // scripts/release-validation-modes.ts 收敛为单一事实源后，本钉比对 shell 与
  // cjs 里的模式字面量，防止两处字面量漂离能力表。
  it('keeps validate-final-artifacts.sh and afterSign.cjs mode literals equal to the capability table (POO-593 U4 drift pin)', () => {
    const validator = read('apps/electron/scripts/validate-final-artifacts.sh')
    const lines = validator.split('\n')

    // 非法模式检查行必须恰好列 LEGAL_MODES 四个字面量（各一次、无其它模式）。
    const illegalCheckLines = lines.filter(
      (line) => (line.match(/\[ "\$MODE" != "/g) ?? []).length >= 2,
    )
    expect(illegalCheckLines).toHaveLength(1)
    const illegalModes = [...illegalCheckLines[0]!.matchAll(/\$MODE" != "([a-z]+)"/g)].map((m) => m[1]!)
    expect([...illegalModes].sort()).toEqual([...LEGAL_MODES].sort())

    // 审计 OR 链精确钉（POO-593 U4 review 应修2）：含 ≥3 个 `[ "$MODE" =
    // "<模式>" ]` 相等比较的条件行必须恰好 3 行（46/64/83），每行恰好列
    // AUDIT_PRODUCING_MODES 三个模式各一次（由导入的能力表推导）。旧钉
    // 「>0 行含三链子串」会漏掉创建审计文件那一行自身丢模式的漂移：丢模式的
    // 行不再含完整三链子串，被 filter 滤掉后其余行照旧绿。
    const auditOrLines = lines.filter(
      (line) => (line.match(/\[ "\$MODE" = "([a-z]+)" \]/g) ?? []).length >= 3,
    )
    expect(auditOrLines).toHaveLength(3)
    for (const line of auditOrLines) {
      const modes = [...line.matchAll(/\$MODE" = "([a-z]+)"/g)].map((m) => m[1]!)
      expect([...modes].sort()).toEqual([...AUDIT_PRODUCING_MODES].sort())
    }
    // 创建审计文件的重定向行恰好一处，且它的宿主条件行（向上最近一条含
    // MODE 相等比较的行）也必须恰好列 AUDIT_PRODUCING_MODES——审计文件只能
    // 由三模式链创建，不能漂成两模式或单模式（删 signing／只留 full 都在此
    // 直接红，不靠行数兜底）。
    const auditRedirectLines = lines.filter((line) => line.includes(': > "$SIGNING_AUDIT_FILE"'))
    expect(auditRedirectLines).toHaveLength(1)
    const redirectIndex = lines.indexOf(auditRedirectLines[0]!)
    expect(redirectIndex).toBeGreaterThan(-1)
    let auditHostIndex = -1
    for (let index = redirectIndex - 1; index >= 0; index -= 1) {
      if (lines[index]!.includes('[ "$MODE"')) {
        auditHostIndex = index
        break
      }
    }
    expect(auditHostIndex).toBeGreaterThan(-1)
    const auditHostModes = [...lines[auditHostIndex]!.matchAll(/\$MODE" = "([a-z]+)"/g)].map((m) => m[1]!)
    expect([...auditHostModes].sort()).toEqual([...AUDIT_PRODUCING_MODES].sort())
    // smoke 是唯一不产审计的模式：任何 = 条件行都不得把 smoke 与产审计模式并列。
    for (const line of lines) {
      if (!line.includes('[ "$MODE" = "')) continue
      const modes = [...line.matchAll(/\$MODE" = "([a-z]+)"/g)].map((m) => m[1]!)
      const mixesSmokeIntoAudit = modes.includes('smoke') && modes.some((m) => (AUDIT_PRODUCING_MODES as readonly string[]).includes(m))
      expect(mixesSmokeIntoAudit).toBe(false)
    }

    // afterSign.cjs：smoke 直接返回（不产签名审计记录），与能力表同源。
    expect(read('apps/electron/scripts/afterSign.cjs')).toContain("if (mode === 'smoke') return;")
  })

  it('verifies immutable previous assets before every setup or install write', () => {
    const workflow = read('.github/workflows/electron-artifact-full.yml')
    const unixPreflight = workflow.indexOf(
      'Verify and download previous release',
    )
    const setupBun = workflow.indexOf('- name: Setup Bun')
    const setupUv = workflow.indexOf('- name: Install uv')
    const apt = workflow.indexOf('- name: Install Linux GUI dependencies')
    const installDependencies = workflow.indexOf('- name: Install dependencies')

    for (const preflight of [unixPreflight]) {
      expect(preflight).toBeGreaterThan(0)
      expect(preflight).toBeLessThan(setupBun)
      expect(preflight).toBeLessThan(setupUv)
      expect(preflight).toBeLessThan(apt)
      expect(preflight).toBeLessThan(installDependencies)
    }
    expect(workflow.indexOf('preflight-previous-release.sh')).toBeLessThan(setupBun)

    const unix = read('scripts/preflight-previous-release.sh')
    for (const contract of [unix]) {
      expect(contract).toContain('PREVIOUS_RELEASE_COMMIT_SHA')
      expect(contract).toContain('EXPECTED_PREVIOUS_ARTIFACT_SHA256')
      expect(contract).toContain('gh release download')
      expect(contract).toContain('Previous release version must differ')
      expect(contract.toLowerCase()).not.toContain('setup-bun')
      expect(contract).not.toMatch(/\bbun\b/)
    }
    expect(unix).toContain('EXPECTED_PREVIOUS_INSTALLER_SHA256')
    expect(unix).toContain('application/vnd.github.raw+json')
  })

  it('routes every formal and legacy dist entry through target-aware runtime preparation', () => {
    const rootPackage = JSON.parse(read('package.json')) as {
      scripts: Record<string, string>
    }
    const electronPackage = JSON.parse(read('apps/electron/package.json')) as {
      scripts: Record<string, string>
    }
    const distEntry = read('scripts/electron-dist.ts')

    for (const name of [
      'electron:dist',
      'electron:dist:mac',
      'electron:dist:win',
      'electron:dist:linux',
      'electron:dist:dev:mac',
      'electron:dist:dev:win',
      'electron:dist:dev:linux',
    ]) {
      expect(rootPackage.scripts[name]).toContain('scripts/electron-dist.ts')
    }
    for (const name of ['dist:mac', 'dist:mac:x64', 'dist:win', 'dist:linux']) {
      expect(electronPackage.scripts[name]).toContain('scripts/electron-dist.ts')
    }
    for (const legacy of [
      'apps/electron/scripts/build-dmg.sh',
      'apps/electron/scripts/build-linux.sh',
      'apps/electron/scripts/build-win.ps1',
    ]) {
      expect(read(legacy).replaceAll('\\', '/')).toContain('scripts/electron-dist.ts')
      expect(read(legacy)).not.toContain('electron-builder')
    }
    expect(distEntry.indexOf('prepareRuntime(runtimeOptions)')).toBeLessThan(
      distEntry.indexOf('dependencies.build(options, env)'),
    )
    expect(distEntry.indexOf('dependencies.build(options, env)')).toBeLessThan(
      distEntry.indexOf('dependencies.stageHelpers(runtimeOptions)'),
    )
    expect(distEntry.indexOf('dependencies.stageHelpers(runtimeOptions)')).toBeLessThan(
      distEntry.indexOf('dependencies.package(options, env)'),
    )
    expect(distEntry.indexOf('dependencies.package(options, env)')).toBeLessThan(
      distEntry.indexOf('dependencies.finalizeArtifacts(options)'),
    )
    expect(distEntry).toContain("options.platform === 'darwin'")
    expect(distEntry).toContain('finalizeMacUpdateManifest')
    expect(distEntry).toContain('finalizeMacUpdateManifest(resolve(options.electronDir, \'release\'), options.arch)')
  })

  it('keeps full validation preflight and native display contracts ahead of lifecycle writes', () => {
    const unix = read('apps/electron/scripts/validate-final-artifacts.sh')
    const windows = read('apps/electron/scripts/validate-final-artifacts.ps1')
    const cli = read('apps/cli/src/index.ts')

    expect(unix.indexOf('preflight_previous_artifact "$SYSTEM_NAME"')).toBeLessThan(
      unix.lastIndexOf('run_macos_full_e2e'),
    )
    expect(unix.indexOf('Full macOS validation requires the release Team ID')).toBeLessThan(
      unix.indexOf('TEMP_ROOT="$(mktemp -d'),
    )
    expect(unix.indexOf('preflight_previous_artifact "$SYSTEM_NAME"')).toBeLessThan(
      unix.lastIndexOf('run_current_container_smoke'),
    )
    expect(unix).toContain('CURRENT_ARTIFACT="$appimage"')
    expect(unix).toContain('DISPLAY="${DISPLAY:-}"')
    expect(unix).toContain('XAUTHORITY="${XAUTHORITY:-}"')
    expect(unix).toContain('Linux full E2E requires a runner-provided DISPLAY')
    expect(windows.indexOf('Get-LegacyNsisArtifactVersion $PreviousArtifact')).toBeLessThan(
      windows.indexOf('$env:LOCALAPPDATA = $testLocalAppData'),
    )
    expect(windows.indexOf('Full Windows validation requires the release Publisher')).toBeLessThan(
      windows.indexOf('$testRoot = Join-Path'),
    )
    expect(cli).not.toContain('POLO_AI_E2E_RUN_PROBE')
    expect(cli).not.toContain('POLO_AI_E2E_DIRECT_APP')
  })

  it('supports explicit local artifacts in the real Unix installer entry', () => {
    const installer = read('scripts/install-app.sh')

    expect(installer).toContain('POLO_AI_INSTALL_ARTIFACT')
    expect(installer).toContain('POLO_AI_INSTALL_DIR')
    expect(installer).toContain('POLO_AI_BIN_DIR')
    expect(installer).toContain('Using local install artifact')
    expect(installer).toContain('linux-terminal-integration.sh')
    expect(installer).toContain('--appimage-extract')
    expect(installer).not.toContain("cat > \"$WRAPPER_TMP\"")
    expect(installer).not.toContain('exec "$APPIMAGE_PATH" --no-sandbox --polo-cli')
  })

  it('keeps the immutable predecessor installer independent from runner-provided yq', () => {
    const validator = read('apps/electron/scripts/validate-final-artifacts.sh')

    expect(validator).toContain('local bash_env="$shim_dir/bash-env"')
    expect(validator).toContain('if [ "$#" -eq 2 ] && [ "$1" = "-v" ] && [ "$2" = "yq" ]; then')
    expect(validator).toContain('BASH_ENV="$bash_env"')
    expect(validator).toContain('write_installer_process_shim')
    expect(validator).toContain('[ "$2" = "Polo-AI.*AppImage" ]')
  })

  it('exercises the POO-14 predecessor terminal links before upgrading them', () => {
    const validator = read('apps/electron/scripts/validate-final-artifacts.sh')
    const linuxLifecycle = validator.slice(validator.indexOf('run_linux_full_e2e()'))
    const macosLifecycle = validator.slice(
      validator.indexOf('run_macos_full_e2e()'),
      validator.indexOf('test_linux_command_conflict()'),
    )

    expect(linuxLifecycle).toContain('test -L "$launcher"')
    expect(linuxLifecycle).not.toContain('test ! -e "$launcher"')
    expect(macosLifecycle).toContain('test -L "$launcher"')
    expect(macosLifecycle).not.toContain('test ! -e "$launcher"')
    expect(linuxLifecycle).toContain('PATH="$installer_shim:/usr/bin:/bin:/usr/sbin:/sbin"')
  })

  it('builds and validates dependency-free sanitized CLI metadata', () => {
    const build = read('scripts/build-cli-artifacts.ts')
    const validate = read('scripts/validate-cli-artifacts.ts')
    const afterPack = read('apps/electron/scripts/afterPack.cjs')
    const beforePack = read('apps/electron/scripts/beforePack.cjs')

    for (const source of [build, validate, afterPack]) {
      expect(source).toContain('dist/cli/package.json')
      expect(source).toContain('cliPackage')
    }
    expect(build).toContain("main: './polo-cli.js'")
    expect(build).toContain("license: sourceCliPackage.license")
    expect(validate).toContain("'dependencies' in cliPackage")
    expect(afterPack).toContain('allowedPackageKeys')
    for (const source of [beforePack, afterPack]) {
      expect(source).toContain('runtime-manifest.json')
      expect(source).toContain('uv-runtime-lock.json')
      expect(source).toContain('binarySha256')
      expect(source).toContain('astral-sh-release')
    }
    expect(afterPack).toContain('linux-terminal-integration.sh')
  })

  // STAGING-LEVEL REGRESSION: the resource copies are overwrite-only, so a
  // leftover of the removed session MCP sidecar must be PRUNED by the
  // staging entry itself — in both the source resources/ tree and
  // dist/resources/ — while the Pi subprocess bundle survives. Static
  // script-text scans cannot catch a stale artifact; this exercises the
  // real staging function against a planted sentinel.
  // CALL-GRAPH REGRESSION: the electron dev entry must keep the wrapper/leaf
  // split for the Pi agent server bundle — exactly ONE orchestration wrapper
  // (which owns the failure policy: a failed build stops the dev entry via
  // process.exit) and exactly ONE leaf builder returning {success, error}.
  // If the two collapse into one name, the later leaf declaration wins and
  // the failure result is silently swallowed.
  // CALL-GRAPH REGRESSION: the electron packaging entry
  // (scripts/electron-build-main.ts) builds the pi bundle through the SHARED
  // production args (scripts/build/pi-build-args.ts, node-target ESM) — it
  // must never re-declare a target locally: a bun-targeted ESM bundle crashes
  // the Node 22 production host (ELECTRON_RUN_AS_NODE=1) on
  // `import.meta.require`, and electron:build would re-overwrite both the
  // package dist and the staged resources with it.
  // STAGED-CHAIN HOST REGRESSION: drive the REAL build+stage core used by
  // the packaging entry (temp layout — the worktree is untouched), then run
  // the freshly staged `index.js` under the production host (Node +
  // ELECTRON_RUN_AS_NODE=1) and assert the init/ready handshake. This is the
  // repeatable form of the once-per-commit manual gate: if staging/copy ever
  // regresses to a stale or bun-targeted artifact, the handshake fails here
  // instead of in the field.
  it('real staging path produces a STAGED pi resource that completes init/ready under the node host', async () => {
    const {
      buildPiAgentServerBundle,
      stagePiAgentServerBundleResource,
      stagedResourceBundlePath,
    } = await import(join(root, 'scripts', 'build', 'pi-agent-server-staging.ts'))

    const layoutRoot = mkdtempSync(join(tmpdir(), 'polo-pi-staging-e2e-'))
    try {
      // Electron-layout temp dir: the staged resource sits at
      // resources/pi-agent-server/index.js and Node resolves its module type
      // through the nearest package.json — mirror apps/electron/package.json
      // ("type": "module") at that exact boundary.
      const electronPackageJson = JSON.parse(readFileSync(join(root, 'apps', 'electron', 'package.json'), 'utf8')) as { type?: string }
      mkdirSync(layoutRoot, { recursive: true })
      writeFileSync(join(layoutRoot, 'package.json'), JSON.stringify({ type: electronPackageJson.type ?? 'module' }))

      const layout = {
        sourceEntry: join(root, 'packages', 'pi-agent-server', 'src', 'index.ts'),
        distDir: join(layoutRoot, 'build-output', 'pi-agent-server', 'dist'),
        resourceDir: join(layoutRoot, 'resources', 'pi-agent-server'),
        koffiSource: join(root, 'node_modules', 'koffi'),
        // POO-399: the image-library wasm must be staged next to the bundle.
        photonWasmSource: join(root, 'node_modules', '@silvia-odwyer', 'photon-node', 'photon_rs_bg.wasm'),
      }

      // REAL build + stage path (same core the packaging entry drives).
      // The dist output is only the build-success precondition — everything
      // below asserts THE STAGED RESOURCE (resourceDir/index.js), the copy
      // production actually executes.
      await buildPiAgentServerBundle(layout, root)
      stagePiAgentServerBundleResource(layout)

      const stagedResource = stagedResourceBundlePath(layout)
      expect(existsSync(stagedResource)).toBe(true)

      // BUNDLE SHAPE on the STAGED RESOURCE: node-target ESM only.
      const staged = readFileSync(stagedResource, 'utf8')
      expect(staged).not.toContain('import.meta.require')
      expect(staged).toContain('createRequire')

      // POO-399: the staged wasm is byte-identical to the node_modules
      // source and the bundle carries all three patch markers.
      const stagedWasmPath = join(layoutRoot, 'resources', 'pi-agent-server', 'photon_rs_bg.wasm')
      expect(existsSync(stagedWasmPath)).toBe(true)
      expect(readFileSync(stagedWasmPath)).toEqual(readFileSync(layout.photonWasmSource))
      expect(findPiAgentImageMarkerProblems(staged)).toEqual([])

      // POO-399 line-level probe: run the STAGED bundle under node with the
      // wasm mask (only the staged dir's wasm is allowed), read a small and
      // a large PNG through the REAL agent, and require the images to reach
      // the mock model — with maskedReads > 0 proving the frozen
      // build-machine wasm path was exercised and rejected.
      const { runAgentImageReadProbe } = await import(
        join(root, 'apps', 'electron', 'e2e', 'poo399-agent-image-read', 'probe.ts')
      )
      const probe = await runAgentImageReadProbe({
        runtime: 'node',
        serverPath: stagedResource,
        workDir: join(layoutRoot, 'probe-work'),
        maskModule: join(root, 'apps', 'electron', 'e2e', 'poo399-agent-image-read', 'photon-wasm-mask.cjs'),
        allowWasmDir: layout.resourceDir,
        scenarios: ['small', 'large'],
      })
      expect(probe.error ?? '(no error)').toBe('(no error)')
      expect(probe.maskedReads).toBeGreaterThan(0)
      expect(probe.passed).toBe(true)
      expect(probe.scenarios.map((scenario) => scenario.scenarioPassed)).toEqual([true, true])

      // HOST HANDSHAKE on the STAGED RESOURCE: init → ready under Node +
      // ELECTRON_RUN_AS_NODE=1.
      const host = Bun.spawn({
        cmd: ['node', stagedResource],
        stdin: 'pipe',
        stdout: 'pipe',
        stderr: 'pipe',
        env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
      })
      try {
        host.stdin.write(
          JSON.stringify({
            type: 'init',
            sessionId: 'staged-chain-regression',
            workspaceRootPath: '/tmp',
            cwd: '/tmp',
          }) + '\n',
        )
        await host.stdin.flush()

        const decoder = new TextDecoder()
        let buffer = ''
        let ready: Record<string, unknown> | null = null
        const deadline = Date.now() + 20000
        while (!ready && Date.now() < deadline) {
          const newlineIndex = buffer.indexOf('\n')
          if (newlineIndex >= 0) {
            const line = buffer.slice(0, newlineIndex).trim()
            buffer = buffer.slice(newlineIndex + 1)
            if (line) {
              const msg = JSON.parse(line) as Record<string, unknown>
              if (msg.type === 'ready') ready = msg
            }
            continue
          }
          const reader = host.stdout.getReader()
          const { value, done } = await reader.read()
          reader.releaseLock()
          if (done) throw new Error(`staged pi bundle stdout closed before ready; stderr: ${await new Response(host.stderr).text()}`)
          buffer += decoder.decode(value, { stream: true })
        }
        if (!ready) throw new Error('timed out waiting for ready from the staged pi bundle')
        expect(ready.type).toBe('ready')
        expect('callbackPort' in ready).toBe(false)
      } finally {
        host.kill()
      }
    } finally {
      rmSync(layoutRoot, { recursive: true, force: true })
    }
  }, 90000)

  it('electron-build-main builds the pi bundle through the shared node-target args', () => {
    const main = read('scripts/electron-build-main.ts')
    // The packaging entry drives the testable staging core, which sources
    // the production args (node-target ESM) from the single definition.
    expect(main).toContain('buildPiAgentServerBundle')
    expect(main).toContain('stagePiAgentServerBundleResource')
    expect(main).toContain("from \"./build/pi-agent-server-staging.ts\"")
    expect(main).not.toContain('"--target", "bun"')
    expect(main).not.toContain('--target=bun')
    expect(main).not.toContain('--target bun')

    // The staging core is the one place that sources the shared args.
    const stagingCore = read('scripts/build/pi-agent-server-staging.ts')
    expect(stagingCore).toContain('piAgentServerBuildArgs')
    expect(stagingCore).not.toContain('"--target", "bun"')
    expect(stagingCore).not.toContain('--target=bun')
    expect(stagingCore).not.toContain('--target bun')
  })

  it('electron dev keeps the pi bundle wrapper/leaf split with failure propagation', () => {
    const dev = read('scripts/electron-dev.ts')

    const wrapperName = 'ensurePiAgentServerBuiltForDev'
    const leafName = 'buildPiAgentServer'

    // Exactly one declaration of each — no shadowing/recursive collapse.
    expect((dev.match(new RegExp(`async function ${leafName}\\(`, 'g')) ?? []).length).toBe(1)
    expect((dev.match(new RegExp(`async function ${wrapperName}\\(`, 'g')) ?? []).length).toBe(1)

    // The leaf returns the failure-bearing result contract.
    expect(dev).toContain(`async function ${leafName}(): Promise<{ success: boolean; error?: string }>`)

    // The wrapper calls the LEAF once, inspects its result, and exits on
    // failure — the failure must never be swallowed.
    const wrapperStart = dev.indexOf(`async function ${wrapperName}(`)
    const wrapperBody = dev.slice(wrapperStart, dev.indexOf('\n}', wrapperStart))
    expect(wrapperBody).toContain('await buildPiAgentServer()')
    expect(wrapperBody).toContain('!piResult.success')
    expect(wrapperBody).toContain('process.exit(1)')
    // No self-recursion: the wrapper never awaits itself.
    expect(wrapperBody).not.toContain(`await ${wrapperName}()`)

    // The dev entry routes through the wrapper (failure policy applied).
    expect(dev).toContain(`await ${wrapperName}()`)
  })

  it('resource staging prunes a stale session-mcp-server sidecar from source and dist and keeps the pi bundle', async () => {
    const { stageResources } = await import(join(root, 'apps', 'electron', 'scripts', 'copy-assets.ts'))
    const electronDir = mkdtempSync(join(tmpdir(), 'polo-resource-staging-'))
    try {
      // Plant the leftover: an old sidecar in BOTH the source staging tree
      // and dist, next to the live Pi bundle.
      const sidecarSrc = join(electronDir, 'resources', 'session-mcp-server')
      const sidecarDist = join(electronDir, 'dist', 'resources', 'session-mcp-server')
      const piSrc = join(electronDir, 'resources', 'pi-agent-server')
      mkdirSync(sidecarSrc, { recursive: true })
      mkdirSync(sidecarDist, { recursive: true })
      mkdirSync(piSrc, { recursive: true })
      writeFileSync(join(sidecarSrc, 'index.js'), 'stale sidecar sentinel')
      writeFileSync(join(sidecarDist, 'index.js'), 'stale sidecar sentinel')
      writeFileSync(join(piSrc, 'index.js'), 'pi bundle sentinel')
      // POO-399: the whole resources dir is copied, so the image-library wasm
      // staged next to the pi bundle must reach dist/resources verbatim.
      writeFileSync(join(piSrc, 'photon_rs_bg.wasm'), 'photon wasm sentinel')
      writeFileSync(join(electronDir, 'resources', 'config-defaults.json'), '{}')

      stageResources(electronDir)

      expect(existsSync(sidecarSrc)).toBe(false)
      expect(existsSync(sidecarDist)).toBe(false)
      expect(existsSync(join(electronDir, 'dist', 'resources', 'pi-agent-server', 'index.js'))).toBe(true)
      expect(readFileSync(join(electronDir, 'dist', 'resources', 'pi-agent-server', 'photon_rs_bg.wasm'), 'utf8')).toBe(
        'photon wasm sentinel',
      )
    } finally {
      rmSync(electronDir, { recursive: true, force: true })
    }
  })
})
