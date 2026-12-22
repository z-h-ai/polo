/**
 * POO-478 只读「读取页面内容」动作 —— 全链接线断言。
 *
 * `read` 与 snapshot/find 同级：不进 effects 集（永不走授权层），各层的
 * 只读通道按既有样板接线。接线文件横跨四包，端到端行为另有夹具轨迹覆盖；
 * 这里按仓库既有先例（assistant-scope-persistence 的 source scan）对每层
 * 接线逐条断言，防止某层漏接导致命令在真实会话里落到「Unknown command」。
 */
import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const repoRoot = join(import.meta.dir, '../../../..')

function readSource(relativePath: string): string {
  return readFileSync(join(repoRoot, relativePath), 'utf-8')
}

describe('POO-478: read command wiring across the four packages', () => {
  test('SessionManager wires readText into browserPaneFns like snapshot/evaluate', () => {
    const source = readSource('packages/server-core/src/sessions/SessionManager.ts')
    expect(source).toContain('readText: async (ref) => {')
    expect(source).toContain("resolveSessionBrowserInstance('browser_read')")
    expect(source).toContain('bpm.readText(instanceId, ref)')
  })

  test('the shared BrowserPaneFns interface carries the typed readText channel', () => {
    const source = readSource('packages/shared/src/agent/browser-tools.ts')
    expect(source).toContain('BrowserReadTextResult')
    expect(source).toContain('readText: (ref?: string) => Promise<BrowserReadTextResult>')
  })

  test('the shared runtime keeps read OUT of the effects set (never reaches authorization)', () => {
    const source = readSource('packages/shared/src/agent/browser-tool-runtime.ts')
    const effectsLine = source.split('\n').find(line => line.includes("const effects = new Set(["))
    expect(effectsLine, 'the effects set line must exist').toBeTruthy()
    // The verb must not appear among the authorized (side-effect) commands…
    expect(effectsLine!.toLowerCase()).not.toContain("'read'")
    // …while the read-only dispatch branch exists beside find/snapshot.
    expect(source).toContain("if (cmd === 'read') {")
  })

  test('the remote capability ships readText end to end', () => {
    const union = readSource('packages/server-core/src/transport/browser-capability.ts')
    expect(union).toContain("| 'readText'")
    const remote = readSource('packages/server-core/src/sessions/RemoteBrowserPaneManager.ts')
    expect(remote).toContain("await this.invoke('readText', [id, ref])")
    const dispatcher = readSource('apps/electron/src/main/browser-pane-manager.ts')
    expect(dispatcher).toContain("case 'readText': {")
    expect(dispatcher).toContain('async readText(id: string, ref?: string)')
    const cdp = readSource('apps/electron/src/main/browser-cdp.ts')
    expect(cdp).toContain('async readText(ref?: string)')
  })
})
