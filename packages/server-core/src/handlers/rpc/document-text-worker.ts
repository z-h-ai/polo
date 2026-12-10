/**
 * POO-318 — worker_threads ENTRY for `file:extract-document-text`.
 *
 * This file is built as its OWN bundle (`apps/electron/dist/document-text-worker.cjs`,
 * see scripts/electron-build-main.ts) and spawned per conversion by the
 * handler in `./files.ts`. Inside the worker everything runs on the worker's
 * own event loop: markitdown-js' SYNCHRONOUS parse segments (the xlsx branch
 * calls the sync `XLSX.readFile` — a 27.84 MiB xlsx blocked the main-process
 * loop for ~3.45 s in the U4 review) can no longer stall ANY main-process
 * RPC, and a budget expiry ends in `worker.terminate()` — a synchronous hang
 * is now killable, not merely abandoned.
 *
 * Isolation contract (keep this file a LEAF module):
 * - the ONLY repo dependency is `markitdown-js` — importing anything else
 *   (transport, sessions, diagnostics) would drag the rest of server-core
 *   into the worker chunk and back toward the main bundle;
 * - the request carries NOTHING but the file path (the main process has
 *   already run `validateFilePath` + the 100 MB size gate).
 *
 * Protocol (messages over `parentPort`):
 * - in:  `{ path: string }`
 * - out: `{ ok: true, text: string }` — the converted body, possibly EMPTY
 *        (the main process maps empty onto `status: 'unsupported'`);
 *   `{ ok: false, message: string }` — the raw converter error text. The
 *        message NEVER crosses to the renderer; the main process logs it and
 *        answers the closed status set.
 */

import { parentPort } from 'node:worker_threads'
import { MarkItDown } from 'markitdown-js'

export interface DocumentTextWorkerRequest {
  path: string
}

export type DocumentTextWorkerReply =
  | { ok: true; text: string }
  | { ok: false; message: string }

const port = parentPort
if (!port) {
  // Not inside a worker_threads Worker (someone imported this entry into the
  // main bundle). Fail loudly instead of converting on the calling loop.
  throw new Error('document-text-worker must be spawned as a worker_threads Worker (parentPort missing)')
}

async function convert(path: string): Promise<DocumentTextWorkerReply> {
  try {
    const result = await new MarkItDown().convert(path)
    // markitdown-js 0.0.14 has NO converter for legacy binary extensions
    // (.doc/.ppt/unknown) and THROWS for them ("No suitable converter found")
    // — those leave through the catch below as `{ ok: false }` and map onto
    // 'failed' in the main process. The EMPTY answer arrives for a SUPPORTED
    // extension over an empty/blank file (null / '' textContent) — forwarded
    // as an empty ok so the closed-status mapping (empty → 'unsupported')
    // stays single-sited in the main process.
    return { ok: true, text: result?.textContent ?? '' }
  } catch (error) {
    // The raw error text rides the message only as far as the main process's
    // log — it is never placed on the RPC interface.
    return { ok: false, message: error instanceof Error ? error.message : String(error) }
  }
}

port.on('message', (request: DocumentTextWorkerRequest) => {
  void convert(request.path).then((reply) => {
    port.postMessage(reply)
  })
})
