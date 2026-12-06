# POO-259 payment-center tab — U7 full E2E matrix on the production paths

Real-Electron harness driving the REAL feature chain end to end: the host page
mounts the PRODUCTION renderer stack (TabShellProvider + production `TabShell`
= TopBar with the account menu / payment entry / tab strip / nav controls +
TabContent with `PaymentCenterView`), and the orchestrator runs the PRODUCTION
Main side (`installPaymentCenterPolicy(...)` before `installWebviewSecurityHandlers()`,
the unmodified webview gate, and the REAL `registerPaymentCenterHandlers` glue on
a REAL `WsRpcServer` reached by the production `WsRpcClient` + `buildClientApi` +
`CHANNEL_MAP` preload stack — the same methods `App.tsx` calls). Against a local
stub admin on two loopback ports mirroring the polo-admin payment contract.

The U1 skeleton (regular webapp tab + six spikes) was superseded by this matrix;
the spike conclusions live in git history and in the scenario evidence.

## Run

From the repository root:

```sh
bun apps/electron/e2e/poo259-payment-center/run.mjs
```

- Exit 0 = every check of every phase passed.
- RUN_MODE=after (default): TWO Electron launches against the SAME
  userData/config — `POO259_PHASE=main` (S01–S05, S07–S11 + the S12 unit-test
  reference) and `POO259_PHASE=restore` (S06 restart restore + the
  ticket-free persistence scan). results.json merges both.
- RUN_MODE=before: ONE phase, for the BASELINE tree (949e1b473) — copy this
  harness directory into the baseline worktree, build there (`POO259_BUILD_DIR`
  under /tmp, never inside the worktree), and run. The baseline has no
  `openPaymentCenter`, so the production entry falls back to the browser flow:
  results record `openUrl(handoffUrl)` and NO tab appears. The payment-module
  imports go through the `payment-center-prod` / `payment-center-compat` seam
  that build.mjs swaps per tree.
- Build dir: `$POO259_BUILD_DIR` (default `/tmp/poo259-payment-center/build`);
  evidence: `$POO259_EVIDENCE_DIR` (default `/tmp/poo259-payment-center/evidence`)
  with `results*.json`, scenario PNGs, the stub request log, external-open and
  gate-log records.
- Ports: three free loopback ports per run (stub admin, outside origin, the
  harness WsRpcServer); the run fails loudly on a clash. Two instances must
  never run concurrently (shared build/profile dir by design).
- Isolation: `POLO_AI_CONFIG_DIR`/`POLO_AI_SHARED_CREDENTIALS_DIR` point into
  the build dir; `config.json` written with
  `{ "adminUrl": "http://127.0.0.1:<port>" }`; `config-defaults.json` carries
  the `workspaceDefaults` shape `loadConfigDefaults()` normalizes.
- Tickets never appear in logs or evidence: URLs are masked to
  `origin+path+#ticket=<len>` everywhere; the S06 persistence scan reports
  match COUNTS only (never ticket values).

## Scenarios → production path

| # | Drive | Asserts (named checks in results.json) |
|---|---|---|
| S01 | Real mouse: account menu →「积分与用量」 | tab opens (testid `topbar-tab-payment-center`), `openUrl` NOT called, gate allows the payment-partition attach on BOTH derived partition names, handoff lands on `/pay/<psid>` exactly (payment center home = compute-goods page, POO-281 — assumes polo-admin POL-313 moves the server `redirectPath` to the compute-goods home; the client only validates the `/pay/` prefix), redeem same-origin, cookie accepted, probe ok |
| S02 | Second entry click; ⌘1 / ⌘3 (real keys) | singleton focus (one tab), no new ticket/redeem, ⌘-digit mapping |
| S03 | Open moment + guest events | title placeholder「积分与用量」carried through `page-title-updated`, favicon `/icon.svg` event, Coins fallback → mask span, ←/→/reload controls registered, overlay captured |
| S04 | Re-click / re-activate with a valid cookie | `direct` path: NO new handoff (tickets + redeems unchanged), guest not remounted |
| S05 | Server-side expiry + real in-guest navigation | expired-with-meta → EXACTLY ONE renewal then ok; persistent-expired → renew count stays 1 (≥4s wait, handoff page answers ok / landed page expired); test-id-only → renewal fires |
| S06 | Second Electron launch, same profile | payment tab restored (inactive, no url state), persistence scan finds ZERO ticket strings, activation resolves `direct` (no handoff RPC/ticket/redeem), persistent cookie accepted, same partition |
| S07 | Raw hostile `<webview>` probes (other origin / admin non-`/pay/` / payment-prefix wrong partition) | all blocked (no attach), gate logged each block, production view unaffected, real guest survives |
| S08 | In-guest controls | cross-origin link prevented + external open recorded, guest stays; `file:` blocked without opening; `window.open`/`_blank` a no-op |
| S09 | `revokePaymentCenterSessions(accountId)` over the host IPC hop | stub logout received the live Bearer, partition cleared (next load = login card, no cookie), renewal path works again, index entry cleared then re-registered by the renewal remount |
| S10 | Host theme flip (production ThemeProvider) | `polo_theme` cookie rewritten (dark observed by the admin), guest reloads, dark shell served |
| S11 | Activate another tab; close the tab in the background | `onPaymentCenterLeft` exactly once (silent recheck mirror fired with it); background close silent |
| S12 | — | WebUI browser-flow parity covered by unit tests (reference recorded in results.json, not driven here) |

Regression: the `e2e/poo159-unified-browser` harness was retired with POO-265
(its right-sidebar host shape was replaced by the area tabs). The "payment
gate is scoped to payment partitions only" regression is carried by unit
tests: `apps/electron/src/main/__tests__/webview-payment-center-partition.isolated.ts`
(allows the matching payment partition, blocks wrong origin / non-`/pay/`
paths / other accounts' partitions, fails closed), plus
`apps/electron/src/main/__tests__/webview-security-navigation-guard.isolated.ts`
and `apps/electron/src/main/__tests__/browser-navigation-scheme.test.ts`
for the navigation protocol/scheme gate.

## Stub admin (production contract mirror)

- `GET /pay/handoff` — clean page (NO expiry markers): hash ticket →
  `history.replaceState` → same-origin JSON redeem → `location.assign`
  (NOT a 302).
- `POST /api/auth/payment-handoff/redeem` — Origin check, single-use ticket,
  `{status:'claimed',redirectPath}` + `Set-Cookie: organization_session=…;
  Path=/; Max-Age=<30d>; HttpOnly; SameSite=Strict` (Max-Age per the upstream
  `serializeSessionCookie` — the session cookie is PERSISTENT, which is what
  makes S06's direct-entry restore behave like production).
- `GET /pay/<psid>` — payment center home (compute-goods page, POO-281):
  pay-shell-styled page (sidebar +
  topbar, watermarked「STUB」) when the session is valid; server-rendered login
  card when not, whose marker follows the MODE:
  `ok` / `expired-meta` → meta `polo-session-state=expired` (POL-308 shape);
  `expired-testid` → ONLY `data-testid="payment-session-entry"` (pre-POL-308);
  `persistent-expired` → meta card EVEN for valid sessions (never heals — the
  S05b renewal-budget discriminator).
- `GET /icon.svg`, `POST /api/auth/logout` (Bearer, counted), `/outside` hit
  recorder on the second port, `/__control/{issue-ticket,expire-all,mode,state}`.
- Cross-phase persistence: sessions/tickets/mode survive the restart via
  `stub-state.json` (a real admin keeps its sessions).

## Files

- `run.mjs` — build + 3 free ports + config dir + two-phase spawn + results merge.
- `build.mjs` — vite host page (production renderer stack, tailwind, own CSP
  with loopback img-src — spike 6) + esbuild preload (production transport
  client; 'ws' stubbed out for the preload graph) + esbuild main (gate,
  payment center, real handlers, WsRpcServer; payment seam swapped per tree).
- `main.ts` — orchestrator: trusted-scope seeds, policy injection order,
  real RPC server + handlers, `shell:openUrl` recorder,
  `admin:paymentHandoff` ticket minter, S01–S11 + S06 drivers, evidence.
- `payment-center-prod.ts` / `payment-center-compat.ts` — the per-tree seam
  (real modules vs baseline no-ops).
- `stub-admin.ts` — dual-port stub (above).
- `preload.ts` — production `WsRpcClient` + `buildClientApi` + `CHANNEL_MAP`
  for the RPC methods (paymentCenter*, adminPaymentHandoff, openUrl, tab
  browser, pm/pc reads), explicit fixture IPC table for the rest.
- `pages/host.html` / `pages/host.tsx` — production TabShell mount + AppShell
  wiring exactly like App.tsx + `window.__poo259` bridge (context probes,
  theme flip, revoke hop, hostile-attach rig).
