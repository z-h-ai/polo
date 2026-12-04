// Presses the real ⌘W through System Events whenever shortcut-os.cjs raises os-ready.flag.
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const dir = path.dirname(fileURLToPath(import.meta.url))
const READY = path.join(dir, 'os-ready.flag')
const SENT = path.join(dir, 'os-sent.flag')
const DONE = path.join(dir, 'os-done.flag')
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

while (!fs.existsSync(DONE)) {
  if (fs.existsSync(READY)) {
    fs.unlinkSync(READY)
    let result
    try {
      // safety: only press when the probe's own Electron process is frontmost, so ⌘W never lands in the user's apps
      const front = execFileSync('osascript', ['-e', 'tell application "System Events" to get name of first application process whose frontmost is true'], { stdio: 'pipe', timeout: 8000 }).toString().trim()
      if (!/^Electron$/i.test(front)) {
        result = { ok: false, err: 'frontmost is ' + front + ' (not pressed)' }
      } else {
        execFileSync('osascript', ['-e', 'tell application "System Events" to keystroke "w" using command down'], { stdio: 'pipe', timeout: 8000 })
        result = { ok: true }
      }
    } catch (e) {
      result = { ok: false, err: String(e.message || e).slice(0, 200) }
    }
    fs.writeFileSync(SENT, JSON.stringify(result))
    console.log('pressed', JSON.stringify(result))
  }
  await sleep(20)
}
