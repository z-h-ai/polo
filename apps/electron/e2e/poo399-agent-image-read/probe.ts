/**
 * POO-399 — line-level agent image-read probe.
 *
 * Drives a REAL pi agent server bundle (the staged production artifact, or
 * the package copy on a user machine) against a local mock OpenAI-compatible
 * SSE service, with the photon-wasm-mask.cjs shim preloaded so every wasm
 * read outside the allowed directory fails. Per scenario (small / large) the
 * mock makes the agent call the built-in read tool on a real PNG in workDir
 * and captures the NEXT model request — where the tool result text and the
 * image payload (if any) travel to the model.
 *
 * SCENARIO ISOLATION (review P1-1): pi-ai resends the full conversation
 * every request, so a previous scenario's image and tool texts stay in the
 * history of the NEXT scenario's request. Judgment therefore slices each
 * captured request by THIS turn's tool_call_id: tool text comes only from
 * the tool message carrying that id, and image payloads only from messages
 * at/after the assistant message that issued it (pi-ai relays tool-result
 * images in a "Attached image(s) from tool result:" user message that
 * follows the tool message). History from earlier scenarios is excluded.
 *
 * SIMULATE-LARGE FIXTURE (review P1-2): with the image library down there
 * are no pixel dimensions, so the byte-budget fallback keys on the base64
 * payload size alone. The simulate mode's large scenario therefore uses an
 * incompressible noise PNG whose base64 payload is at/above the upstream
 * inline budget (4,718,592) — otherwise the direct-send branch would keep
 * the honest-unavailable message from ever firing. Normal mode keeps the
 * 3000×3000 image that exercises the real resize.
 *
 * `maskedReads > 0` is the load-bearing proof (plan 问题五): it shows the
 * frozen build-machine wasm path was exercised and rejected, so the
 * rehearsal result comes from the wasm NEXT TO THE BUNDLE (normal mode) or
 * from a genuinely unavailable image component (simulate mode,
 * `allowWasmDir: null`).
 *
 * Shared by the pipeline test (real build + staging → probe under node) and
 * the U7 rehearsal CLI (run.ts → probe under the packaged runtime).
 */

import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { deflateSync } from 'node:zlib'
import { randomBytes, randomUUID } from 'node:crypto'

export type ProbeScenarioName = 'small' | 'large'
export type ProbeMode = 'normal' | 'simulate'

export interface AgentImageReadProbeOptions {
  /** The executable that runs the server bundle (node / packaged bun / Electron-as-node). */
  runtime: string
  /** The pi agent server bundle to run. */
  serverPath: string
  /** Working directory the agent session runs in; the probe writes the scenario PNGs here. */
  workDir: string
  /** Absolute path of photon-wasm-mask.cjs. */
  maskModule: string
  /** The only directory whose photon wasm reads are allowed; null = mask everything (simulate unavailable). */
  allowWasmDir: string | null
  /** Scenario names to run, in order. */
  scenarios: ProbeScenarioName[]
}

export interface AgentImageReadProbeScenarioResult {
  scenario: ProbeScenarioName
  /** The next model request after the read carried an image payload. */
  imageReachedModel: boolean
  /** The payload equals the ORIGINAL file bytes (no resize, no loss). */
  imageIsOriginal: boolean
  /** The tool text carried the resize dimension note. */
  resizedNote: boolean
  /** The tool text carried the honest "component unavailable" message. */
  honestUnavailableNote: boolean
  /** The tool text carried the OLD misleading "could not be resized below …" message. */
  omittedNote: boolean
  /** The full tool-result text the model saw. */
  toolText: string
  /** The image payload length in base64 characters (when one reached the model). */
  imageBase64Length?: number
  /** This scenario's own verdict (mode-aware judgment table). */
  scenarioPassed: boolean
}

export interface AgentImageReadProbeResult {
  passed: boolean
  /** Number of wasm reads the shim rejected (must be > 0 for a valid rehearsal). */
  maskedReads: number
  mode: ProbeMode
  scenarios: AgentImageReadProbeScenarioResult[]
  /** Tail of the agent process stderr (diagnostics; includes [poo399-mask] lines). */
  stderrTail: string
  error?: string
}

// ---------------------------------------------------------------------------
// Minimal PNG encoder (stdlib only) — same construction as the unit tests in
// packages/pi-agent-server/src/__tests__.
// ---------------------------------------------------------------------------

const CRC32_TABLE = (() => {
  const table = new Int32Array(256)
  for (let n = 0; n < 256; n += 1) {
    let c = n
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    table[n] = c
  }
  return table
})()

function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff
  for (const byte of bytes) c = CRC32_TABLE[(c ^ byte) & 0xff]! ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}

function pngChunk(type: string, data: Uint8Array): Buffer {
  const length = Buffer.alloc(4)
  length.writeUInt32BE(data.length, 0)
  const body = Buffer.concat([Buffer.from(type, 'ascii'), Buffer.from(data)])
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(body), 0)
  return Buffer.concat([length, body, crc])
}

function makePng(width: number, height: number): Buffer {
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8
  ihdr[9] = 2
  const stride = 1 + width * 3
  const raw = Buffer.alloc(height * stride)
  for (let y = 0; y < height; y += 1) {
    const rowStart = y * stride
    raw[rowStart] = 0
    for (let x = 0; x < width; x += 1) {
      const at = rowStart + 1 + x * 3
      raw[at] = (x + y) % 256
      raw[at + 1] = x % 256
      raw[at + 2] = y % 256
    }
  }
  const idat = deflateSync(raw, { level: 6 })
  return Buffer.concat([signature, pngChunk('IHDR', ihdr), pngChunk('IDAT', idat), pngChunk('IEND', new Uint8Array(0))])
}

/** Upstream `DEFAULT_MAX_BYTES` (pi-coding-agent dist/utils/image-resize.js):
 * the base64 payload budget the byte-budget fallback compares against. */
const INLINE_IMAGE_BYTE_BUDGET = 4_718_592

/**
 * An incompressible PNG: random noise pixels, so deflate cannot shrink it.
 * Sized so its base64 payload is safely at/above the inline byte budget
 * (raw 1440×960×3 + filter bytes ≈ 4.15 MB → base64 ≈ 5.5 MB). This is the
 * simulate-large fixture: only a payload at/above the budget forces the
 * honest "component unavailable" branch when the library is down.
 */
function makeNoisePng(width: number, height: number): Buffer {
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8
  ihdr[9] = 2
  const stride = 1 + width * 3
  const raw = Buffer.alloc(height * stride)
  for (let y = 0; y < height; y += 1) {
    const rowStart = y * stride
    raw[rowStart] = 0
    randomBytes(width * 3).copy(raw, rowStart + 1)
  }
  const idat = deflateSync(raw, { level: 6 })
  return Buffer.concat([signature, pngChunk('IHDR', ihdr), pngChunk('IDAT', idat), pngChunk('IEND', new Uint8Array(0))])
}

// ---------------------------------------------------------------------------

const IMAGE_IN_REQUEST_PATTERN = /data:image\/(?:png|jpeg);base64,([A-Za-z0-9+/=]+)/
const RESIZED_NOTE_PATTERN = /\[Image: original (\d+)x(\d+), displayed at (\d+)x(\d+)\./
const HONEST_UNAVAILABLE_MARKER =
  'the image processing component is unavailable in this installation'
const OMITTED_MARKER = 'could not be resized below the inline image size limit'

interface MockRequestRecord {
  body: Record<string, unknown>
}

function sseChunk(obj: unknown): string {
  return `data: ${JSON.stringify(obj)}\n\n`
}

function respondSse(res: ServerResponse, chunks: unknown[]): void {
  res.statusCode = 200
  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8')
  for (const chunk of chunks) res.write(sseChunk(chunk))
  res.write('data: [DONE]\n\n')
  res.end()
}

/**
 * Judge one scenario against the plan's expectation table.
 * normal-small: image in request, payload == original, no notes.
 * normal-large: image in request (resized), dimension note, no omission.
 * simulate-small: image still in request, payload == original.
 * simulate-large: NO image, honest message, never the old omission wording.
 */
function judgeScenario(
  mode: ProbeMode,
  scenario: ProbeScenarioName,
  result: AgentImageReadProbeScenarioResult,
): boolean {
  if (mode === 'normal') {
    if (scenario === 'small') {
      return (
        result.imageReachedModel
        && result.imageIsOriginal
        && result.toolText.includes('Read image file [image/png]')
        && !result.omittedNote
        && !result.resizedNote
      )
    }
    return (
      result.imageReachedModel
      && !result.imageIsOriginal
      && result.resizedNote
      && !result.omittedNote
    )
  }
  if (scenario === 'small') {
    return (
      result.imageReachedModel
      && result.imageIsOriginal
      && !result.resizedNote
      && !result.omittedNote
      && !result.honestUnavailableNote
    )
  }
  return !result.imageReachedModel && result.honestUnavailableNote && !result.omittedNote
}

export async function runAgentImageReadProbe(
  options: AgentImageReadProbeOptions,
): Promise<AgentImageReadProbeResult> {
  const mode: ProbeMode = options.allowWasmDir === null ? 'simulate' : 'normal'
  const scenarioResults: AgentImageReadProbeScenarioResult[] = []

  if (!existsSync(options.serverPath)) {
    return {
      passed: false,
      maskedReads: 0,
      mode,
      scenarios: [],
      stderrTail: '',
      error: `server bundle not found: ${options.serverPath}`,
    }
  }
  if (!existsSync(options.maskModule)) {
    return {
      passed: false,
      maskedReads: 0,
      mode,
      scenarios: [],
      stderrTail: '',
      error: `mask module not found: ${options.maskModule}`,
    }
  }

  // Scenario images on real disk — the read tool runs with real fs. Normal
  // mode's large image is 3000×3000 (decodable, exercises the real resize);
  // simulate mode's large image is the incompressible noise fixture whose
  // base64 payload reaches the inline budget (P1-2) so the byte-budget
  // fallback refuses it and the honest-unavailable message fires.
  mkdirSync(options.workDir, { recursive: true })
  const imageFiles: Record<ProbeScenarioName, { path: string; bytes: Buffer }> = {
    small: { path: join(options.workDir, 'poo399-small.png'), bytes: makePng(160, 209) },
    large: {
      path: join(options.workDir, 'poo399-large.png'),
      bytes: mode === 'simulate' ? makeNoisePng(1440, 960) : makePng(3000, 3000),
    },
  }
  if (mode === 'simulate') {
    const payloadLength = imageFiles.large.bytes.toString('base64').length
    if (payloadLength < INLINE_IMAGE_BYTE_BUDGET) {
      return {
        passed: false,
        maskedReads: 0,
        mode,
        scenarios: [],
        stderrTail: '',
        error:
          `simulate-large fixture base64 payload (${payloadLength}) is below the inline byte budget (${INLINE_IMAGE_BYTE_BUDGET}) — the honest-unavailable branch could never trigger; enlarge makeNoisePng`,
      }
    }
  }
  for (const scenario of options.scenarios) {
    const file = imageFiles[scenario]
    writeFileSync(file.path, file.bytes)
  }

  // Isolated config home — never touch the developer's real ~/.polo-ai.
  const isoHome = mkdtempSync(join(tmpdir(), 'poo399-probe-home-'))
  const workDir = options.workDir
  const sessionPath = join(isoHome, 'session')
  const plansDir = join(sessionPath, 'plans')
  mkdirSync(plansDir, { recursive: true })

  // Shared choreography state between the probe loop and the mock server.
  const state = {
    pendingPath: null as string | null,
    toolCallServed: false,
    scenarioStart: 0,
    /** The tool call id the mock issued for the CURRENT scenario (P1-1 isolation). */
    currentToolCallId: null as string | null,
  }
  const bodies: MockRequestRecord[] = []

  const mockServer = createServer((req: IncomingMessage, res: ServerResponse) => {
    void (async () => {
      const chunks: Buffer[] = []
      for await (const c of req) chunks.push(c as Buffer)
      const body = JSON.parse(Buffer.concat(chunks).toString('utf-8')) as Record<string, unknown>
      const record: MockRequestRecord = { body }
      bodies.push(record)
      const id = `chatcmpl-poo399-${bodies.length}`
      const created = Math.floor(Date.now() / 1000)
      const model = String(body.model ?? 'mock-model')

      if (!state.toolCallServed) {
        // Turn start: make the agent call the built-in read tool. The tool
        // call id doubles as the scenario-isolation key (P1-1): the judgment
        // only reads messages tied to it, so earlier scenarios' history
        // cannot leak into this scenario's verdict.
        state.toolCallServed = true
        const toolCallId = `call_read_${bodies.length}`
        state.currentToolCallId = toolCallId
        respondSse(res, [
          {
            id,
            object: 'chat.completion.chunk',
            created,
            model,
            choices: [
              {
                index: 0,
                delta: {
                  role: 'assistant',
                  tool_calls: [
                    {
                      index: 0,
                      id: toolCallId,
                      type: 'function',
                      function: { name: 'read', arguments: JSON.stringify({ path: state.pendingPath }) },
                    },
                  ],
                },
                finish_reason: null,
              },
            ],
          },
          {
            id,
            object: 'chat.completion.chunk',
            created,
            model,
            choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
            usage: { prompt_tokens: 1000, completion_tokens: 20, total_tokens: 1020 },
          },
        ])
        return
      }
      // Post-tool request: the image (when present) rides in THIS body.
      respondSse(res, [
        {
          id,
          object: 'chat.completion.chunk',
          created,
          model,
          choices: [{ index: 0, delta: { role: 'assistant', content: 'done' }, finish_reason: null }],
        },
        {
          id,
          object: 'chat.completion.chunk',
          created,
          model,
          choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
          usage: { prompt_tokens: 1000, completion_tokens: 10, total_tokens: 1010 },
        },
      ])
    })().catch((error) => {
      res.statusCode = 500
      res.end(String(error))
    })
  })

  await new Promise<void>((resolveListen) => mockServer.listen(0, '127.0.0.1', resolveListen))
  const port = (mockServer.address() as { port: number }).port
  const mockBaseUrl = `http://127.0.0.1:${port}/v1`

  // node → --require; bun → --preload (plan 「探针与演练脚本」).
  const runtimeName = basename(options.runtime).toLowerCase()
  const isBun = runtimeName === 'bun' || runtimeName === 'bun.exe'
  const preloadFlags = isBun ? ['--preload', options.maskModule] : ['--require', options.maskModule]
  const childEnv: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: isoHome,
    POLO_AI_CONFIG_DIR: join(isoHome, '.polo-ai'),
    E2E_POO399_WASM_ALLOW_DIR: options.allowWasmDir ?? '',
    ...(isBun ? {} : { ELECTRON_RUN_AS_NODE: '1' }),
  }
  const child = spawn(options.runtime, [...preloadFlags, options.serverPath], {
    cwd: workDir,
    env: childEnv,
    stdio: ['pipe', 'pipe', 'pipe'],
  })

  const stderrChunks: string[] = []
  child.stderr.on('data', (chunk: Buffer) => stderrChunks.push(chunk.toString('utf-8')))

  const send = (msg: Record<string, unknown>): void => {
    child.stdin.write(JSON.stringify(msg) + '\n')
  }

  let turnResolver: (() => void) | null = null
  let readyResolver: (() => void) | null = null
  let lineBuffer = ''
  child.stdout.on('data', (chunk: Buffer) => {
    lineBuffer += chunk.toString('utf-8')
    let newlineAt: number
    while ((newlineAt = lineBuffer.indexOf('\n')) !== -1) {
      const line = lineBuffer.slice(0, newlineAt).trim()
      lineBuffer = lineBuffer.slice(newlineAt + 1)
      if (!line) continue
      let msg: Record<string, unknown>
      try {
        msg = JSON.parse(line) as Record<string, unknown>
      } catch {
        continue
      }
      if (msg.type === 'ready') {
        readyResolver?.()
      } else if (msg.type === 'pre_tool_use_request') {
        send({ type: 'pre_tool_use_response', requestId: msg.requestId, action: 'allow' })
      } else if (msg.type === 'event') {
        const event = msg.event as Record<string, unknown> | undefined
        if (event?.type === 'agent_end') turnResolver?.()
      }
    }
  })

  let exitedEarly: string | null = null
  child.on('exit', (code) => {
    exitedEarly = `agent server exited with code ${code}: ${stderrChunks.join('').slice(-800)}`
  })

  try {
    // Await the init/ready handshake (the same shape the staged-chain test drives).
    const readyPromise = new Promise<void>((resolveReady, rejectReady) => {
      const timer = setTimeout(
        () => rejectReady(new Error(`server ready timed out. stderr: ${stderrChunks.join('').slice(-800)}`)),
        30000,
      )
      readyResolver = () => {
        clearTimeout(timer)
        readyResolver = null
        resolveReady()
      }
      child.on('exit', () => {
        clearTimeout(timer)
        rejectReady(new Error(exitedEarly ?? 'agent server exited before ready'))
      })
    })
    send({
      type: 'init',
      apiKey: 'mock-key-not-secret',
      model: 'mock-model',
      cwd: workDir,
      thinkingLevel: 'off',
      workspaceRootPath: workDir,
      sessionId: 'poo399-image-read',
      sessionPath,
      workingDirectory: workDir,
      plansFolderPath: plansDir,
      providerType: 'pi_compat',
      authType: 'api_key_with_endpoint',
      baseUrl: mockBaseUrl,
      customEndpoint: { api: 'openai-completions', supportsImages: true },
      customModels: ['mock-model'],
      piAuth: { provider: 'openai', credential: { type: 'api_key', key: 'mock-key-not-secret' } },
    })
    await readyPromise

    for (const scenario of options.scenarios) {
      const file = imageFiles[scenario]
      state.pendingPath = file.path
      state.toolCallServed = false
      state.scenarioStart = bodies.length

      const turnDone = new Promise<void>((resolveTurn, rejectTurn) => {
        const timer = setTimeout(
          () => rejectTurn(new Error(`scenario ${scenario} turn timed out. stderr: ${stderrChunks.join('').slice(-800)}`)),
          90000,
        )
        turnResolver = () => {
          clearTimeout(timer)
          turnResolver = null
          resolveTurn()
        }
      })

      send({
        type: 'prompt',
        id: `poo399-${scenario}`,
        canonicalTurnId: randomUUID(),
        message: `Use the read tool to read the file ${file.path}, then stop.`,
        systemPrompt: 'POO-399 image-read probe system prompt.',
      })
      await turnDone

      // Evaluate THIS scenario's own turn only (P1-1). pi-ai resends the full
      // conversation every request, so earlier scenarios' images and tool
      // texts are still present in the history of every later request. Slice
      // by the tool call id the mock issued for THIS turn: within each
      // captured request, start at the message that references it (the
      // assistant message carrying the tool call, or the tool message itself)
      // and take tool text only from the tool message with that id, and image
      // payloads only from that point onward (pi-ai relays tool-result images
      // in a "Attached image(s) from tool result:" user message right after
      // the tool message). History before that point is earlier turns.
      const toolCallId = state.currentToolCallId
      let toolText = ''
      let imageBase64: string | null = null
      const scenarioBodies = bodies.slice(state.scenarioStart)
      for (const record of scenarioBodies) {
        const messages = (Array.isArray(record.body.messages) ? record.body.messages : []) as Array<Record<string, unknown>>
        const turnStart = messages.findIndex((message) => {
          if (message.tool_call_id === toolCallId) return true
          const calls = Array.isArray(message.tool_calls) ? (message.tool_calls as Array<Record<string, unknown>>) : []
          return calls.some((call) => call?.id === toolCallId)
        })
        if (turnStart === -1) continue
        for (const message of messages.slice(turnStart)) {
          if (message.role === 'tool' && message.tool_call_id === toolCallId) {
            const content = message.content
            toolText += typeof content === 'string' ? `\n${content}` : `\n${JSON.stringify(content)}`
          }
          if (imageBase64 === null) {
            const content = message.content
            const serialized = typeof content === 'string' ? content : JSON.stringify(content)
            const match = IMAGE_IN_REQUEST_PATTERN.exec(serialized)
            if (match) imageBase64 = match[1]!
          }
        }
      }
      toolText = toolText.trim()

      const dimensionNote = RESIZED_NOTE_PATTERN.exec(toolText)
      const result: AgentImageReadProbeScenarioResult = {
        scenario,
        imageReachedModel: imageBase64 !== null,
        imageIsOriginal: imageBase64 === file.bytes.toString('base64'),
        resizedNote: dimensionNote !== null,
        honestUnavailableNote: toolText.includes(HONEST_UNAVAILABLE_MARKER),
        omittedNote: toolText.includes(OMITTED_MARKER),
        toolText,
        scenarioPassed: false,
      }
      if (imageBase64 !== null) result.imageBase64Length = imageBase64.length
      result.scenarioPassed = judgeScenario(mode, scenario, result)
      scenarioResults.push(result)
    }

    send({ type: 'shutdown' })
    await new Promise((resolvePause) => setTimeout(resolvePause, 200))
  } catch (error) {
    return {
      passed: false,
      maskedReads: countMaskedLines(stderrChunks.join('')),
      mode,
      scenarios: scenarioResults,
      stderrTail: stderrChunks.join('').slice(-2000),
      error: error instanceof Error ? error.message : String(error),
    }
  } finally {
    try {
      child.kill('SIGKILL')
    } catch {
      // already gone
    }
    mockServer.close()
    rmSync(isoHome, { recursive: true, force: true })
  }

  const stderrText = stderrChunks.join('')
  const maskedReads = countMaskedLines(stderrText)
  const passed = scenarioResults.length > 0 && scenarioResults.every((r) => r.scenarioPassed) && maskedReads > 0
  return { passed, maskedReads, mode, scenarios: scenarioResults, stderrTail: stderrText.slice(-2000) }
}

function countMaskedLines(stderr: string): number {
  return (stderr.match(/^\[poo399-mask\] masked /gm) ?? []).length
}
