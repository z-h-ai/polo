---
name: polo-web-app
description: Build a browser-only static Polo App using @polo-ai/sdk for single-query AI (text and vision), image generation, local text/binary storage that survives restarts, AirDrop publish, user-selected text or CSV inputs, validated editable results and browser downloads. Use for frontend creator Apps hosted in Polo; CLI agents and backend services use other interfaces.
---

Build the requested frontend using the public SDK. The distributed SDK package is the source of truth: read [its API and compatibility contract](../../README.md) before coding. The complete [quotation example](../../examples/quotation-assistant/) contains the real API usage, strict file/CSV validation, integer-cent arithmetic, editable rows, cancellation and Blob exports. Adapt it rather than inventing host APIs. These paths are relative to this installed package, including when it came from a local tarball.

## Host and execution contract

Import `{ polo, PoloError }` from `@polo-ai/sdk`. Use `polo.prompt({ prompt, responseFormat: 'json_object', signal })` for a Promise, or `polo.run(...)` for `{ result, cancel, onStatus }`. `onStatus` returns an unsubscribe function. `polo.isAvailable()` is a read-only availability check. Handle rejected `PoloError.code`; an ordinary browser must clearly explain that AI requires opening the App from Polo's authorized catalog. Do not return demonstration AI output as success.

`polo.run`/`polo.prompt` accept an optional `model` string (POO-241, e.g. `'deepseek-chat'`; `/^[a-z0-9][a-z0-9._/-]{0,127}$/`) to request a model for that one call, and an optional `images` array (POO-250, feature `vision_input`, 1–8 inline `data:image/(png|jpeg|jpg|webp);base64,...` data URLs, ≤ 4 MiB each, ≤ 22 MiB decoded total). The host validates `model` against the space's open model list: a model outside the list fails before any provider call with `model_not_allowed`, and omitting `model` uses the space default. On an older client without `model_selection` or `vision_input`, the SDK drops the unsupported field automatically so text queries keep working. Treat a returned `model_not_allowed` as a request-shape problem: surface it, let the user pick another model, and do not retry the same model.

Version 0.4.0 requires bridge protocol v1 in a Polo build that contains this bridge. It does not imply that the already released Polo 0.16.3 supports it. The protocol number did not change for `storage`, `publish`, `model_selection`, `image_generation`, `vision_input`, `storage_binary` or `publish_binary`: the host lists them in `info.features`, the SDK detects each capability on every call, and on an older client missing features degrade cleanly (`isAvailable() === false` and `unsupported_host`, or dropping additive fields like `model`/`images`/`verifyUrl`) while core AI keeps working. Guard each capability with its own `isAvailable()` and give the App a usable degraded state. Each call is one query, with real lifecycle statuses, and no tool loop or token streaming. Do not wrap CLI execution or slice final text into pretend streaming events. No backend, provider credentials, custom origins, raw host IPC, filesystem permissions or identity/payer options are needed or exposed.

Preserve both result axes: `status` is `completed` or `partial`; `settlement` is `confirmed`, `no_charge`, `pending` or `unknown`. Partial output is incomplete. Pending/unknown billing must be described honestly and must never trigger another model request. `host_auth_failed` means the Polo sign-in expired and the user should sign in again from the main window. User cancellation is a request; wait for the original result and cleanup. A late cancellation can still return an already completed provider result. Remove status listeners in `finally`. Do not retry prompts automatically after errors, navigation, reconnect or refresh.

## Frontend workflow

Let the user prepare and preview the actual submitted input, then click to generate. Show waiting, cancellation, failure and completion. For quotations, validate returned JSON against a narrow schema, check integer-cent prices against user-confirmed inputs and recompute totals deterministically. Render text safely with DOM text or framework escaping, allow validated edits and require user review before export. Never treat model-generated totals as authoritative.

Read only a user-selected browser `File`. Check extension and byte size before reading. `File.text()` alone replaces malformed UTF-8; use `arrayBuffer()` and fatal UTF-8 decoding to reject invalid encoding. The example accepts UTF-8 CSV/TXT up to 256 KiB. Reuse its strict CSV parser and protect CSV exports against spreadsheet formulas as well as quote/newline escapes. Offer CSV/JSON Blob downloads with an `<a download>` on the current page, then release the URL. Do not add arbitrary path-write IPC; `polo.storage` below is the only sanctioned persistence. Verify downloads inside the real Polo guest; a normal browser preview alone does not prove this.

## Image generation

Use `polo.image` (feature `image_generation`) for metered image generation. Main writes generated binaries directly into the App's storage sandbox (`outputDir`, default `assets/`) and returns `{ path, mimeType, bytes, width?, height?, requestId, settlement }` without sending raw image bytes back across IPC.

- Check `await polo.image.isAvailable()` first; on older hosts it is `false` and calls reject with `unsupported_host`.
- `generate({ prompt, model?, size?, n?, referenceImagePaths?, outputDir?, signal? })`: `prompt` is 1–8000 UTF-8 bytes; `size` is `WxH` (128–4096); `n` is 1–4; `referenceImagePaths` accepts up to 4 sandbox paths for image-to-image. Default model is `doubao-seedream-5-5-261028` and must be in the space's open models (`model_not_allowed` otherwise).
- `batch({ items, model?, signal? })`: 1–20 items, concurrency capped at 3, never retried automatically; inspect each item's `ok` flag and preserve partial outcomes honestly.
- Image calls share the document's single-flight AI slot and 256 call-ID registry. Never auto-retry on `image_failed` or `image_timeout`.

## Persistence

Use `polo.storage` for anything that must survive a restart. Do not rely on `localStorage` or `IndexedDB` for saved work: Polo serves each App from `http://127.0.0.1:<port>` with a new random port on every launch, so the page origin changes and data stored by origin is usually gone the next time the App opens. `polo.storage` is a per-App sandbox on the user's disk; the App only names app-relative paths.

- `info()` returns `usedBytes`, `fileCount` and `limits`; `list(dir)` returns direct children sorted by path; `read`, `write`, `remove` and `reveal` take one path.
- Paths are `/`-separated and relative, with 1–8 segments that do not start with `.`, no `..`, no absolute path and no backslash. Missing directories of a `write` are created.
- Use `read`/`write` for UTF-8 text (typically JSON). Use `readBytes(path)` and `writeBytes(path, base64, mimeType?)` (feature `storage_binary`) for binary images (`image/png`, `image/jpeg`, `image/jpg`, `image/webp`, `image/gif`, `image/svg+xml`, ≤ 8 MiB per file). Writes are atomic: a failure keeps the previous content, so write to the final path directly rather than managing your own temp files.
- One write is at most 32 MiB and one App holds at most 20 GiB. Handle `storage_too_large` and `storage_limit_exceeded` by telling the user; never truncate silently. `storage_not_found` is the normal "nothing saved yet" answer.
- Treat returned text as data: parse and validate it before use. Nothing is retried for you.
- On an older client `isAvailable()` is `false`: keep the session working in memory and say that saving needs a current Polo version.

Verify saving by closing and reopening the App inside the real Polo guest, and after Polo restarts. A plain browser preview has no storage.

## Sandboxed Agent session & bundled skills

Use `polo.session` (feature `session`) when the App needs multi-turn Agent execution with sandboxed file editing (`read / edit / write / ls`), controlled host proxy tools (`polo_image_generate`, `polo_image_batch`, `polo_image_crop`, `polo_preview_screenshot`, `polo_publish_airdrop`), optional page-side JS tools, streaming `SessionEvent`s, and automatic context compaction. Use `polo.skills` (feature `app_skills`) to list validated read-only Skills shipped under the App's `skills/<slug>/SKILL.md` folder.

- Always guard with `await polo.session.isAvailable()` and `await polo.skills.isAvailable()`; on older hosts they return `false` and reject with `unsupported_host`.
- `polo.session.create({ projectDir?, systemPrompt?, model?, thinkingLevel?, useBundledSkills?, hostTools?, tools?, compaction?, limits? })` returns a `PoloSession` (`sessionId`, `bundledSkills`, `prompt(text, { images?, signal? })`, `getMessages()`, `messages`, `summary`, `dispose()`).
- Each document may keep up to 8 live sessions; each session allows one in-flight turn at a time (`session_busy`). Always unsubscribe `turn.onEvent` in `finally` and call `session.dispose()` when finished.
- Local JS `tools` run their `handler` inside the App page with automatic timeout and byte truncation; errors are caught and returned to the model without crashing the session.
- `thinkingLevel` (POO-435) optionally pins reasoning effort (`off`/`low`/`medium`/`high`/`xhigh`/`max`). The host's backend policy may refuse a caller-pinned level: `session.create` then rejects with `thinking_level_not_allowed` — surface that to the user, never retry with a lower level silently. Omitting it follows the backend policy (default: thinking on, maximum). On an older Polo host the SDK drops the field automatically and the session runs at that host's policy.

## Publishing

Use `polo.publish` to put static text files on AirDrop and get a link. Main calls AirDrop itself; the AirDrop token is issued to Main for the signed-in account and kept in Polo's credential store. Never store, request or display an AirDrop token in the App, and never call AirDrop from the page.

- Call `bind()` when `status()` reports `bound: false` and after any `publish_unbound`. It is idempotent: it keeps a token AirDrop still accepts and mints a new one only when none is stored or AirDrop rejected it. `host_auth_failed` means the user signed out of Polo; `publish_bind_failed` means AirDrop or the single sign-on refused, or AirDrop could not be reached to verify a stored token.
- `publish_unbound` means AirDrop rejected the token or none is stored. Call `bind()` once, then repeat the operation. Treat it as the only publish error that a re-bind fixes; do not re-bind for other codes.
- `deploy({ name, files, projectId?, verifyUrl? })` sends 1–500 files, single file ≤ 20 MiB and at most 50 MiB in total, with paths following the storage rule. Each file can be `{ path, content }` (UTF-8 text), `{ path, contentBase64, mimeType? }` (base64 binary, requires `publish_binary`), or `{ path, storagePath }` (sandbox file read directly by Main without crossing IPC, requires `publish_binary`). Put `index.html` at the root. Pass `verifyUrl: true` (requires `publish_binary`) to let Main perform a bounded post-deploy reachability check (`verified`/`verifyStatus`); probe failure never fails a succeeded deploy. Without `projectId` it creates a public project. With the `projectId` from an earlier result it adds a version through the same upload, leaves the project's visibility untouched, and the new version contains exactly the files you send: send the whole site every time, because a file you leave out is gone from that version.
- `version` is the number AirDrop assigns. It is `0` for a new project until AirDrop reports one, so do not treat `0` as an error.
- A public link is reachable by anyone who has it. Say so before the first deploy, and offer `setVisibility(projectId, false)` to make a project private.
- Never retry a deploy automatically. `publish_failed` may arrive after AirDrop already accepted the upload; let the user check the project on AirDrop before trying again.
- Treat the returned `url` as data, never as HTML. Open it in the system browser; before showing it as a link, check that it is an `https:` URL on AirDrop's host and under `/p/`.

Verify binding, deploy and the published link from the real Polo guest with the user's own account. A plain browser preview has no publish, and a test must not publish to a real project without the user's confirmation.

## Build and delivery

The creator needs Node 20+ (or compatible Bun), npm and the example's declared build dependencies. End users need only a compatible Polo host.

In an isolated project, install the supplied tarball, then copy `node_modules/@polo-ai/sdk/examples/quotation-assistant` to a working directory. In that directory, run `npm install /absolute/path/to/polo-ai-sdk-0.4.0.tgz` (the absolute tarball path is chosen locally, not embedded in source), followed by:

```sh
npm run build
npm run package
```

`polo-payload.zip` is a Creator upload payload with root `index.html`, `app.js`, `app.css` and `polo-app.json`. No preregistered App ID/version is needed. Normal Creator upload assigns the identity/version and writes the final `polo-app.json` with `runtime: static`, `entry: ["index.html"]`, `healthcheck: "/"`, `webPath: "/"` and `permissions: []`. Follow the returned validation/review requirements, publish with the actual impact confirmation, then distribute through an authorized circle. Preserve separate upload-payload and final-bundle hashes. Do not use a historical final bundle with a `web` directory entry as the raw upload payload. The single `metadata` object in `scripts/build.mjs` supplies the Enterprise v1 name, description, icon, instructions, author and source; update these declarations when deriving the example. The generator creates a fresh local UUID on each build. For a new Enterprise internal import, build and package normally; no platform registration is needed. For an intentional update, reuse that package UUID in `POLO_APP_ID` and set `POLO_APP_VERSION` to the new version. The Owner must import, inspect, adopt the version, confirm scope and enable the independent instance. It does not inherit circle authorization. Creator repackaging replaces the local manifest, so its downloaded final bundle may lack Enterprise declarations; keep these delivery identities distinct. Build commands are relative to the copied example and do not depend on a monorepo/workspace. SDK runtime/types must stay browser-only.

Deliver source and the static ZIP for the existing authorized creator publication/catalog delivery workflow. A ZIP does not grant entitlement and cannot be dragged into Polo as a new local import. Do not add a whitelist, publish a work or change account configuration merely to demonstrate it. Validate manifest/ZIP shape, plain-browser failure, real authorized START, cancellation, downloaded bytes, a storage round-trip across an App restart, and publish with the user's own account and explicit confirmation. Label controlled Admin/Provider evidence separately; unavailable real catalog/provider/billing is an explicit verification gap. Publication and formal acceptance remain separate steps.
