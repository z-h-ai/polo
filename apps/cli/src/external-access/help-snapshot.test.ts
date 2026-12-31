/**
 * POO-669 C2 — 既有 11 条命令 help 与行为快照不变（AC-C2-8）。
 *
 * help 的新增只允许追加「External access」段；既有段的每一行原样钉住。
 * 行为面（run/exec 路由、exec 选项拒绝）由 index.test.ts 既有用例守卫，
 * 这里只补 help 快照与既有命令路由的粗粒度回归钉。
 */

import { describe, expect, it } from 'bun:test'
import { printHelp, parseArgs } from '../index.ts'

function capturedHelp(): string {
  let output = ''
  const originalWrite = process.stdout.write
  process.stdout.write = ((chunk: string | Uint8Array) => {
    output += String(chunk)
    return true
  }) as typeof process.stdout.write
  try {
    printHelp()
  } finally {
    process.stdout.write = originalWrite
  }
  return output
}

/** 既有 Remote RPC commands 段（AC-C2-8 快照：逐行不变）。 */
const EXISTING_REMOTE_RPC_SECTION = `Remote RPC commands:
  ping                   Verify connectivity (clientId + latency)
  health                 Check credential store health
  versions               Show server runtime versions
  workspaces             List workspaces
  sessions               List sessions in workspace
  connections            List LLM connections
  sources                List configured sources
  session create         Create a session (--name, --mode)
  session messages <id>  Print session message history
  session delete <id>    Delete a session
  send <id> <message>    Send message and stream AI response
  cancel <id>            Cancel in-progress processing
  invoke <channel> [...] Raw RPC call with JSON args
  listen <channel>       Subscribe to push events (Ctrl+C to stop)
  --validate-server      Multi-step test of the App or an explicit --url server
                         --verbose, -v       Show server stderr output`

/** 既有 one-shot / 连接段锚点（追加段不得改动它们）。 */
const EXISTING_ANCHORS = [
  'polo — Terminal client for Polo AI',
  'Usage: polo [options] <command> [args...]',
  'Compatibility: polo-ai is retained as an alias for polo.',
  'One-shot execution:',
  'run <message...>       Run with streaming Polo text or stream-json output',
  'exec [PROMPT]          Run non-interactively (safe permissions by default)',
  '  polo ping',
  '  polo send abc-123 "What files are in the current directory?"',
  '  polo --validate-server',
  '  polo invoke system:homeDir',
]

describe('help snapshot (AC-C2-8)', () => {
  it('keeps the existing Remote RPC commands section byte-identical', () => {
    const help = capturedHelp()
    expect(help).toContain(EXISTING_REMOTE_RPC_SECTION)
  })

  it('keeps the existing one-shot and example anchors unchanged', () => {
    const help = capturedHelp()
    for (const anchor of EXISTING_ANCHORS) {
      expect(help).toContain(anchor)
    }
    expect(help.match(/polo-ai/g)).toHaveLength(1)
  })

  it('appends exactly one External access section with pair/unpair/cap', () => {
    const help = capturedHelp()
    expect(help.match(/External access \(Polo capabilities/g)).toHaveLength(1)
    expect(help).toContain('  pair                   Pair this terminal with the running Polo App')
    expect(help).toContain('  unpair                 Revoke the pairing server-side and remove local credentials')
    expect(help).toContain('  cap list               List capabilities')
    expect(help).toContain('  cap <id>               Invoke a capability')
    expect(help).toContain('--confirm-timeout <s> High-risk approval window 1..600 (default 150)')
    expect(help).toContain('--wait')
    expect(help).toContain('Exit codes: 0 ok / 2 usage / 3 pair / 4 Polo unavailable')
  })

  it('parses the new flags without disturbing existing ones', () => {
    const cap = parseArgs(['bun', 'polo', 'cap', 'project.create', '--args', '{"a":1}', '-a', 'b=2', '--confirm-timeout', '30', '--wait', '--wait-timeout', '5', '--json'])
    expect(cap.command).toBe('cap')
    expect(cap.rest).toEqual(['project.create'])
    expect(cap.capArgsJson).toBe('{"a":1}')
    expect(cap.capArgPairs).toEqual(['b=2'])
    expect(cap.confirmTimeout).toBe(30)
    expect(cap.wait).toBe(true)
    expect(cap.waitTimeout).toBe(5)
    expect(cap.json).toBe(true)

    const pair = parseArgs(['bun', 'polo', 'pair', '--name', 'cli-x', '--no-launch', '--approve-timeout', '10', '--quiet'])
    expect(pair.command).toBe('pair')
    expect(pair.rest).toEqual(['--name', 'cli-x'])
    expect(pair.noLaunch).toBe(true)
    expect(pair.approveTimeout).toBe(10)
    expect(pair.quiet).toBe(true)

    const existing = parseArgs(['bun', 'polo', '--url', 'ws://x', 'sessions', '--workspace', 'w1'])
    expect(existing.command).toBe('sessions')
    expect(existing.workspace).toBe('w1')
    expect(existing.noLaunch).toBe(false)
    expect(existing.wait).toBe(false)
  })
})
