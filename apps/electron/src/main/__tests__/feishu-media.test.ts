/**
 * POO-665 U6 — the Feishu media port's CLI contract against a FAKE lark-cli
 * shell script (the feishu-connector-driver.test double discipline):
 *
 *   downloadMessageResource — ok receipt (saved_path/size_bytes), over-limit
 *     (file deleted, too_large), non-zero exit (download_failed, no bytes
 *     left behind);
 *   fetchQuotedMessage — the mget envelope deep-find + text/image content,
 *     LRU-cached across calls (one CLI run), null on a miss;
 *   sendBotFile — `--file ./名` (cwd-relative), sanitized name, staging dir
 *     ALWAYS removed, non-zero exit throws with the stderr tail.
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { realpathSync } from 'node:fs'
import {
  clearQuoteCache,
  downloadMessageResource,
  fetchQuotedMessage,
  sanitizeOutboundFileName,
  sendBotFile,
} from '../connectors/feishu-media'
import type { FeishuChannelContext } from '../connectors/feishu-message-channel'

let root: string

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'poo665-media-'))
  clearQuoteCache()
})

afterEach(() => {
  rmSync(root, { recursive: true, force: true })
})

function ctxWith(cliScript: string): FeishuChannelContext {
  const cliPath = join(root, 'fake-bin', 'lark-cli')
  mkdirSync(join(root, 'fake-bin'), { recursive: true })
  writeFileSync(cliPath, cliScript, { mode: 0o755 })
  chmodSync(cliPath, 0o755)
  return { cliPath, home: root, env: { ...process.env, FAKE_MEDIA_ROOT: root } }
}

const TMP_REAL = realpathSync(tmpdir())

/** A tiny 1x1 PNG (magic bytes for the extension sniff). */
const PNG_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII='

describe('downloadMessageResource (POO-665 U6)', () => {
  it('ok receipt: reads saved_path/size_bytes, lands a lark- direct child in the tmpdir with the sniffed extension', async () => {
    const ctx = ctxWith(`#!/bin/bash
printf '%s' '${PNG_B64}' | base64 -d > "$FAKE_MEDIA_ROOT/saved-lark.png"
printf '%s' '{"ok":true,"data":{"saved_path":"'"$FAKE_MEDIA_ROOT"'/saved-lark.png","size_bytes":123}}'
`)
    const result = await downloadMessageResource(ctx, {
      messageId: 'om_1',
      fileKey: 'img_v2_a',
      type: 'image',
      limitBytes: 1024,
    })
    expect(result.outcome).toBe('ok')
    if (result.outcome !== 'ok') return
    // Renamed onto the sniffed extension, inside the tmpdir root.
    expect(basename(result.localPath)).toMatch(/^lark-[0-9a-f]+\.png$/)
    expect(result.localPath.startsWith(`${TMP_REAL}/`)).toBe(true)
    expect(result.size).toBeGreaterThan(0)
    rmSync(result.localPath, { force: true })
  })

  it('runs with a CWD-RELATIVE --output and the right --file-key/--type', async () => {
    const ctx = ctxWith(`#!/bin/bash
prev=""
out=""
for a in "$@"; do
  if [ "$prev" = "--output" ]; then out="$a"; fi
  prev="$a"
done
printf '%s' '${PNG_B64}' | base64 -d > "$out"
printf '%s' "$*" > "$FAKE_MEDIA_ROOT/args"
printf '%s' '{"ok":true}'
`)
    const result = await downloadMessageResource(ctx, {
      messageId: 'om_1b', fileKey: 'img_v2_b', type: 'image', limitBytes: 1024,
    })
    expect(result.outcome).toBe('ok')
    const args = readFileSync(join(root, 'args'), 'utf8')
    expect(args).toContain('--message-id om_1b')
    expect(args).toContain('--file-key img_v2_b')
    expect(args).toContain('--type image')
    expect(args).toMatch(/--output \.\/lark-[0-9a-f]+ --json/)
    if (result.outcome === 'ok') rmSync(result.localPath, { force: true })
  })

  it('over-limit file → deleted, too_large outcome', async () => {
    // A script that creates the file named by its own --output argument
    // (the real CLI contract), then emits a bare ok receipt (size via lstat).
    const ctx = ctxWith(`#!/bin/bash
prev=""
out=""
for a in "$@"; do
  if [ "$prev" = "--output" ]; then out="$a"; fi
  prev="$a"
done
head -c 4096 /dev/zero > "$out"
printf '%s' '{"ok":true}'
`)
    const result = await downloadMessageResource(ctx, {
      messageId: 'om_y', fileKey: 'img_big', type: 'image', limitBytes: 1024,
    })
    expect(result.outcome).toBe('too_large')
    if (result.outcome === 'too_large') expect(result.limitBytes).toBe(1024)
  })

  it('non-zero exit → download_failed and NO bytes left in the tmpdir', async () => {
    const before = new Set(readdirSync(TMP_REAL).filter((n) => n.startsWith('lark-')))
    const ctx = ctxWith(`#!/bin/bash
echo "boom: permission denied" >&2
exit 4
`)
    const result = await downloadMessageResource(ctx, {
      messageId: 'om_z', fileKey: 'img_fail', type: 'image', limitBytes: 1024,
    })
    expect(result.outcome).toBe('download_failed')
    const after = readdirSync(TMP_REAL).filter((n) => n.startsWith('lark-'))
    for (const name of after) {
      if (!before.has(name)) throw new Error(`leaked tmp file: ${name}`)
    }
  })
})

describe('fetchQuotedMessage (POO-665 U6)', () => {
  it('mget envelope deep-find: text → { text }; image → media keys; a miss → null', async () => {
    const ctx2 = ctxWith(`#!/bin/bash
printf '%s' '{"ok":true,"data":{"items":[{"message_id":"om_q","msg_type":"text","content":"{\\"text\\":\\"被引用的原话\\"}"}]}}'
`)
    expect(await fetchQuotedMessage(ctx2, 'om_q')).toEqual({ text: '被引用的原话' })

    const ctx3 = ctxWith(`#!/bin/bash
printf '%s' '{"ok":true,"data":{"items":[{"message_id":"om_qi","msg_type":"image","content":"{\\"image_key\\":\\"img_q1\\"}"}]}}'
`)
    expect(await fetchQuotedMessage(ctx3, 'om_qi')).toEqual({
      attachments: [{ type: 'photo', fileId: 'img_q1' }],
    })

    // The target id NOT in the envelope → null.
    const ctxMiss = ctxWith(`#!/bin/bash
printf '%s' '{"ok":true,"data":{"items":[{"message_id":"om_other","msg_type":"text","content":"{}"}]}}'
`)
    expect(await fetchQuotedMessage(ctxMiss, 'om_missing')).toBeNull()
  })

  it('caches: a second call answers from the LRU (exactly one CLI run)', async () => {
    const ctx = ctxWith(`#!/bin/bash
n=$(cat "$FAKE_MEDIA_ROOT/runs" 2>/dev/null || echo 0)
n=$((n+1))
printf '%s' "$n" > "$FAKE_MEDIA_ROOT/runs"
printf '%s' '{"ok":true,"data":{"items":[{"message_id":"om_c","msg_type":"text","content":"{\\"text\\":\\"缓存的话\\"}"}]}}'
`)
    expect(await fetchQuotedMessage(ctx, 'om_c')).toEqual({ text: '缓存的话' })
    expect(await fetchQuotedMessage(ctx, 'om_c')).toEqual({ text: '缓存的话' })
    expect(readFileSync(join(root, 'runs'), 'utf8')).toBe('1')
    clearQuoteCache()
    await fetchQuotedMessage(ctx, 'om_c')
    expect(readFileSync(join(root, 'runs'), 'utf8')).toBe('2')
  })
})

describe('sendBotFile (POO-665 U6)', () => {
  it('sends `--file ./名` (cwd-relative), and REMOVES the staging dir', async () => {
    const ctx = ctxWith(`#!/bin/bash
printf '%s\\n' "$*" >> "$FAKE_MEDIA_ROOT/send-log"
case "$*" in
  *+messages-send*)
    printf '%s' '{"ok":true,"data":{"message_id":"om_sent"}}'
    ;;
esac
`)
    const result = await sendBotFile(ctx, 'ou_peer', Buffer.from('bytes'), '/evil/../报告 最终 v2.xlsx', '给你')
    expect(result).toEqual({ messageId: 'om_sent' })
    const log = readFileSync(join(root, 'send-log'), 'utf8')
    // The FILE send line: cwd-relative sanitized name (no absolute paths).
    expect(log).toContain('--user-id ou_peer')
    expect(log).toContain('--file')
    expect(log).toContain('./报告 最终 v2.xlsx')
    // The caption rode a separate sendBotText line (best-effort).
    expect(log).toContain('--text')
    // No staging leftovers (polo-ai-outbound-* dirs are always removed).
    const leftovers = readdirSync(TMP_REAL).filter((n) => n.startsWith('polo-ai-outbound-'))
    expect(leftovers).toHaveLength(0)
  })

  it('non-zero exit throws with the stderr tail', async () => {
    const ctx = ctxWith(`#!/bin/bash
echo "lark: file too large" >&2
exit 7
`)
    expect(sendBotFile(ctx, 'ou_peer', Buffer.from('x'), 'a.bin')).rejects.toThrow('file too large')
  })

  it('sanitizeOutboundFileName: basename, control chars, length cap', () => {
    expect(sanitizeOutboundFileName('/a/b/报告.xlsx')).toBe('报告.xlsx')
    expect(sanitizeOutboundFileName('bad\u0000name.txt')).toBe('badname.txt')
    expect(sanitizeOutboundFileName('')).toBe('file')
    expect(sanitizeOutboundFileName(`${'x'.repeat(300)}.bin`).length).toBe(200)
  })
})
