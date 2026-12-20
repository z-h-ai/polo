import { expect, test } from 'bun:test'
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

test('controlled real CLI → desktop Broker/proxy → Admin/Provider: personal+enterprise tools, billing, owner isolation and revoke', async () => {
  const root = await mkdtemp(join(tmpdir(), 'polo-cli-managed-'))
  const desktop = Bun.spawn([process.execPath, resolve('apps/cli/src/__fixtures__/managed-desktop.ts'), root], { stdout: 'pipe', stderr: 'pipe' })
  const errors = new Response(desktop.stderr).text()
  const reader = desktop.stdout.getReader()
  let stdout = ''
  const ready = (async () => {
    while (true) {
      const { done, value } = await reader.read()
      if (done) throw new Error(`fixture desktop failed: ${await errors}`)
      stdout += new TextDecoder().decode(value)
      if (stdout.includes('\n')) return JSON.parse(stdout.split('\n')[0]!)
    }
  })()
  const startupDeadline = setTimeout(() => desktop.kill('SIGKILL'), 15000)
  let current: ReturnType<typeof Bun.spawn> | undefined
  try {
    const fixture = await ready
    clearTimeout(startupDeadline)
    const state = async () => await (await fetch(fixture.admin + '/fixture/state')).json() as any
    const control = async (value: unknown) => await (await fetch(fixture.admin + '/fixture/control', { method: 'POST', body: JSON.stringify(value) })).json() as any
    const spawn = (args: string[]) => {
      const child = Bun.spawn([process.execPath, resolve('apps/cli/src/index.ts'), ...args], { env: { ...process.env, HOME: root, POLO_AI_CONFIG_DIR: root, POLO_AI_RUNTIME_DISCOVERY_FILE: join(root, 'runtime/electron.json'), LLM_API_KEY: '', LLM_BASE_URL: '', POLO_AI_BUNDLED_ASSETS_ROOT: resolve('apps/electron') }, stdout: 'pipe', stderr: 'pipe' })
      current = child
      const timer = setTimeout(() => child.kill('SIGTERM'), 40000)
      return { child, result: Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]).finally(() => clearTimeout(timer)) }
    }
    const run = async (args: string[], success = true) => {
      const [code, out, err] = await spawn(args).result
      if (success && code !== 0) throw new Error(`CLI ${code}: ${err}\n${out}`)
      if (!success) expect(code).not.toBe(0)
      return { code, out, err }
    }
    // Invalid Admin transport/auth combinations must fail before any Provider call.
    for (const connectionOverrides of [
      { providerType: 'pi', piAuthProvider: 'openai', authType: 'api_key' },
      { authType: 'api_key' }, { authType: 'oauth' }, { authType: 'none' },
      { customEndpoint: { api: 'anthropic-messages' } },
      { customEndpoint: { api: 'openai-responses' } }, { customEndpoint: null },
      { baseUrl: 'ftp://127.0.0.1/v1' }, { baseUrl: 'https://user:pass@example.invalid/v1' },
    ]) {
      await control({ connectionOverrides })
      const rejected = await run(['exec', '--provider', 'polo', '--json', '-C', join(root, 'work'), 'Reject invalid transport.'], false)
      expect(rejected.out + rejected.err).toContain('POLO_MANAGED_PROTOCOL_UNSUPPORTED')
      expect((await state()).providerCalls).toBe(0)
      expect((await state()).billing).toEqual([])
    }
    await control({ connectionOverrides: {} })
    const probes = await control({ probes: true })
    expect(probes.rejected).toHaveLength(14)
    expect(probes.duplicateFinish).toBe(true)
    expect(probes.stopFailureRetained).toBe(true)
    expect(probes.providerCalls).toBe(0)
    const work = join(root, 'work'), nonce = crypto.randomUUID()
    await writeFile(join(work, 'input.txt'), nonce)
    const first = await run(['exec', '--provider', 'polo', '--json', '--yolo', '-C', work, 'FILE_LOOP Read input.txt and write output.txt.'])
    expect(await readFile(join(work, 'output.txt'), 'utf8')).toBe(nonce)
    const thread = first.out.split('\n').filter(Boolean).map(line => JSON.parse(line)).find(row => row.type === 'thread.started')?.thread_id
    expect(thread).toBeTruthy()
    let facts = await state()
    expect(facts.providerCalls).toBeGreaterThanOrEqual(3)
    expect(facts.bodies[1].messages.some((m: any) => m.role === 'tool' && JSON.stringify(m.content).includes(nonce))).toBe(true)
    for (const kind of ['start', 'admit', 'usage', 'finish']) expect(facts.billing.filter((b: any) => b.kind === kind).length).toBe(facts.providerCalls)
    expect(facts.billing.filter((b: any) => b.kind === 'start').every((b: any) => b.input.subjectKind === 'polo_assistant' && b.input.productSpaceId === fixture.personal)).toBe(true)
    expect(new Set(facts.billing.filter((b: any) => b.kind === 'admit').map((b: any) => b.input.requestId)).size).toBe(facts.providerCalls)
    expect(facts.secretsOnDisk).toEqual([])
    const crossProvider = await run(['exec', 'resume', thread, '--provider', 'anthropic', '--api-key', 'forbidden-owned-key', '--json', 'Never forward this history.'], false)
    expect(crossProvider.out + crossProvider.err).toContain('POLO_THREAD_COMPUTE_SOURCE_MISMATCH')
    expect((await state()).providerCalls).toBe(facts.providerCalls)
    await run(['exec', 'resume', thread, '--provider', 'polo', '--json', 'Resume and reply.'])
    await control({ switch: 'enterprise' })
    const before = (await state()).providerCalls
    const deniedResume = await run(['exec', 'resume', thread, '--provider', 'polo', '--json', 'Private history must not be sent.'], false)
    expect(deniedResume.out + deniedResume.err).toContain('POLO_THREAD_OWNER_MISMATCH')
    const listing = await run(['exec', 'sessions', '--json', '-C', work])
    expect(listing.out).not.toContain(thread)
    expect((await state()).providerCalls).toBe(before)
    await run(['exec', '--provider', 'polo', '--model', 'wrong-model', '-C', work, 'Reject wrong model.'], false)
    await run(['exec', '--provider', 'polo', '--api-key', 'not-allowed', '-C', work, 'Reject key.'], false)
    expect((await state()).providerCalls).toBe(before)
    await run(['exec', '--provider', 'polo', '-C', work, 'Enterprise minimal reply.'])
    facts = await state()
    expect(facts.billing.filter((b: any) => b.kind === 'start').at(-1).input.productSpaceId).toBe(fixture.enterprise)
    await control({ denied: true })
    const beforeDenied = facts.providerCalls
    await run(['exec', '--provider', 'polo', '-C', work, 'Reject insufficient credit.'], false)
    expect((await state()).providerCalls).toBe(beforeDenied)
    await control({ denied: false, receiptFailure: true })
    const receiptBefore = (await state()).providerCalls
    await run(['exec', '--provider', 'polo', '-C', work, 'Receipt outage minimal reply.'])
    const receiptState = await state()
    expect(receiptState.providerCalls).toBe(receiptBefore + 1)
    expect(receiptState.outbox.some((entry: any) => entry.phase === 'receipt' && entry.scope.productSpaceId === fixture.enterprise && entry.scope.accountId === receiptState.accountId)).toBe(true)
    await control({ receiptFailure: false, hold: true })
    const beforeActive = (await state()).providerCalls
    const active = spawn(['exec', '--provider', 'polo', '-C', work, 'Wait for revocation.'])
    for (let i = 0; i < 80 && (await state()).providerCalls === beforeActive; i++) await new Promise(r => setTimeout(r, 50))
    expect((await state()).providerCalls).toBe(beforeActive + 1)
    const switched = await control({ switch: 'personal' })
    expect(switched).toEqual({ ok: true })
    expect((await active.result)[0]).not.toBe(0)
    const stoppedCalls = (await state()).providerCalls
    await new Promise(r => setTimeout(r, 200))
    expect((await state()).providerCalls).toBe(stoppedCalls)
    expect((await state()).secretsOnDisk).toEqual([])
    expect(await control({ quit: true })).toEqual({ stopped: true })

    // ---- POO-409 review M2: the v2 protocol (combined prepare + single
    // settle) through the real CLI → Broker/proxy → AdminClient HTTP chain.
    // A dedicated fixture instance advertises preparation+settlement (never
    // recovery — the real Admin does not) from process start: the desktop's
    // capability cache is per process and must not ride the legacy answers the
    // journey above negotiated.
    const v2Root = await mkdtemp(join(tmpdir(), 'polo-cli-managed-v2-'))
    const desktopV2 = Bun.spawn([process.execPath, resolve('apps/cli/src/__fixtures__/managed-desktop.ts'), v2Root, 'v2'], { stdout: 'pipe', stderr: 'pipe' })
    const errorsV2 = new Response(desktopV2.stderr).text()
    const readerV2 = desktopV2.stdout.getReader()
    let stdoutV2 = ''
    const readyV2 = (async () => {
      while (true) {
        const { done, value } = await readerV2.read()
        if (done) throw new Error(`v2 fixture desktop failed: ${await errorsV2}`)
        stdoutV2 += new TextDecoder().decode(value)
        if (stdoutV2.includes('\n')) return JSON.parse(stdoutV2.split('\n')[0]!)
      }
    })()
    const startupV2Deadline = setTimeout(() => desktopV2.kill('SIGKILL'), 15000)
    let currentV2: ReturnType<typeof Bun.spawn> | undefined
    try {
      const fixtureV2 = await readyV2
      clearTimeout(startupV2Deadline)
      const stateV2 = async () => await (await fetch(fixtureV2.admin + '/fixture/state')).json() as any
      const runV2 = async (args: string[]) => {
        const child = Bun.spawn([process.execPath, resolve('apps/cli/src/index.ts'), ...args], { env: { ...process.env, HOME: v2Root, POLO_AI_CONFIG_DIR: v2Root, POLO_AI_RUNTIME_DISCOVERY_FILE: join(v2Root, 'runtime/electron.json'), LLM_API_KEY: '', LLM_BASE_URL: '', POLO_AI_BUNDLED_ASSETS_ROOT: resolve('apps/electron') }, stdout: 'pipe', stderr: 'pipe' })
        currentV2 = child
        const timer = setTimeout(() => child.kill('SIGTERM'), 40000)
        const [code, out, err] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]).finally(() => clearTimeout(timer))
        if (code !== 0) throw new Error(`CLI ${code}: ${err}\n${out}`)
        return { out, err }
      }
      await runV2(['exec', '--provider', 'polo', '--json', '-C', join(v2Root, 'work'), 'V2 first minimal reply.'])
      await runV2(['exec', '--provider', 'polo', '--json', '-C', join(v2Root, 'work'), 'V2 second minimal reply.'])
      let v2State = await stateV2()
      // The confirmed settle retires each receipt; give the post-end settle a
      // beat to drain before reading the final journal state.
      for (let i = 0; i < 60 && v2State.outbox.length > 0; i++) {
        await new Promise(r => setTimeout(r, 50))
        v2State = await stateV2()
      }
      expect(v2State.advertisedConfig).toEqual({ phoneAuthEnabled: true, browserLoginEnabled: false, assistantPreparationVersion: 1, assistantSettlementVersion: 1 })
      // Exactly one prepare and one settle per model request — and no separate
      // start/admit/usage/finish hop ever leaves the client.
      expect(v2State.providerCalls).toBe(2)
      expect(v2State.billing.map((hop: any) => hop.kind)).toEqual(['prepare', 'settle', 'prepare', 'settle'])
      // Settle happens after the provider response ended: each settle hop
      // carries the provider-end stamp of its own request. POO-409 re-review
      // N4: the provider-stream end is NECESSARILY earlier than the
      // child-facing response.end(), so the provider stamp alone cannot kill a
      // settle moved before response.end(). The proxy's admission record
      // stamps the child-facing end itself (`endedAt`, right after
      // response.end() and before the post-end settle) — the settle hop must
      // arrive at the admin after THAT moment of its own request.
      const settleHops = v2State.billing.filter((hop: any) => hop.kind === 'settle')
      const admissions = v2State.admissions.filter((row: any) => row.ok === true && typeof row.endedAt === 'number')
      expect(settleHops).toHaveLength(2)
      expect(admissions).toHaveLength(2)
      for (const [index, settleHop] of settleHops.entries()) {
        expect(settleHop.at).toBeGreaterThanOrEqual(settleHop.providerEndedAt)
        expect(settleHop.at - settleHop.providerEndedAt).toBeLessThan(10000)
        expect(settleHop.at).toBeGreaterThanOrEqual(admissions[index]!.endedAt)
        expect(admissions[index]!.settledAt).toBeGreaterThanOrEqual(admissions[index]!.endedAt)
        expect(admissions[index]!.endedAt).toBeGreaterThanOrEqual(admissions[index]!.stageAt)
      }
      // Legacy journal timing: the intent is already durably staged in the
      // ROOT journal when the prepare arrives, and the deferred `admitted/`
      // journal stays empty — recovery is not advertised, so W8 keeps dormant.
      for (const prepareHop of v2State.billing.filter((hop: any) => hop.kind === 'prepare')) {
        expect(prepareHop.journaledRunIds).toContain(prepareHop.input.runId)
      }
      expect(v2State.outbox).toEqual([])
      expect(v2State.secretsOnDisk).toEqual([])
      expect(await (await fetch(fixtureV2.admin + '/fixture/control', { method: 'POST', body: JSON.stringify({ quit: true }) })).json()).toEqual({ stopped: true })
    } finally {
      clearTimeout(startupV2Deadline)
      currentV2?.kill('SIGTERM')
      desktopV2.kill('SIGTERM')
      await desktopV2.exited
      const v2FixtureErrors = await errorsV2
      if (v2FixtureErrors.trim()) console.error(v2FixtureErrors)
      await rm(v2Root, { recursive: true, force: true })
    }
  } finally {
    clearTimeout(startupDeadline)
    current?.kill('SIGTERM')
    desktop.kill('SIGTERM')
    await desktop.exited
    const fixtureErrors = await errors
    if (fixtureErrors.trim()) console.error(fixtureErrors)
    await rm(root, { recursive: true, force: true })
  }
}, 240000)
