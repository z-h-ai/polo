# Browser Tools

Use `browser_tool` to control built-in browser windows (Chromium) inside Polo AI.

> **Quick start:** Run `browser_tool --help` to see all available commands and usage examples.

## Browser usage paths

1. **Primary and only in-session tool surface:** `browser_tool`
2. **Secondary helper CLI:** `bun run browser-tool --help` for command discovery/templates, and `bun run browser-tool parse-url <url>` for safe URL diagnostics outside agent turns

---

## Browser as an Alternative to Source Setup

Use browser workflows when creating a source would add unnecessary overhead for the current task.

**Good fit for browser-first:**
- One-off tasks that don’t need reusable integration
- UI-only workflows where API/MCP coverage is poor
- Fragile source setup/auth cases where user needs results now

**Still prefer sources when:**
- Work is repeatable and automation/reporting is needed
- Team-wide reuse and stable tooling matter

---

## Core workflow

If you're unsure which window to use, run:

```text
browser_tool({ command: "windows" })
```

Recommended flow:
1. `open` — ensure the session browser exists; a fresh active chat uses the sidebar, preserving existing hidden/popup choices
2. `navigate <url>` — load a URL
3. `snapshot` — inspect accessible elements and get refs (`@e1`, `@e2`, ...)
4. `find <query>` — quickly narrow to matching refs by keyword
5. `click` / `fill` / `select` — interact using refs

Only when your current model can view images: `screenshot --annotated` (or `screenshot-region`) for visual verification; otherwise rely on `snapshot` and `find`.

---

## `browser_tool` command examples

```text
browser_tool({ command: "--help" })
browser_tool({ command: "open" })
browser_tool({ command: "open --foreground" })
browser_tool({ command: "navigate https://example.com" })
browser_tool({ command: "snapshot" })
browser_tool({ command: "find login button" })
browser_tool({ command: "read" })
browser_tool({ command: "read @e12" })
browser_tool({ command: "suggest 点击「登录」" })
browser_tool({ command: "act 收起产品面板" })
browser_tool({ command: "click @e12" })
browser_tool({ command: "click-at 350 200" })
browser_tool({ command: "drag 100 200 300 400" })
browser_tool({ command: "fill @e5 user@example.com" })
browser_tool({ command: "type Hello World" })
browser_tool({ command: "select @e3 optionValue" })
browser_tool({ command: "select @e75 CNAME --assert-text Target --timeout 3000" })
browser_tool({ command: "upload @e3 /absolute/path/to/file.pdf" })
browser_tool({ command: "set-clipboard Name\tAge\nAlice\t30" })
browser_tool({ command: "get-clipboard" })
browser_tool({ command: "paste Name\tAge\nAlice\t30" })
browser_tool({ command: "scroll down 800" })
browser_tool({ command: "back" })
browser_tool({ command: "forward" })
browser_tool({ command: "evaluate location.href" })
browser_tool({ command: "console 50 warn" })
browser_tool({ command: "screenshot" })
browser_tool({ command: "screenshot --annotated" })
browser_tool({ command: "screenshot --png" })
browser_tool({ command: "screenshot-region --ref @e12 --padding 8" })
browser_tool({ command: "window-resize 1280 720" })
browser_tool({ command: "network 50 failed" })
browser_tool({ command: "wait network-idle 8000" })
browser_tool({ command: "key Enter" })
browser_tool({ command: "downloads wait 15000" })
browser_tool({ command: "focus" })
browser_tool({ command: "windows" })
browser_tool({ command: "release" })
browser_tool({ command: "hide" })
browser_tool({ command: "close" })
```

The wrapper validates commands and returns actionable errors when arguments are missing or invalid.

It also returns rich execution feedback for most commands, including before/after state where available (scroll positions, active element, URL/title transitions, resize clamping, request/error summaries, and window ownership/visibility details).

You can batch commands with semicolons, for example:
`fill @e1 user@example.com; fill @e2 password123; click @e3`

Batches run left-to-right and stop automatically after navigation commands (`navigate`, `click`, `back`, `forward`) so refs don’t go stale silently.

**Array mode:** `command` also accepts an array of strings — `browser_tool({ command: ["evaluate", "var x = 1; x + 2"] })`. Array arguments are passed through **verbatim, bypassing string parsing**. Use it when a payload contains semicolons, quotes, or whitespace that the command parser would otherwise mangle (typical for `evaluate`).

### Quoting and escaping

`browser_tool` supports quoted arguments:
- Double quotes: `fill @e5 "Hello world"`
- Single quotes: `wait text 'welcome back' 5000`

Semicolons inside quotes are treated as literal text (not batch separators):
- `fill @e1 "a;b;c"; click @e2`
- `screenshot-region --selector "div[data-x='a;b']" --padding 8`

Use backslash escaping when needed:
- `\;` for a literal semicolon outside quotes
- `\"` for a literal `"` inside double-quoted text

---

## Key commands

### `open [--foreground|-f]`
Create or reuse the session browser window.
- Default: a fresh browser for the currently active chat appears in its sidebar without focusing an OS window. Background chats do not replace the active chat. Existing hidden or popped-out browsers keep their presentation.
- `--foreground` / `-f`: explicitly restores/focuses the existing presentation, as does `focus`.

### `snapshot`
Returns an accessibility tree with refs and element metadata.

### `find <query>`
Performs keyword search over the snapshot accessibility nodes (`role`, `name`, `value`, `description`) and returns matching refs.

### `read [@eN]`
Read-only visible text. Without an argument it returns the whole page's visible text (`document.body.innerText`); with a ref from `snapshot` it returns that element's text (`read @e12`). Array mode synonyms: `["read"]` and `["read", "@e2"]`.

- READ-ONLY by design: the read is an `innerText` getter — it never fires page logic, never mutates the page, and never pops a confirmation card in any permission mode (same tier as `snapshot`/`find`). This is the preferred way to read long content; only run `evaluate` when reading alone cannot get what you need.
- The result is capped at the same limit as `evaluate` output (6000 characters). Longer reads truncate and append a `... (truncated ...)` note — read a smaller region with `read @eN`, or read the content with a script.
- An empty result reports zero characters. When the page is still loading (no document body yet) the note says so — wait a moment and read again; a rendered page with no visible text (empty body or canvas-based content) points at `snapshot`/`find` or a screenshot instead.
- A stale ref fails with `Browser target reference expired` — re-run `snapshot` and retry with a fresh ref.

### `act <sub-step>`
Run ONE planned sub-step through the two-model fast layer and Host authorization. It auto-executes only when BOTH fast models agree on the same command, the target exists in the snapshot, the target and arguments contain no dangerous word, and Admin enabled automatic execution; otherwise it asks the user with a confirmation card or returns guidance (no agreement, no local match, or the switch is off) — replan and dispatch the command directly instead.

On EXTERNAL pages (top-level origin is not 127.0.0.1 / localhost / [::1]) the Host authorization follows a nine-item blacklist: in the default FULL ACCESS mode only these nine pop a confirmation card, everything else executes without asking — browsing, ordinary clicks, paging, scrolling, typing, saving/submitting, dragging, key presses, and anything unrecognized. The nine items are: paying (支付/下单/pay/checkout…), deleting (删除/移除/clear…), credentials (typing into a password, verification-code or bank-card field), operator-configured dangerous words, opening a URL that carries a money/deletion word (支付/pay/delete… in the address), and a page whose facts cannot be fully read — these six ask EVERY time; sending or publishing a message, uploading a file, and running an arbitrary script ask ONCE PER SITE and can be remembered with 「始终允许」 (remembered site grants are stored per account+site+category and can be removed in Settings → Permissions). Reading long page content uses the dedicated read-only `read` command, which never asks on any page and in any permission mode — prefer it over `evaluate` for reading, so a script only runs when reading alone cannot get what you actually need. In the ASK and PLAN modes the behavior is unchanged: only recognized browsing and ordinary operations skip the card, everything else still asks.

### `suggest <sub-step>`
Ask the fast decider layer to locate a planned sub-step on the current page. Input the sub-step you already planned (e.g. `suggest 点击「登录」`); two fast models run in parallel against the current snapshot and the tool returns:

- `Suggested command` (e.g. `click @e12`) with an `Agreement` signal (`both` / `single-A` / `single-B` / `none`)
- A `⚠ Dangerous-looking target` warning when the target looks like save/delete/submit/pay/…
- Per-path raw answers and latencies

Read-only by design: **nothing is executed**. Verify the suggested ref (e.g. with `find` or the element name in the last `snapshot`) and run the command yourself. When paths disagree or the decider is unconfigured, decide the next command manually. Snapshots larger than 120 elements are prefiltered locally: only the snapshot lines matching the sub-step's keywords (at most 120) go to the fast decider; when nothing matches, the tool returns guidance without calling the decider — rephrase with the element's visible text or narrow with `find <query>`.

### `click <ref> [waitFor] [timeoutMs]`
Click an element ref from `snapshot`. Optional wait modes: `none`, `navigation`, `network-idle`.

### `click-at <x> <y>`
Click at raw pixel coordinates. Use this for **canvas-based UIs** (e.g., Google Sheets cells, map elements, chart data points) where `snapshot` can't produce element refs. Get coordinates from `screenshot` or `screenshot-region`.

### `drag <x1> <y1> <x2> <y2>`
Drag from pixel coordinates (x1, y1) to (x2, y2). Performs mousedown, interpolated mousemove events, and mouseup. Use this for:
- Moving charts or objects in canvas-based UIs (e.g., Google Sheets charts)
- Reordering items via drag-and-drop
- Resizing elements by dragging handles
- Drawing or selecting regions

Get coordinates from `screenshot` or `screenshot --annotated`.

### `fill <ref> <value>` / `select <ref> <value> [--assert-text <text>] [--assert-value <value>] [--timeout <ms>]`
Fill text inputs or select dropdown values. Requires an element ref from `snapshot`.

For modern React/portal combobox UIs, `select` now performs additional verification and may return a warning when interaction succeeds but form state does not appear to mutate.

Useful flags:
- `--assert-text <text>`: verify downstream UI mutation (for example field label changes to `Target`)
- `--assert-value <value>`: verify selected control reflects expected value
- `--timeout <ms>`: verification timeout (default 2000ms)

### `upload <ref> <path> [path2...]`
Attach local file(s) to a file input (`<input type="file">`) using a ref from `snapshot`.

Notes:
- Use absolute file paths.
- Multiple files are supported: `upload @e3 /path/a.pdf /path/b.jpg`
- Paths are validated against an **allowlist of base directories** — the user's home directory, the system temp directory, and the workspace. Anything else fails with `Access denied: file path is outside allowed directories`
- Sensitive files are rejected even inside allowed directories (`.ssh/`, `.gnupg/`, `.aws/credentials`, `.env`, `credentials.json`, `secrets.*`, `.pem`, `.key`), with `Access denied: cannot read sensitive files`

### `type <text>`
Type text character-by-character into the **currently focused element** without needing a ref. Use this when:
- The target is a canvas-based input (no DOM ref available)
- You've already focused an element via `click` or `click-at`
- The application uses a custom input mechanism

Difference from `fill`: `fill` focuses a ref and replaces its value. `type` sends keystrokes to whatever is currently focused.

### `set-clipboard <text>` / `get-clipboard`
Read or write the page clipboard programmatically.
- `set-clipboard` writes text and interprets common escape sequences:
  - `\t` → tab
  - `\n` → newline
  - `\r` → carriage return
  - `\\` → literal backslash
- Unknown escapes are preserved literally (example: `\\x` stays `\\x`)
- `get-clipboard` reads the current clipboard text content as raw text (tabs/newlines are returned as actual characters)

### `paste <text>`
Convenience command: writes text to clipboard then triggers Ctrl+V (or Cmd+V on Mac). Equivalent to `set-clipboard <text>` followed by `key v meta`/`key v control`. Escape handling is identical to `set-clipboard`, which makes TSV-style bulk data entry reliable.

### `screenshot` / `screenshot --annotated` / `screenshot --png` / `screenshot-region ...`
Capture full-window or targeted screenshots. `--annotated` overlays `@eN` labels on interactive elements for easier ref debugging. Screenshots only help when your current model can view images; otherwise rely on `snapshot` and `find`. Screenshots are **JPEG by default**; pass `--png` for lossless output (`--png` works on both `screenshot` and `screenshot-region`).

### `screenshot --save <path.png>`
Saves the screenshot as PNG into the **session working directory** and returns three lines: the saved size, `Saved to: <relative path>` (relative paths resolve against the working directory; a missing extension defaults to `.png`), and the viewport. The viewport line reports the CSS size and the DPR derived from the PNG: `Viewport: <w>x<h> @ DPR <dpr>`. Two variants tell you the numbers are less certain: `Viewport: <w>x<h> @ DPR <dpr> (CSS size mismatch)` when the page's CSS size and the PNG pixels do not agree (the values come from the PNG), and `Viewport: <w>x<h> px (CSS size unavailable)` when only the PNG size is known (no DPR). `Viewport: unknown` means neither was available. Constraints:

- `--save` cannot be combined with `--annotated`/`-a` and may appear only once; the value must immediately follow the flag (quotes are supported for paths with spaces).
- It forces PNG output regardless of `--png` (JPEG remains the default without `--save`; `screenshot-region` has no `--save`).
- When the session has no working directory, or the save fails (e.g. the path escapes the working directory), the whole command fails with an explicit error — nothing is written elsewhere.

### `console`, `network`, `wait`, `downloads`
Debug runtime issues, requests, synchronization points, and download progress.

`downloads` output includes the resolved local `savePath` when available so you can reference the downloaded file directly.

### `focus [windowId]` / `windows`
Manage and inspect browser window ownership and visibility.

### `back` / `forward`
Navigate the page history. Output reports the URL and title before → after. Both count as navigation commands, so any batch containing them stops at that point.

### Lifecycle commands
- `release [windowId|all]` — dismiss the agent overlay; the window stays visible for the user. `all` releases every window owned by the session
- `close [windowId]` — close and destroy a window (defaults to the session window)
- `hide [windowId]` — hide the current surface and preserve its state. Use `focus` or `open --foreground` to restore it explicitly; ordinary background `open` keeps it hidden.

---

## Common validation errors

- `Missing command...` → pass a command string (try `--help`)
- `Unknown browser_tool command ...` → typo/unsupported verb; check help
- `...requires ...` → required argument is missing for that command
- `...must be numbers` → numeric argument parse failed

**Legacy tool names:** older sessions may contain split tool names such as `browser_open`, `browser_snapshot`, or `browser_click`. These are recognized as legacy aliases of `browser_tool` for compatibility with old sessions and logs — new tool calls must always use `browser_tool` with a `command`.

---

## Secondary helper: `browser-tool parse-url`

Use this for safe URL debugging in Explore mode without running a generic interpreter snippet:

```bash
bun run browser-tool parse-url https://example.com/path?q=1#hash
bun run browser-tool parse-url file:///Users/me/Desktop/report.html
```

Output is deterministic JSON (`href`, `protocol`, `host`, `hostname`, `pathname`, `search`, `hash`, `origin`, plus `basename` for `file://` URLs).

---

## Behavior notes

- Browser tools are allowed in **Explore/Safe mode** by default.
- Before first browser tool usage, the agent must read this instance’s guide (use the absolute `browser-tools.md` path provided in your tool instructions).
- `navigate`, `click`, and `snapshot` run a **security-challenge (CAPTCHA) check** afterwards. When a challenge is detected, the tool automatically releases control back to the user, shows the window, and returns the challenge provider plus detected signals — ask the user to complete the check, then re-run `snapshot`.
- Closing browser UI via OS controls may hide the window; use `browser_tool close` for explicit teardown.

---

## Recipe: Canvas-based UIs (Google Sheets, etc.)

Canvas-based web apps (Google Sheets, Google Docs, some map/chart UIs) render content as pixels on `<canvas>` — individual cells or elements are not DOM nodes and won't appear in `snapshot`. Use these patterns instead:

### Google Sheets workflow

```text
# 1. Navigate and wait for load
navigate https://docs.google.com/spreadsheets/d/{id}/edit
wait selector [aria-label="Name Box"] 10000

# 2. Navigate to a cell via Name Box (a DOM element — snapshot finds it)
snapshot
click @nameBoxRef
type A1
key Enter

# 3. Edit a cell
key F2
type Hello World
key Enter

# 4. Bulk write via TSV clipboard paste
snapshot
click @nameBoxRef
type A1
key Enter
paste Name\tAge\tCity\nAlice\t30\tNYC\nBob\t25\tLA

# 5. Read data via clipboard
key a meta           # Select all (Cmd+A)
key c meta           # Copy (Cmd+C)
get-clipboard        # Returns TSV string

# 6. Click a canvas cell by coordinates (from screenshot)
click-at 350 200

# 7. Move a chart by dragging (coordinates from screenshot)
drag 400 300 100 50

# 8. Read data via export URL (no editing needed)
navigate https://docs.google.com/spreadsheets/d/{id}/export?format=csv&gid=0
```

### Key principles for canvas UIs
- **Name Box and formula bar are DOM elements** — `snapshot` can find them
- **Cells are canvas pixels** — use `click-at` or keyboard navigation, not `click`
- **Charts and objects are moveable** — use `drag` to reposition elements on the canvas
- **Keyboard shortcuts are more reliable than clicking** — use `key` for navigation
- **Clipboard TSV is the fastest bulk data path** — `paste` with tab-separated values
- **Export URLs work with session cookies** — no API key needed for reads

---

## Troubleshooting

### "Browser window controls are not available"
The desktop browser manager isn’t wired for this runtime/session. Ensure you’re in the Electron desktop app and session is initialized.

### "Element @eX not found"
Refs are stale. Re-run `snapshot` and use fresh refs.

### Interaction feels flaky
Wait for page readiness and retry using:
`open` → `snapshot` → interaction
