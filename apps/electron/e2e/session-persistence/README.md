# Session persistence E2E (POO-313 + POO-314)

Real-Electron harness that proves the login-persistence behaviors of
POO-313 (stored-space direct entry, per-account space memory) and POO-314
(definite-only credential deletion, device identity, session-expired copy,
429/business-403 keep-session classification) on the integrated code, for
formal acceptance.

It drives the REAL renderer, the production preload and the real
server-core handlers in a throwaway `POLO_AI_CONFIG_DIR`, against a fake
polo-admin: a loopback `Bun.serve` fixture owned by the driver
(`apps/electron/scripts/electron-session-persistence-e2e.ts`, same pattern as
`e2e/credential-recovery/`). No real account, network or credential is
involved.

## Run

```bash
# from the repository root (builds the renderer + bundles, then runs all 7)
bun apps/electron/scripts/electron-session-persistence-e2e.ts

# a subset
POLO_AI_E2E_SCENARIOS=s1-relaunch-stored-space,s5-revoked-session-kicked \
  bun apps/electron/scripts/electron-session-persistence-e2e.ts

# reuse an existing renderer build / keep evidence
POLO_AI_E2E_SKIP_RENDERER_BUILD=1 POLO_AI_E2E_SCREENSHOT_DIR=/tmp/sp-e2e-shots \
  bun apps/electron/scripts/electron-session-persistence-e2e.ts
```

One `PASS`/`FAIL` line per scenario; non-zero exit on any failure. Each
scenario boots the real app TWICE with the SAME throwaway config dir to
simulate a relaunch. All wire behavior (space lists, login expiry, fault
injection) is controlled by the fixture, so scenarios are deterministic and
fast — no real sleeps beyond boot waits.

## Scenarios

| ID | Scenario | Asserts |
|---|---|---|
| `s1-relaunch-stored-space` | S1 | Two available spaces (personal + enterprise `SP-01`「E2E空间A」); setup boot commits space A; the **relaunch enters Home directly — no space-select screen — with space A active** (SP-01 stored-space direct entry) and credentials intact. |
| `s2-logout-relogin-memory` | S2 | Account-menu **logout** (adminLogout RPC) clears the encrypted credentials; **sign in again → direct entry into space A without the gate** (SP-03); `device-identity.json` exists and its **deviceId is stable across the two boots** (LS-12), also seen by the fixture on the wire. |
| `s3-refresh-429-keeps-session` | S3 | Setup login uses `expiresIn=2`; at the relaunch the fixture answers the **first refresh with 429 + Retry-After**, then 200 → **client stays logged in** (no login screen), Home entered, credentials kept, later refresh recovers online (LS-06). |
| `s4-business-403-keeps-session` | S4 | `/api/llm-connections` answers a **bare 403** (WAF-style HTML body) once → **no logout, no kicked screen**, Home still entered, `credentials.enc` untouched, no re-login in fixture counts (LS-07). |
| `s5-revoked-session-kicked` | S5 | Validate answers **401 `token_revoked`** after the relaunch → **kicked screen**「登录状态已失效」, credentials **deleted** (definite refusal), and **signing in again works** (LS-09). |
| `s6-idle-expired-message` | S6 | Validate answers **401 `token_expired`** → the login page opens carrying the「登录已过期，请重新登录后继续使用。」session-expired copy, not the kicked screen (LS-02). |
| `s7-offline-relaunch-direct` | S7 | With a stored verified snapshot, the relaunch cannot reach the fixture (**connection refused** — the driver stops it) → the **offline read-only view of the last space is entered directly** (no login screen, no gate; the directory shows the connection-failed face「Polo 无法连接服务器…」with its explicit retry — Main's restore set the offline read-only fence); **recovery once the fixture returns** through that production retry (SP-08). |

## Known state on the POO-314 tree (HEAD 040cf1a68)

This tree contains POO-314 only; POO-313 was merged separately (dev
`fc538161c`, integrated as dev `4392d265b`). Run on the integrated dev for
formal acceptance. Expected results on THIS tree:

- `s1-relaunch-stored-space` **FAILS by design gap**: the relaunch shows the
  space-select gate (pre-selected「上次使用的空间」) because the gate decision
  in `apps/electron/src/renderer/App.tsx` does not yet direct-enter a
  `stored` selection — that is exactly the POO-313 change
  (`feat(POO-313): enter last-used space directly on relaunch`).
- `s5-revoked-session-kicked` **FAILS on a POO-314 regression**: commit
  `040cf1a68` gave `handleAdminRelogin` an optional `loginMessage`, but
  `OnboardingWizard.tsx` still wires `<AdminKickedStep onRelogin={onAdminRelogin!}/>`
  directly as the button's `onClick`, so the click event leaks into
  `loginMessage` and is rendered as the error text (React error #31) — the
  kicked → re-login transition breaks and the login form never renders.
  Owner fix is to wrap the call (`onRelogin={() => onAdminRelogin()}`); the
  scenario then passes end to end.
- `s2-logout-relogin-memory` passes here with the harness reporting
  `relaunch_gate_present` (it logs out from the gate's own logout entry — the
  same adminLogout RPC path — when the gate blocks the direct relaunch).

## Mechanics

- Driver: `apps/electron/scripts/electron-session-persistence-e2e.ts` — builds
  the renderer (same Vite build as `electron:build:renderer` through
  `e2e/credential-recovery/vite.config.ts`), esbuild-bundles
  `e2e/session-persistence/main.ts` + the production preload, runs the
  fixture, boots Electron per scenario/boot, prints PASS/FAIL.
- Harness: `e2e/session-persistence/main.ts` — one process per boot
  (`scenario`, `setup|assert` argv), drives the production UI via
  `webContents.executeJavaScript` like the other native harnesses, prints
  JSON progress events (`session_persistence_e2e`) and one
  `session_persistence_e2e_pass` per successful boot. For S7 the driver
  restarts the fixture when it sees the `offline_view_reached` event.
- Screenshots: set `POLO_AI_E2E_SCREENSHOT_DIR` for milestone and failure
  PNGs (`<scenario>-<boot>-<milestone>.png`).
