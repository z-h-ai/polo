#!/usr/bin/env bun
/**
 * POO-345 Gate #1 (Release Blocker) — Packaged-build state sharing proof.
 *
 * Spawns the ACTUAL built production artifacts in one Node process:
 *   node --require apps/electron/dist/interceptor.cjs packages/pi-agent-server/dist/index.js
 *
 * Against a local mock OpenAI-compatible SSE server (zero external calls), proves:
 * 1. Unset registry (prompt without activeSessionTools) → all 3 session tools present in wire body.tools.
 * 2. On-demand prompt (activeSessionTools: ['mcp__session__load_tools']) → ONLY load_tools kept
 *    among session tools; render_ui & generate_app dropped; pool tool named `mcp__session__external_op`
 *    is immune (explicit registered list, not prefix!).
 * 3. Mid-turn atomic activation (tool_execute_response with activeSessionTools: ['mcp__session__render_ui']) →
 *    VERY NEXT outbound HTTP request carries ['mcp__session__load_tools', 'mcp__session__render_ui']
 *    at the tail of body.tools, and still omits generate_app.
 * 4. Subsequent prompt without activeSessionTools → clears back to unset and restores all 3 session tools.
 */
import { mkdtempSync, mkdirSync, rmSync, existsSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { spawn } from 'node:child_process';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { randomUUID } from 'node:crypto';

export interface PackagedWireSnapshot {
  requestIndex: number;
  toolNames: string[];
  sessionTools: string[];
  hasPoolSessionNamedTool: boolean;
  lastTool: string;
}

export interface PackagedProofResult {
  passed: boolean;
  nodeVersion: string;
  interceptorBundle: string;
  serverBundle: string;
  snapshots: PackagedWireSnapshot[];
  checks: Record<string, boolean>;
  error?: string;
}

const LOAD_TOOL = 'mcp__session__load_tools';
const RENDER_TOOL = 'mcp__session__render_ui';
const GENAPP_TOOL = 'mcp__session__generate_app';
const POOL_TRAP_TOOL = 'mcp__session__external_op';

function sseChunk(obj: unknown): string {
  return `data: ${JSON.stringify(obj)}\n\n`;
}

export async function runPackagedBuildProof(repoRoot: string): Promise<PackagedProofResult> {
  const interceptorBundle = resolve(repoRoot, 'apps/electron/dist/interceptor.cjs');
  const serverBundle = resolve(repoRoot, 'packages/pi-agent-server/dist/index.js');
  if (!existsSync(interceptorBundle)) {
    throw new Error(`Missing interceptor bundle: ${interceptorBundle} — run bun run electron:build first`);
  }
  if (!existsSync(serverBundle)) {
    throw new Error(`Missing pi-agent-server bundle: ${serverBundle} — run (cd packages/pi-agent-server && bun run build) first`);
  }

  const isoHome = mkdtempSync(join(tmpdir(), 'polo-pkg-proof-'));
  const workDir = join(isoHome, 'work');
  const sessionPath = join(isoHome, 'session');
  const plansDir = join(sessionPath, 'plans');
  mkdirSync(workDir, { recursive: true });
  mkdirSync(plansDir, { recursive: true });

  const snapshots: PackagedWireSnapshot[] = [];
  let reqCounter = 0;

  // Local mock OpenAI-completions SSE server
  const mockServer = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const parsed = JSON.parse(Buffer.concat(chunks).toString('utf-8')) as Record<string, unknown>;
    reqCounter += 1;
    const tools = Array.isArray(parsed.tools) ? parsed.tools : [];
    const names = tools.map((t: Record<string, unknown>) => {
      if (typeof t.name === 'string') return t.name;
      const fn = t.function as Record<string, unknown> | undefined;
      return typeof fn?.name === 'string' ? fn.name : '';
    });
    snapshots.push({
      requestIndex: reqCounter,
      toolNames: names,
      sessionTools: names.filter(n => n === LOAD_TOOL || n === RENDER_TOOL || n === GENAPP_TOOL),
      hasPoolSessionNamedTool: names.includes(POOL_TRAP_TOOL),
      lastTool: names[names.length - 1] ?? '',
    });

    res.statusCode = 200;
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');

    const id = `chatcmpl-mock-${reqCounter}`;
    const created = Math.floor(Date.now() / 1000);
    const model = String(parsed.model ?? 'mock-model');

    // Request 2 (Turn 2, first request with activeSessionTools=[LOAD_TOOL]): emit tool call to load_tools!
    if (reqCounter === 2) {
      res.write(sseChunk({
        id, object: 'chat.completion.chunk', created, model,
        choices: [{
          index: 0,
          delta: {
            role: 'assistant',
            tool_calls: [{
              index: 0,
              id: 'call_load_1',
              type: 'function',
              function: {
                name: LOAD_TOOL,
                arguments: JSON.stringify({ tools: ['render_ui'], _intent: 'load render_ui', _displayName: 'Load Tools' }),
              },
            }],
          },
          finish_reason: null,
        }],
      }));
      res.write(sseChunk({
        id, object: 'chat.completion.chunk', created, model,
        choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
        usage: { prompt_tokens: 1000, completion_tokens: 20, total_tokens: 1020 },
      }));
      res.write('data: [DONE]\n\n');
      res.end();
      return;
    }

    // All other requests: plain assistant reply
    res.write(sseChunk({
      id, object: 'chat.completion.chunk', created, model,
      choices: [{ index: 0, delta: { role: 'assistant', content: `mock-ok-${reqCounter}` }, finish_reason: null }],
    }));
    res.write(sseChunk({
      id, object: 'chat.completion.chunk', created, model,
      choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
      usage: { prompt_tokens: 1000, completion_tokens: 10, total_tokens: 1010 },
    }));
    res.write('data: [DONE]\n\n');
    res.end();
  });

  await new Promise<void>(r => mockServer.listen(0, '127.0.0.1', r));
  const port = (mockServer.address() as { port: number }).port;
  const mockBaseUrl = `http://127.0.0.1:${port}/v1`;

  // Use REAL `node` (not bun) with `--require dist/interceptor.cjs` + `packages/pi-agent-server/dist/index.js`
  const child = spawn(
    'node',
    ['--require', interceptorBundle, serverBundle],
    {
      cwd: repoRoot,
      env: {
        ...process.env,
        HOME: isoHome,
        POLO_AI_CONFIG_DIR: join(isoHome, '.polo-ai'),
        POLO_AI_INTERCEPTOR_DISABLE_AUTO_INSTALL: '0',
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    },
  );

  const stderrBuf: string[] = [];
  child.stderr.on('data', (c: Buffer) => stderrBuf.push(c.toString('utf-8')));

  const send = (msg: Record<string, unknown>) => child.stdin.write(JSON.stringify(msg) + '\n');

  let readyResolve: (() => void) | null = null;
  let turnResolve: (() => void) | null = null;
  let lineBuf = '';
  child.stdout.on('data', (chunk: Buffer) => {
    lineBuf += chunk.toString('utf-8');
    let nl: number;
    while ((nl = lineBuf.indexOf('\n')) !== -1) {
      const line = lineBuf.slice(0, nl).trim();
      lineBuf = lineBuf.slice(nl + 1);
      if (!line) continue;
      let msg: Record<string, unknown>;
      try { msg = JSON.parse(line) as Record<string, unknown>; } catch { continue; }
      if (msg.type === 'ready') {
        readyResolve?.();
      } else if (msg.type === 'pre_tool_use_request') {
        send({ type: 'pre_tool_use_response', requestId: msg.requestId, action: 'allow' });
      } else if (msg.type === 'tool_execute_request') {
        // Atomically activate RENDER_TOOL on tool_execute_response
        send({
          type: 'tool_execute_response',
          requestId: msg.requestId,
          result: { content: 'Activated mcp__session__render_ui', isError: false },
          activeSessionTools: [RENDER_TOOL],
        });
      } else if (msg.type === 'event') {
        const ev = msg.event as Record<string, unknown>;
        if (ev.type === 'agent_end') turnResolve?.();
      }
    }
  });

  async function runTurn(id: string, message: string, activeSessionTools?: string[]): Promise<void> {
    const done = new Promise<void>((res, rej) => {
      const timer = setTimeout(() => rej(new Error(`Turn ${id} timed out. stderr: ${stderrBuf.join('').slice(-600)}`)), 20_000);
      turnResolve = () => { clearTimeout(timer); res(); };
    });
    const payload: Record<string, unknown> = {
      type: 'prompt',
      id,
      canonicalTurnId: randomUUID(),
      message,
      systemPrompt: 'Packaged build proof system prompt.',
    };
    if (activeSessionTools !== undefined) {
      payload.activeSessionTools = activeSessionTools;
    }
    send(payload);
    await done;
  }

  try {
    const ready = new Promise<void>((res, rej) => {
      const timer = setTimeout(() => rej(new Error(`Server ready timed out. stderr: ${stderrBuf.join('').slice(-600)}`)), 20_000);
      readyResolve = () => { clearTimeout(timer); res(); };
    });

    send({
      type: 'init',
      apiKey: 'mock-key-not-secret',
      model: 'mock-model',
      cwd: workDir,
      thinkingLevel: 'off',
      workspaceRootPath: workDir,
      sessionId: 'pkg-proof-sess',
      sessionPath,
      workingDirectory: workDir,
      plansFolderPath: plansDir,
      providerType: 'pi_compat',
      authType: 'api_key_with_endpoint',
      baseUrl: mockBaseUrl,
      customEndpoint: { api: 'openai-completions', supportsImages: false },
      customModels: ['mock-model'],
      piAuth: { provider: 'openai', credential: { type: 'api_key', key: 'mock-key-not-secret' } },
    });
    await ready;

    // Register 3 session tools AND 1 pool tool whose name starts with `mcp__session__`
    const dummySchema = { type: 'object', properties: { x: { type: 'string' } } };
    send({
      type: 'register_tools',
      scope: 'session',
      tools: [
        { name: LOAD_TOOL, description: 'Load tools', inputSchema: dummySchema },
        { name: RENDER_TOOL, description: 'Render UI', inputSchema: dummySchema },
        { name: GENAPP_TOOL, description: 'Generate App', inputSchema: dummySchema },
      ],
    });
    send({
      type: 'register_tools',
      scope: 'pool',
      tools: [
        { name: POOL_TRAP_TOOL, description: 'Pool tool from source named session', inputSchema: dummySchema },
      ],
    });

    // Turn 1 (Req 1): unset (no activeSessionTools) -> all 3 session tools present
    await runTurn('turn-1', 'turn 1 unset');
    // Turn 2 (Req 2 -> load_tools -> Req 3): filtered -> mid-turn tail-append activation
    await runTurn('turn-2', 'turn 2 on-demand', [LOAD_TOOL]);
    // Turn 3 (Req 4): unset again -> all 3 session tools restored
    await runTurn('turn-3', 'turn 3 back to unset');

    send({ type: 'shutdown' });
    await new Promise(r => setTimeout(r, 200));
    child.kill('SIGTERM');

    const [s1, s2, s3, s4] = snapshots;
    const checks: Record<string, boolean> = {
      capturedFourRequests: snapshots.length === 4,
      req1UnsetHasAllThreeSessionTools: Boolean(s1 && s1.sessionTools.length === 3),
      req2OnDemandHasOnlyLoadTools: Boolean(
        s2
        && s2.sessionTools.length === 1
        && s2.sessionTools[0] === LOAD_TOOL
        && s2.lastTool === LOAD_TOOL
      ),
      req2PoolTrapImmune: Boolean(s2 && s2.hasPoolSessionNamedTool),
      req3MidTurnActivatedRenderUiAtTail: Boolean(
        s3
        && s3.sessionTools.length === 2
        && s3.sessionTools[0] === LOAD_TOOL
        && s3.sessionTools[1] === RENDER_TOOL
        && s3.lastTool === RENDER_TOOL
        && !s3.toolNames.includes(GENAPP_TOOL)
      ),
      req3PoolTrapStillImmune: Boolean(s3 && s3.hasPoolSessionNamedTool),
      req4UnsetRestoresAllThreeSessionTools: Boolean(s4 && s4.sessionTools.length === 3),
    };

    return {
      passed: Object.values(checks).every(Boolean),
      nodeVersion: process.version,
      interceptorBundle,
      serverBundle,
      snapshots,
      checks,
    };
  } finally {
    try { child.kill('SIGKILL'); } catch {}
    mockServer.close();
    rmSync(isoHome, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  const repoRoot = process.argv[2] ?? process.cwd();
  const outPath = process.argv[3];
  const result = await runPackagedBuildProof(repoRoot);
  const text = JSON.stringify(result, null, 2);
  if (outPath) {
    writeFileSync(outPath, text + '\n', { mode: 0o600 });
  }
  console.log(text);
  if (!result.passed) process.exitCode = 1;
}
