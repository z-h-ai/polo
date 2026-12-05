import { describe, expect, it } from 'bun:test'
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  buildPoloPythonEnv,
  coercePythonCheckJson,
  parsePoloPythonArgs,
  POLO_PYTHON_CHECK_MAX_TIMEOUT_MS,
  POLO_PYTHON_CHECK_MIN_TIMEOUT_MS,
  POLO_PYTHON_CHECK_TIMEOUT_MS,
  POLO_PYTHON_MIRRORS,
  resolveCheckTimeoutMs,
  runPythonCheck,
} from '../resources/scripts/polo_python.ts'

const POSIX = process.platform !== 'win32'

describe('buildPoloPythonEnv', () => {
  it('applies the bundled mirrors and disables python bin shims', () => {
    const env = buildPoloPythonEnv({ PATH: '/usr/bin' })

    expect(env.UV_PYTHON_INSTALL_MIRROR).toBe(POLO_PYTHON_MIRRORS.uvPythonInstallMirror.default)
    expect(env.UV_DEFAULT_INDEX).toBe(POLO_PYTHON_MIRRORS.uvDefaultIndex.default)
    expect(env.UV_PYTHON_INSTALL_BIN).toBe('0')
    expect(env.PATH).toBe('/usr/bin')
  })

  it('prefers the POLO_AI_* overrides over the bundled defaults', () => {
    const env = buildPoloPythonEnv({
      POLO_AI_UV_PYTHON_INSTALL_MIRROR: 'https://mirror.example/python',
      POLO_AI_UV_DEFAULT_INDEX: 'https://mirror.example/pypi/simple/',
    })

    expect(env.UV_PYTHON_INSTALL_MIRROR).toBe('https://mirror.example/python')
    expect(env.UV_DEFAULT_INDEX).toBe('https://mirror.example/pypi/simple/')
  })

  it('strips inherited uv index variables so they cannot bypass or clash with the mirrors', () => {
    const env = buildPoloPythonEnv({
      UV_INDEX_URL: 'https://shell-exported.example/simple/',
      UV_EXTRA_INDEX_URL: 'https://extra.example/simple/',
      UV_INDEX: 'https://named.example/simple/',
      UV_NO_INDEX: '1',
      UV_PYTHON_INSTALL_MIRROR: 'https://shell-exported.example/python',
      UV_DEFAULT_INDEX: 'https://shell-exported.example/pypi/simple/',
    })

    expect(env.UV_INDEX_URL).toBeUndefined()
    expect(env.UV_EXTRA_INDEX_URL).toBeUndefined()
    expect(env.UV_INDEX).toBeUndefined()
    expect(env.UV_NO_INDEX).toBeUndefined()
    // The stripped mirror keys are re-applied from the bundled defaults.
    expect(env.UV_PYTHON_INSTALL_MIRROR).toBe(POLO_PYTHON_MIRRORS.uvPythonInstallMirror.default)
    expect(env.UV_DEFAULT_INDEX).toBe(POLO_PYTHON_MIRRORS.uvDefaultIndex.default)
  })

  it('strips case-variant spellings on win32, where environment names are case-insensitive', () => {
    const env = buildPoloPythonEnv({
      uv_index_url: 'https://lowercase.example/simple/',
      Uv_No_Index: '1',
      uv_default_index: 'https://lowercase.example/pypi/simple/',
      PATH: '/usr/bin',
    }, 'win32')

    expect(env.uv_index_url).toBeUndefined()
    expect(env.Uv_No_Index).toBeUndefined()
    expect(env.uv_default_index).toBeUndefined()
    // The bundled mirrors are re-applied under their canonical names.
    expect(env.UV_DEFAULT_INDEX).toBe(POLO_PYTHON_MIRRORS.uvDefaultIndex.default)
    expect(env.UV_PYTHON_INSTALL_BIN).toBe('0')
    expect(env.PATH).toBe('/usr/bin')
  })
})

describe('parsePoloPythonArgs', () => {
  it('parses check with no extra arguments', () => {
    expect(parsePoloPythonArgs(['check'])).toEqual({ command: 'check' })
  })

  it('parses run with a script and forwarded arguments', () => {
    expect(parsePoloPythonArgs(['run', 'tool.py', '--flag', '值 with spaces'])).toEqual({
      command: 'run',
      script: 'tool.py',
      scriptArgs: ['--flag', '值 with spaces'],
    })
  })

  it('rejects empty argv, unknown subcommands, and malformed forms', () => {
    expect(parsePoloPythonArgs([])).toBeNull()
    expect(parsePoloPythonArgs(['snapshot'])).toBeNull()
    expect(parsePoloPythonArgs(['check', '--json'])).toBeNull()
    expect(parsePoloPythonArgs(['run'])).toBeNull()
  })
})

describe('resolveCheckTimeoutMs', () => {
  it('defaults to 180 seconds', () => {
    expect(resolveCheckTimeoutMs({})).toBe(POLO_PYTHON_CHECK_TIMEOUT_MS)
    expect(POLO_PYTHON_CHECK_TIMEOUT_MS).toBe(180_000)
  })

  it('honors a valid POLO_AI_PYTHON_CHECK_TIMEOUT_MS override', () => {
    expect(resolveCheckTimeoutMs({ POLO_AI_PYTHON_CHECK_TIMEOUT_MS: '30000' })).toBe(30_000)
  })

  it('clamps overrides to the 5s–15min window and ignores unparsable values', () => {
    expect(resolveCheckTimeoutMs({ POLO_AI_PYTHON_CHECK_TIMEOUT_MS: '1000' })).toBe(POLO_PYTHON_CHECK_MIN_TIMEOUT_MS)
    expect(resolveCheckTimeoutMs({ POLO_AI_PYTHON_CHECK_TIMEOUT_MS: '9999999999' })).toBe(POLO_PYTHON_CHECK_MAX_TIMEOUT_MS)
    expect(resolveCheckTimeoutMs({ POLO_AI_PYTHON_CHECK_TIMEOUT_MS: 'soon' })).toBe(POLO_PYTHON_CHECK_TIMEOUT_MS)
  })
})

describe('coercePythonCheckJson', () => {
  it('accepts the contract shape', () => {
    expect(coercePythonCheckJson({ ok: true, reason: null, python: '3.12.12', pillow: '12.1.0' })).toEqual({
      ok: true,
      reason: null,
      python: '3.12.12',
      pillow: '12.1.0',
    })
    expect(coercePythonCheckJson({ ok: false, reason: 'pillow_import_failed: x', python: '3.12.12', pillow: null })).toEqual({
      ok: false,
      reason: 'pillow_import_failed: x',
      python: '3.12.12',
      pillow: null,
    })
  })

  it('rejects anything that is not the contract shape', () => {
    expect(coercePythonCheckJson(null)).toBeNull()
    expect(coercePythonCheckJson('ok')).toBeNull()
    expect(coercePythonCheckJson(['ok'])).toBeNull()
    expect(coercePythonCheckJson({ reason: null, python: null, pillow: null })).toBeNull()
    expect(coercePythonCheckJson({ ok: 'yes', reason: null, python: null, pillow: null })).toBeNull()
    expect(coercePythonCheckJson({ ok: true, python: null, pillow: null })).toBeNull()
    expect(coercePythonCheckJson({ ok: true, reason: 3, python: null, pillow: null })).toBeNull()
  })
})

// The remaining cases run a fake `uv` fixture so every failure mode of `check`
// is exercised through the real spawn/timeout/synthesis path.
describe('runPythonCheck', () => {
  function makeFakeUv(body: string): string {
    const dir = mkdtempSync(join(tmpdir(), 'polo-python-test-'))
    const uv = join(dir, 'uv')
    writeFileSync(uv, '#!/bin/sh\n' + body)
    chmodSync(uv, 0o755)
    return uv
  }

  function cleanup(uv: string) {
    rmSync(join(uv, '..'), { recursive: true, force: true })
  }

  it('passes through the validated single-line JSON and reports ok', async () => {
    const uv = makeFakeUv([
      'echo "Installing Pillow (12.1.0)"',
      'echo \'{"ok":true,"reason":null,"python":"3.12.12","pillow":"12.1.0"}\'',
      'exit 0',
    ].join('\n'))
    try {
      const outcome = await runPythonCheck({
        uv,
        script: 'python_check.py',
        env: { PATH: process.env.PATH ?? '' },
        timeoutMs: 10_000,
      })

      expect(outcome.ok).toBe(true)
      expect(outcome.exitCode).toBe(0)
      expect(outcome.detail).toBeUndefined()
      expect(JSON.parse(outcome.line)).toEqual({ ok: true, reason: null, python: '3.12.12', pillow: '12.1.0' })
    } finally {
      cleanup(uv)
    }
  })

  it('uses only the last stdout line and tolerates trailing whitespace', async () => {
    const uv = makeFakeUv([
      'echo "progress noise"',
      'echo ""',
      'echo \'{"ok":false,"reason":"pillow_probe_failed: x","python":"3.12.12","pillow":"12.1.0"}\'',
      'exit 1',
    ].join('\n'))
    try {
      const outcome = await runPythonCheck({
        uv,
        script: 'python_check.py',
        env: { PATH: process.env.PATH ?? '' },
        timeoutMs: 10_000,
      })

      expect(outcome.ok).toBe(false)
      expect(outcome.exitCode).toBe(1)
      expect(JSON.parse(outcome.line)).toEqual({
        ok: false,
        reason: 'pillow_probe_failed: x',
        python: '3.12.12',
        pillow: '12.1.0',
      })
    } finally {
      cleanup(uv)
    }
  })

  it('synthesizes uv_failed when uv exits non-zero without contract JSON', async () => {
    const uv = makeFakeUv('echo "No solution found" >&2; exit 7')
    try {
      const outcome = await runPythonCheck({
        uv,
        script: 'python_check.py',
        env: { PATH: process.env.PATH ?? '' },
        timeoutMs: 10_000,
      })

      expect(outcome.ok).toBe(false)
      expect(outcome.exitCode).toBe(1)
      expect(JSON.parse(outcome.line)).toEqual({ ok: false, reason: 'uv_failed', python: null, pillow: null })
      expect(outcome.detail).toContain('uv_failed: exit 7')
      expect(outcome.detail).toContain('No solution found')
    } finally {
      cleanup(uv)
    }
  })

  it('synthesizes invalid_output when uv exits zero without contract JSON', async () => {
    const uv = makeFakeUv('echo "not json"; exit 0')
    try {
      const outcome = await runPythonCheck({
        uv,
        script: 'python_check.py',
        env: { PATH: process.env.PATH ?? '' },
        timeoutMs: 10_000,
      })

      expect(outcome.ok).toBe(false)
      expect(JSON.parse(outcome.line)).toEqual({ ok: false, reason: 'invalid_output', python: null, pillow: null })
      expect(outcome.detail).toContain('invalid_output')
    } finally {
      cleanup(uv)
    }
  })

  it('synthesizes timeout and kills the child when the deadline passes', async () => {
    const uv = makeFakeUv('sleep 30; echo \'{"ok":true,"reason":null,"python":"x","pillow":"y"}\'')
    try {
      const started = Date.now()
      const outcome = await runPythonCheck({
        uv,
        script: 'python_check.py',
        env: { PATH: process.env.PATH ?? '' },
        timeoutMs: 250,
      })
      const elapsed = Date.now() - started

      expect(elapsed).toBeLessThan(10_000)
      expect(outcome.ok).toBe(false)
      expect(outcome.exitCode).toBe(1)
      expect(JSON.parse(outcome.line)).toEqual({ ok: false, reason: 'timeout', python: null, pillow: null })
      expect(outcome.detail).toContain('timeout: no exit within 250ms')
    } finally {
      cleanup(uv)
    }
  })

  it('synthesizes uv_missing when the uv binary does not exist', async () => {
    const outcome = await runPythonCheck({
      uv: join(tmpdir(), 'definitely-missing-uv-POO-286'),
      script: 'python_check.py',
      env: {},
      timeoutMs: 10_000,
    })

    expect(outcome.ok).toBe(false)
    expect(outcome.exitCode).toBe(1)
    expect(JSON.parse(outcome.line)).toEqual({ ok: false, reason: 'uv_missing', python: null, pillow: null })
    expect(outcome.detail).toContain('uv_missing')
  })
})

describe('buildPoloPythonEnv child-spawn integration', () => {
  it('feeds a real Bun.spawn env without undefined values leaking through', async () => {
    const uvFixture = mkdtempSync(join(tmpdir(), 'polo-python-env-'))
    const uv = join(uvFixture, 'uv')
    writeFileSync(uv, '#!/bin/sh\nprintf \'%s\\n\' "$UV_DEFAULT_INDEX" "$UV_INDEX_URL"\n')
    chmodSync(uv, 0o755)
    try {
      const proc = Bun.spawn([uv, 'run', '--quiet', '--python', '3.12', 'x.py'], {
        env: buildPoloPythonEnv({ UV_INDEX_URL: 'https://stale.example/simple/' }),
        stdin: 'ignore',
        stdout: 'pipe',
        stderr: 'pipe',
      })
      const stdout = await new Response(proc.stdout).text()
      await proc.exited

      // Fake uv prints "$UV_DEFAULT_INDEX" then "$UV_INDEX_URL" on separate lines.
      const [defaultIndex, strippedIndexUrl] = stdout.split('\n')
      expect(defaultIndex).toBe(POLO_PYTHON_MIRRORS.uvDefaultIndex.default)
      expect(strippedIndexUrl).toBe('')
    } finally {
      rmSync(uvFixture, { recursive: true, force: true })
    }
  })
})
