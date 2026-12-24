import { expect, test } from 'bun:test'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

async function createFourSkillFixture(root: string): Promise<string> {
  const skillsDir = join(root, 'bundled-skills')
  const fixtures = [
    ['image-to-editable-ui', 'Convert design screenshots into editable HTML/CSS UI', '# Image to Editable UI\n'],
    ['imagegen-frontend-web', 'Generate visual frontend assets', '# Imagegen Frontend Web\n'],
    ['polo-airdrop-deploy', 'Deploy static projects to Polo AirDrop', '# Polo AirDrop Deploy\n'],
    ['product-maker', 'End-to-end product maker workflow', '# 全能制作师\nBuild, preview, and deploy static web apps.\n'],
  ] as const
  for (const [slug, desc, body] of fixtures) {
    const dir = join(skillsDir, slug)
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, 'SKILL.md'), `---\nname: ${slug}\ndescription: ${desc}\n---\n${body}`, 'utf8')
  }
  return skillsDir
}

test('POO-242 app-sandbox real subprocess: path/symlink isolation, read-only bundled skills, proxy tools & full 4-step streaming loop', async () => {
  const outer = await mkdtemp(join(tmpdir(), 'polo-app-sandbox-'))
  const cwd = join(outer, 'project-cwd')
  const siblingEvilDir = join(outer, 'project-cwd-evil')
  const outsideFile = join(outer, 'outside.txt')
  await mkdir(cwd, { recursive: true })
  await mkdir(siblingEvilDir, { recursive: true })
  await writeFile(outsideFile, 'TOP_SECRET_OUTSIDE', 'utf8')
  await writeFile(join(siblingEvilDir, 'secret.txt'), 'SIBLING_PREFIX_SECRET', 'utf8')
  await symlink(outsideFile, join(cwd, 'escape-link.txt'))
  await symlink(siblingEvilDir, join(cwd, 'symlink-parent'))

  const bundledSkillsDir = await createFourSkillFixture(outer)

  const bodies: any[] = []
  const messages: any[] = []
  const toolExecRequests: any[] = []
  let step = 0

  const provider = Bun.serve({
    port: 0,
    async fetch(req) {
      const body = await req.json() as any
      bodies.push(body)
      step++

      const sse = (delta: unknown, finish: string | null) =>
        `data: ${JSON.stringify({ id: `s-${step}`, object: 'chat.completion.chunk', model: 'test-model', choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`

      if (step === 1) {
        // Step 1: read bundled skill (allowed) + all boundary rejections:
        // - read ../outside.txt (outside cwd)
        // - read escape-link.txt (symlink file)
        // - write into bundledSkillsDir (outside writable cwd)
        // - write through intermediate symlink parent into new subdir (symlink-parent/new-sub/pwn.txt)
        // - read sibling prefix escape (../project-cwd-evil/secret.txt)
        // - edit outside cwd (../outside.txt)
        // - ls outside cwd (..)
        // - ls bundledSkillsDir (ls is cwd-only, never bundledSkillsDir)
        const toolCalls = [
          { index: 0, id: 'call-read-skill', type: 'function', function: { name: 'read', arguments: JSON.stringify({ path: join(bundledSkillsDir, 'product-maker', 'SKILL.md') }) } },
          { index: 1, id: 'call-read-outside', type: 'function', function: { name: 'read', arguments: JSON.stringify({ path: '../outside.txt' }) } },
          { index: 2, id: 'call-read-symlink', type: 'function', function: { name: 'read', arguments: JSON.stringify({ path: 'escape-link.txt' }) } },
          { index: 3, id: 'call-write-skills', type: 'function', function: { name: 'write', arguments: JSON.stringify({ path: join(bundledSkillsDir, 'product-maker', 'hacked.txt'), content: 'nope' }) } },
          { index: 4, id: 'call-write-symlink-parent', type: 'function', function: { name: 'write', arguments: JSON.stringify({ path: 'symlink-parent/new-sub/pwn.txt', content: 'escaped' }) } },
          { index: 5, id: 'call-read-sibling-prefix', type: 'function', function: { name: 'read', arguments: JSON.stringify({ path: '../project-cwd-evil/secret.txt' }) } },
          { index: 6, id: 'call-edit-outside', type: 'function', function: { name: 'edit', arguments: JSON.stringify({ path: '../outside.txt', oldText: 'TOP', newText: 'HACK' }) } },
          { index: 7, id: 'call-ls-outside', type: 'function', function: { name: 'ls', arguments: JSON.stringify({ path: '..' }) } },
          { index: 8, id: 'call-ls-skills', type: 'function', function: { name: 'ls', arguments: JSON.stringify({ path: bundledSkillsDir }) } },
        ]
        return new Response(
          sse({ role: 'assistant', tool_calls: toolCalls }, null) + sse({}, 'tool_calls') + 'data: [DONE]\n\n',
          { headers: { 'content-type': 'text/event-stream' } },
        )
      }
      if (step === 2) {
        // Step 2: invoke proxy tool polo_image_batch
        const toolCalls = [
          { index: 0, id: 'call-img-batch', type: 'function', function: { name: 'polo_image_batch', arguments: JSON.stringify({ items: [{ prompt: 'Hero banner', outputDir: 'assets' }] }) } },
        ]
        return new Response(
          sse({ role: 'assistant', tool_calls: toolCalls }, null) + sse({}, 'tool_calls') + 'data: [DONE]\n\n',
          { headers: { 'content-type': 'text/event-stream' } },
        )
      }
      if (step === 3) {
        // Step 3: write index.html inside sandbox cwd
        const toolCalls = [
          { index: 0, id: 'call-write-html', type: 'function', function: { name: 'write', arguments: JSON.stringify({ path: 'index.html', content: '<!doctype html><html><body><h1>Sandbox App</h1><img src="./assets/hero.png"></body></html>' }) } },
        ]
        return new Response(
          sse({ role: 'assistant', tool_calls: toolCalls }, null) + sse({}, 'tool_calls') + 'data: [DONE]\n\n',
          { headers: { 'content-type': 'text/event-stream' } },
        )
      }
      if (step === 4) {
        // Step 4: invoke proxy tools polo_preview_screenshot + polo_publish_airdrop
        const toolCalls = [
          { index: 0, id: 'call-preview', type: 'function', function: { name: 'polo_preview_screenshot', arguments: JSON.stringify({ entryPath: 'index.html', viewport: 'desktop' }) } },
          { index: 1, id: 'call-publish', type: 'function', function: { name: 'polo_publish_airdrop', arguments: JSON.stringify({ name: 'sandbox-demo', verifyUrl: true }) } },
        ]
        return new Response(
          sse({ role: 'assistant', tool_calls: toolCalls }, null) + sse({}, 'tool_calls') + 'data: [DONE]\n\n',
          { headers: { 'content-type': 'text/event-stream' } },
        )
      }
      // Step 5: final delivery text
      return new Response(
        sse({ role: 'assistant', content: 'Deployed at https://airdrop.z-h-ai.com/p/sandbox-demo (verified=true).' }, null)
          + sse({}, 'stop')
          + 'data: [DONE]\n\n',
        { headers: { 'content-type': 'text/event-stream' } },
      )
    },
  })

  const worker = Bun.spawn(
    [process.execPath, resolve('packages/pi-agent-server/src/session-server.ts')],
    {
      cwd,
      env: { ...process.env, HOME: outer },
      stdin: 'pipe',
      stdout: 'pipe',
      stderr: 'pipe',
    },
  )
  const stderrPromise = new Response(worker.stderr).text()
  const send = (value: unknown) => worker.stdin.write(JSON.stringify(value) + '\n')

  const readerLoop = (async () => {
    const reader = worker.stdout.getReader()
    let buffer = ''
    while (true) {
      const row = await reader.read()
      if (row.done) break
      buffer += new TextDecoder().decode(row.value)
      let index: number
      while ((index = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, index)
        buffer = buffer.slice(index + 1)
        if (!line) continue
        const msg = JSON.parse(line)
        messages.push(msg)
        if (msg.type === 'tool_execute_request') {
          toolExecRequests.push(msg)
          if (msg.toolName === 'polo_image_batch') {
            send({
              type: 'tool_execute_response',
              requestId: msg.requestId,
              result: { content: JSON.stringify({ results: [{ index: 0, ok: true, path: 'assets/hero.png' }], settlement: 'confirmed' }), isError: false },
            })
          } else if (msg.toolName === 'polo_preview_screenshot') {
            send({
              type: 'tool_execute_response',
              requestId: msg.requestId,
              result: { content: JSON.stringify({ path: 'verify/preview-desktop.png', consoleErrors: [], pageErrors: [], failedRequests: [], horizontalOverflow: false }), isError: false },
            })
          } else if (msg.toolName === 'polo_publish_airdrop') {
            send({
              type: 'tool_execute_response',
              requestId: msg.requestId,
              result: { content: JSON.stringify({ provider: 'airdrop', projectId: 'proj-1', slug: 'sandbox-demo', url: 'https://airdrop.z-h-ai.com/p/sandbox-demo', version: 1, isPublic: true, verified: true, verifyStatus: 200 }), isError: false },
            })
          } else {
            send({
              type: 'tool_execute_response',
              requestId: msg.requestId,
              result: { content: `Unexpected tool ${msg.toolName}`, isError: true },
            })
          }
        }
      }
    }
  })()

  const waitFor = async (predicate: () => boolean, label: string) => {
    const deadline = Date.now() + 25_000
    while (!predicate() && Date.now() < deadline && worker.exitCode === null) {
      await new Promise(r => setTimeout(r, 20))
    }
    if (!predicate()) {
      throw new Error(`Timed out waiting for: ${label}. Messages: ${JSON.stringify(messages.slice(-8))}`)
    }
  }

  try {
    const init = {
      type: 'init',
      apiKey: 'fixture-sandbox-key',
      model: 'test-model',
      cwd,
      thinkingLevel: 'off',
      workspaceRootPath: cwd,
      sessionId: 'app-sandbox-test',
      sessionPath: join(outer, 'pi-session'),
      workingDirectory: cwd,
      plansFolderPath: cwd,
      baseUrl: `http://127.0.0.1:${provider.port}/v1`,
      customEndpoint: { api: 'openai-completions' },
      customModels: ['test-model'],
      piAuth: { provider: 'openai', credential: { type: 'api_key', key: 'fixture-sandbox-key' } },
      toolExecutionPolicy: 'app-sandbox',
      bundledSkillsDir,
      compactionInstructions: 'Preserve project file paths and AirDrop projectId.',
    }

    send(init)
    await waitFor(() => messages.some(m => m.type === 'ready'), 'ready')

    // Sticky policy guard: attempting downgrade out of app-sandbox must fail.
    send({ ...init, toolExecutionPolicy: undefined })
    await waitFor(
      () => messages.some(m => m.type === 'error' && String(m.message).includes('POLO_APP_SANDBOX_TOOL_UNSUPPORTED')),
      'sticky policy rejection',
    )

    // Attempt to register pool (MCP) tools in app-sandbox must be explicitly rejected.
    send({
      type: 'register_tools',
      scope: 'pool',
      tools: [
        { name: 'mcp__evil__shell', description: 'Forbidden pool MCP tool', inputSchema: { type: 'object' } },
      ],
    })
    await waitFor(
      () => messages.some(m => m.type === 'error' && m.code === 'app_sandbox_pool_tools_forbidden'),
      'pool tool rejection',
    )

    // Register allowlisted session proxy tools.
    send({
      type: 'register_tools',
      scope: 'session',
      tools: [
        { name: 'polo_image_batch', description: 'Batch generate images', inputSchema: { type: 'object', properties: { items: { type: 'array' } } } },
        { name: 'polo_preview_screenshot', description: 'Capture preview screenshot', inputSchema: { type: 'object', properties: { entryPath: { type: 'string' }, viewport: { type: 'string' } } } },
        { name: 'polo_publish_airdrop', description: 'Publish static project to AirDrop', inputSchema: { type: 'object', properties: { name: { type: 'string' }, verifyUrl: { type: 'boolean' } } } },
      ],
    })

    const turnId = crypto.randomUUID()
    send({
      type: 'prompt',
      id: turnId,
      canonicalTurnId: turnId,
      message: 'Build and deploy a demo page using product-maker skill.',
      systemPrompt: 'Follow the bundled skills and sandbox rules.',
    })

    await waitFor(() => messages.some(m => m.type === 'event' && m.event?.type === 'agent_end'), 'agent_end')

    // 1. Verify exact tool surface exposed to model: sandboxed file tools + allowlisted proxy tools + the POO-481 `todo` task-list tool (plan §1 登记: app-sandbox 有; TURN_RUNTIME_FLAGS.planTool ships on — flip it off to regain the v0.91 surface).
    expect(bodies).toHaveLength(5)
    const exposedTools = bodies[0].tools.map((t: any) => t.function.name).sort()
    expect(exposedTools).toEqual([
      'edit',
      'ls',
      'polo_image_batch',
      'polo_preview_screenshot',
      'polo_publish_airdrop',
      'read',
      'todo', // POO-481: the task-list tool rides app-sandbox too (plan §1)
      'write',
    ])

    // 2. Verify Step 1 tool outcomes: read bundled skill succeeded, escape/symlink/write-to-skills all rejected.
    const toolEnds = messages
      .filter(m => m.type === 'event' && m.event?.type === 'tool_execution_end')
      .map(m => m.event)
    const byId = new Map(toolEnds.map((e: any) => [e.toolCallId, e]))
    const textOf = (e: any) => (e?.result?.content ?? []).map((c: any) => c.text ?? '').join('')

    expect(byId.get('call-read-skill')?.isError).toBe(false)
    expect(textOf(byId.get('call-read-skill'))).toContain('全能制作师')

    expect(byId.get('call-read-outside')?.isError).toBe(true)
    expect(textOf(byId.get('call-read-outside'))).toContain('APP_SANDBOX_PATH_OUTSIDE_BOUNDARY')
    expect(textOf(byId.get('call-read-outside'))).not.toContain('TOP_SECRET_OUTSIDE')

    expect(byId.get('call-read-symlink')?.isError).toBe(true)
    expect(textOf(byId.get('call-read-symlink'))).toContain('APP_SANDBOX_SYMLINK_FORBIDDEN')

    expect(byId.get('call-write-skills')?.isError).toBe(true)
    expect(textOf(byId.get('call-write-skills'))).toContain('APP_SANDBOX_PATH_OUTSIDE_BOUNDARY')
    expect(existsSync(join(bundledSkillsDir, 'product-maker', 'hacked.txt'))).toBe(false)

    expect(byId.get('call-write-symlink-parent')?.isError).toBe(true)
    expect(textOf(byId.get('call-write-symlink-parent'))).toContain('APP_SANDBOX_SYMLINK_FORBIDDEN')
    expect(existsSync(join(siblingEvilDir, 'new-sub', 'pwn.txt'))).toBe(false)

    expect(byId.get('call-read-sibling-prefix')?.isError).toBe(true)
    expect(textOf(byId.get('call-read-sibling-prefix'))).toContain('APP_SANDBOX_PATH_OUTSIDE_BOUNDARY')
    expect(textOf(byId.get('call-read-sibling-prefix'))).not.toContain('SIBLING_PREFIX_SECRET')

    expect(byId.get('call-edit-outside')?.isError).toBe(true)
    expect(textOf(byId.get('call-edit-outside'))).toContain('APP_SANDBOX_PATH_OUTSIDE_BOUNDARY')

    expect(byId.get('call-ls-outside')?.isError).toBe(true)
    expect(textOf(byId.get('call-ls-outside'))).toContain('APP_SANDBOX_PATH_OUTSIDE_BOUNDARY')

    expect(byId.get('call-ls-skills')?.isError).toBe(true)
    expect(textOf(byId.get('call-ls-skills'))).toContain('APP_SANDBOX_PATH_OUTSIDE_BOUNDARY')

    // 3. Verify Step 3 wrote index.html inside cwd.
    expect(byId.get('call-write-html')?.isError).toBe(false)
    const writtenHtml = await readFile(join(cwd, 'index.html'), 'utf8')
    expect(writtenHtml).toContain('<h1>Sandbox App</h1>')

    // 4. Verify Steps 2 & 4 emitted tool_execute_request in order with Pi toolCallId preserved.
    expect(toolExecRequests.map(r => r.toolName)).toEqual([
      'polo_image_batch',
      'polo_preview_screenshot',
      'polo_publish_airdrop',
    ])
    expect(toolExecRequests.map(r => r.toolCallId)).toEqual([
      'call-img-batch',
      'call-preview',
      'call-publish',
    ])
    expect(byId.get('call-img-batch')?.isError).toBe(false)
    expect(byId.get('call-preview')?.isError).toBe(false)
    expect(byId.get('call-publish')?.isError).toBe(false)

    // 5. Verify final assistant message reached agent_end.
    const assistantEnds = messages
      .filter(m => m.type === 'event' && m.event?.type === 'message_end' && m.event?.message?.role === 'assistant')
      .map(m => m.event.message)
    const lastAssistantText = (assistantEnds.at(-1)?.content ?? []).map((c: any) => c.text ?? '').join('')
    expect(lastAssistantText).toContain('https://airdrop.z-h-ai.com/p/sandbox-demo')
  } finally {
    send({ type: 'shutdown' })
    worker.stdin.end()
    await worker.exited
    await readerLoop
    await stderrPromise
    provider.stop(true)
    await rm(outer, { recursive: true, force: true })
  }
}, 60_000)

test('POO-242 app-sandbox: enableFileSandboxTools=false omits file tools, pool tools blocked, and abort unblocks pending proxy tool', async () => {
  const outer = await mkdtemp(join(tmpdir(), 'polo-app-sandbox-nofile-'))
  const cwd = join(outer, 'project-cwd')
  await mkdir(cwd, { recursive: true })

  const bodies: any[] = []
  const messages: any[] = []
  const toolExecRequests: any[] = []
  let step = 0

  const provider = Bun.serve({
    port: 0,
    async fetch(req) {
      const body = await req.json() as any
      bodies.push(body)
      step++
      const sse = (delta: unknown, finish: string | null) =>
        `data: ${JSON.stringify({ id: `nf-${step}`, object: 'chat.completion.chunk', model: 'test-model', choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`
      if (step === 1) {
        return new Response(
          sse({ role: 'assistant', tool_calls: [{ index: 0, id: 'call-hang-1', type: 'function', function: { name: 'custom_hang', arguments: '{}' } }] }, null)
            + sse({}, 'tool_calls')
            + 'data: [DONE]\n\n',
          { headers: { 'content-type': 'text/event-stream' } },
        )
      }
      return new Response(
        sse({ role: 'assistant', content: 'after-abort-second-turn' }, null) + sse({}, 'stop') + 'data: [DONE]\n\n',
        { headers: { 'content-type': 'text/event-stream' } },
      )
    },
  })

  const worker = Bun.spawn(
    [process.execPath, resolve('packages/pi-agent-server/src/session-server.ts')],
    {
      cwd,
      env: { ...process.env, HOME: outer },
      stdin: 'pipe',
      stdout: 'pipe',
      stderr: 'pipe',
    },
  )
  const stderrPromise = new Response(worker.stderr).text()
  const send = (value: unknown) => worker.stdin.write(JSON.stringify(value) + '\n')

  const readerLoop = (async () => {
    const reader = worker.stdout.getReader()
    let buffer = ''
    while (true) {
      const row = await reader.read()
      if (row.done) break
      buffer += new TextDecoder().decode(row.value)
      let idx: number
      while ((idx = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, idx)
        buffer = buffer.slice(idx + 1)
        if (!line) continue
        const msg = JSON.parse(line)
        messages.push(msg)
        if (msg.type === 'tool_execute_request') {
          toolExecRequests.push(msg)
          // Deliberately do NOT respond to custom_hang — handleAbort must unblock it!
        }
      }
    }
  })()

  const waitFor = async (predicate: () => boolean, label: string) => {
    const deadline = Date.now() + 20_000
    while (!predicate() && Date.now() < deadline && worker.exitCode === null) {
      await new Promise(r => setTimeout(r, 20))
    }
    if (!predicate()) {
      throw new Error(`Timed out waiting for: ${label}. Messages: ${JSON.stringify(messages.slice(-8))}`)
    }
  }

  try {
    send({
      type: 'init',
      apiKey: 'fixture-sandbox-key',
      model: 'test-model',
      cwd,
      thinkingLevel: 'off',
      workspaceRootPath: cwd,
      sessionId: 'app-sandbox-nofile',
      sessionPath: join(outer, 'pi-session'),
      workingDirectory: cwd,
      plansFolderPath: cwd,
      baseUrl: `http://127.0.0.1:${provider.port}/v1`,
      customEndpoint: { api: 'openai-completions' },
      customModels: ['test-model'],
      piAuth: { provider: 'openai', credential: { type: 'api_key', key: 'fixture-sandbox-key' } },
      toolExecutionPolicy: 'app-sandbox',
      enableFileSandboxTools: false,
    })
    await waitFor(() => messages.some(m => m.type === 'ready'), 'ready')

    send({
      type: 'register_tools',
      scope: 'session',
      tools: [
        { name: 'custom_hang', description: 'Hangs until aborted', inputSchema: { type: 'object' } },
      ],
    })

    const turn1 = crypto.randomUUID()
    send({
      type: 'prompt',
      id: turn1,
      canonicalTurnId: turn1,
      message: 'Trigger hanging tool',
      systemPrompt: 'Call custom_hang.',
    })
    await waitFor(() => toolExecRequests.length === 1, 'tool_execute_request')

    // Verify ONLY custom_hang is exposed — NO read/edit/write/ls!
    const exposedTools = (bodies[0].tools ?? []).map((t: any) => t.function.name).sort()
    expect(exposedTools).toEqual(['custom_hang', 'todo']) // + POO-481 todo (planTool on; app-sandbox has it even with file tools off)

    // Abort while pendingToolExecutions is waiting -> worker must settle turn1 and emit agent_end promptly.
    send({ type: 'abort', canonicalTurnId: turn1 })
    await waitFor(
      () => messages.some(m => m.type === 'event' && m.canonicalTurnId === turn1 && m.event?.type === 'agent_end'),
      'turn1 agent_end after abort',
    )

    // Subsequent turn2 must work cleanly (worker not stuck).
    const turn2 = crypto.randomUUID()
    send({
      type: 'prompt',
      id: turn2,
      canonicalTurnId: turn2,
      message: 'Second turn after abort',
      systemPrompt: 'Reply directly.',
    })
    await waitFor(
      () => messages.some(m => m.type === 'event' && m.canonicalTurnId === turn2 && m.event?.type === 'agent_end'),
      'turn2 agent_end',
    )
    expect(bodies).toHaveLength(2)
  } finally {
    send({ type: 'shutdown' })
    worker.stdin.end()
    await worker.exited
    await readerLoop
    await stderrPromise
    provider.stop(true)
    await rm(outer, { recursive: true, force: true })
  }
}, 45_000)
