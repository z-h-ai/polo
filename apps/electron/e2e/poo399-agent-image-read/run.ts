#!/usr/bin/env bun
/**
 * POO-399 — packaged-agent image-read rehearsal CLI (unit U7 driver).
 *
 * Runs the line-level probe (probe.ts) against an INSTALLED/packaged app's
 * Resources directory:
 *
 *   bun apps/electron/e2e/poo399-agent-image-read/run.ts \
 *     --resources <…/Polo AI.app/Contents/Resources> \
 *     --evidence-dir <repo-external directory>
 *
 * Add --simulate-unavailable to mask EVERY photon wasm read (the
 * image-component-unavailable mode). Evidence JSON lands in the evidence
 * dir; the exit code is 0 if and only if every scenario passed AND
 * maskedReads > 0 (the frozen build-machine wasm path was exercised and
 * rejected, so the rehearsal cannot silently pass on the build machine).
 */

import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { runAgentImageReadProbe } from './probe.ts'

const SCENARIOS = ['small', 'large'] as const

function fail(message: string): never {
  console.error(`[poo399-run] ${message}`)
  process.exit(2)
}

const { values } = parseArgs({
  options: {
    resources: { type: 'string' },
    'simulate-unavailable': { type: 'boolean', default: false },
    'evidence-dir': { type: 'string' },
  },
  strict: true,
})

if (!values.resources) fail('--resources <packaged Resources dir> is required')
if (!values['evidence-dir']) fail('--evidence-dir <repo-external dir> is required')

const resourcesDir = resolve(values.resources)
const evidenceDir = resolve(values['evidence-dir'])
if (!existsSync(resourcesDir)) fail(`resources dir not found: ${resourcesDir}`)

// mac: <Resources>/app/resources/pi-agent-server/index.js — the first path
// the packaged runtime resolver picks (落点甲). Windows/Linux containers
// use resources/app/... too (electron-builder layout), so one shape covers
// the rehearsal platforms.
const serverPath = join(resourcesDir, 'app', 'resources', 'pi-agent-server', 'index.js')
if (!existsSync(serverPath)) fail(`staged pi agent bundle not found: ${serverPath}`)

const allowWasmDir = values['simulate-unavailable'] ? null : dirname(serverPath)

// The runtime production actually uses for the agent subprocess: the bundled
// bun (resources/vendor/bun), falling back to plain node for dev setups.
const bunName = process.platform === 'win32' ? 'bun.exe' : 'bun'
const bundledBun = join(resourcesDir, 'vendor', 'bun', bunName)
const runtime = existsSync(bundledBun) ? bundledBun : 'node'

const maskModule = join(import.meta.dir, 'photon-wasm-mask.cjs')
const workDir = mkdtempSync(join(tmpdir(), 'poo399-run-work-'))
mkdirSync(evidenceDir, { recursive: true })

console.log(`[poo399-run] resources  : ${resourcesDir}`)
console.log(`[poo399-run] server     : ${serverPath}`)
console.log(`[poo399-run] runtime    : ${runtime}`)
console.log(`[poo399-run] mode       : ${values['simulate-unavailable'] ? 'simulate-unavailable' : 'normal'}`)
console.log(`[poo399-run] allowDir   : ${allowWasmDir ?? '(none — every wasm read is masked)'}`)

const result = await runAgentImageReadProbe({
  runtime,
  serverPath,
  workDir,
  maskModule,
  allowWasmDir,
  scenarios: [...SCENARIOS],
})

rmSync(workDir, { recursive: true, force: true })

const evidencePath = join(
  evidenceDir,
  `poo399-agent-image-read-${result.mode}-${new Date().toISOString().replace(/[:.]/g, '-')}.json`,
)
writeFileSync(evidencePath, JSON.stringify({ ...result, evidencePath, resourcesDir, serverPath, runtime }, null, 2))

for (const scenario of result.scenarios) {
  console.log(
    `[poo399-run] ${result.mode}/${scenario.scenario}: passed=${scenario.scenarioPassed}`
      + ` imageReachedModel=${scenario.imageReachedModel} imageIsOriginal=${scenario.imageIsOriginal}`
      + ` resizedNote=${scenario.resizedNote} honestUnavailableNote=${scenario.honestUnavailableNote}`
      + ` omittedNote=${scenario.omittedNote} toolText=${JSON.stringify(scenario.toolText)}`,
  )
}
console.log(`[poo399-run] maskedReads=${result.maskedReads} passed=${result.passed}`)
console.log(`[poo399-run] evidence: ${evidencePath}`)
if (result.stderrTail) console.error(result.stderrTail)

process.exit(result.passed ? 0 : 1)
