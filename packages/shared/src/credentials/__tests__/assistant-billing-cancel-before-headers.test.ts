import { expect, test } from 'bun:test'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'

// Electron runs this transport under Node. Bun's HTTP compatibility layer
// does not emit downstream-close before headers; exercise the actual runtime.
//
// POO-595 (2026-12-30): the bundling step runs in a `bun -e` SUBPROCESS, not
// in-process. Inside `bun test`, Bun.build's resolver intermittently fails on
// an existing relative import ("Could not resolve ../agent/thinking-levels.ts
// from admin/schemas.ts") — measured 40–90% failure rate standalone in
// several trees while `bun -e` running the same API call passed 10/10 (GT-RN-05
// gate-blocking flake). A fresh process has no bun-test module-graph state.
const BUILD_SNIPPET = `
const r = await Bun.build({
  entrypoints: [process.env.POPO_BUILD_ENTRY],
  target: 'node',
  format: 'cjs',
  outdir: process.env.POPO_BUILD_OUTDIR,
  naming: 'proxy.cjs',
})
if (!r.success) {
  console.error(r.logs.map(String).join('\\n'))
  process.exit(1)
}
`

test('stopping after upstream accepts POST but before first headers terminates the billing lease', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'polo-node-billing-cancel-'))
  try {
    const built = spawnSync('bun', ['-e', BUILD_SNIPPET], {
      cwd: import.meta.dir,
      encoding: 'utf8',
      timeout: 60_000,
      env: {
        ...process.env,
        POPO_BUILD_ENTRY: join(import.meta.dir, '../invocation-credential-proxy.ts'),
        POPO_BUILD_OUTDIR: directory,
      },
    })
    if (built.status !== 0) {
      console.error('[assistant-billing-cancel] subprocess build failed:', built.stderr)
    }
    expect(built.status).toBe(0)
    expect(existsSync(join(directory, 'proxy.cjs'))).toBe(true)
    const child = spawnSync('node', ['-e', NODE_FIXTURE], { cwd: directory, encoding: 'utf8', timeout: 8000 })
    expect(child.status).toBe(0)
    const result = JSON.parse(child.stdout.trim())
    expect(result).not.toBeNull()
    expect(result).toMatchObject({ outputDisposition: 'unknown', providerObservation: { state: 'missing' } })
  } finally { rmSync(directory, { recursive: true, force: true }) }
}, 30_000)

const NODE_FIXTURE = "const {createServer}=require('node:http');const {startInvocationCredentialProxy}=require('./proxy.cjs');\n(async()=>{let accepted,completed;const received=new Promise(r=>accepted=r), receipt=new Promise(r=>completed=r);const s=createServer(async(req,res)=>{for await(const _ of req){} accepted()});await new Promise(r=>s.listen(0,'127.0.0.1',r));const p=await startInvocationCredentialProxy({upstreamBaseUrl:`http://127.0.0.1:${s.address().port}/v1`,credential:'test-key',credentialHeaders:[{name:'authorization',format:'bearer'}]},{billing:{beforeSend:async()=>({providerCorrelation:{header:'X-Polo-Request-Id',nonce:'a'.repeat(32)},assertCurrent(){},stage:async r=>completed(r),settle:async()=>{}})}});const c=new AbortController();const f=fetch(p.url+'/chat/completions',{method:'POST',signal:c.signal,headers:{authorization:`Bearer ${p.capability}`},body:JSON.stringify({model:'deepseek-chat',messages:[]})}).catch(()=>null);await received;c.abort();await f;const result=await Promise.race([receipt,new Promise(r=>setTimeout(()=>r(null),500))]);console.log(JSON.stringify(result));await p.close();await new Promise(r=>{s.close(r);s.closeAllConnections()})})().catch(e=>{console.error(e.message);process.exit(1)})\n"
