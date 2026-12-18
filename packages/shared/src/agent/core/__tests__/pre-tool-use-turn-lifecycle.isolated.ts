/**
 * POO-425 review r3 (lifecycle, 中风险缺口): the 「允许一次」 turn memory
 * through a REAL PiAgent driving REAL `chat()` turns — not a private-method
 * simulation.
 *
 * Pinned here:
 * - turn 1 (human, attended): one card, answered 允许一次 → the SAME turn's
 *   second identical read passes without a second card;
 * - an `source='internal'` continuation turn (attended) of the same agent
 *   MUST ask again — internal turns read no residual 允许一次 (r3 裁决:
 *   BaseAgent passes `turnRememberedFolders` only on human-authored turns);
 * - the next HUMAN turn asks again as well — the allowance died with the
 *   previous human turn;
 * - internal (non-human) continuation turns of an UNATTENDED session read no
 *   memory at all (the prompt is denied upstream, rule 12).
 *
 * Harness shape follows the r3 review probes (/tmp/poo425-review-probe/):
 * real PiAgent, real `chat()`, with only the SDK turn body (`chatImpl`)
 * stubbed so the body can issue tool calls through the real
 * `handlePreToolUseRequest` path.
 */
import { describe, it, expect, afterAll } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { homedir } from 'node:os';

// POO-425 U6: bind the persistent remembered-grants store to a TEMP config
// dir BEFORE any module under test loads — the store singleton captures
// CONFIG_DIR at import time.
const TEMP_CONFIG_DIR = mkdtempSync(join(tmpdir(), 'poo425-lifecycle-config-'));
process.env.POLO_AI_CONFIG_DIR = TEMP_CONFIG_DIR;
afterAll(() => rmSync(TEMP_CONFIG_DIR, { recursive: true, force: true }));

const { initializeModeState, cleanupModeState } = await import('../../mode-manager.ts');
const { ensureConfigDir } = await import('../../../config/storage.ts');
ensureConfigDir();
const { PiAgent } = await import('../../pi-agent.ts');

const SESSION_ID = 'poo425-turn-lifecycle';
const WECHAT_CONTAINER = `${homedir()}/Library/Containers/com.tencent.xinWeChat`;
const READ_INPUT = { file_path: `${WECHAT_CONTAINER}/Documents/报价表.txt` };

/**
 * Structural view of the REAL PiAgent surface this test drives. The class
 * type is not intersected here: `send` / `respondToPermission` / `chatImpl`
 * are private on the class and the intersection would collapse to `never`.
 */
interface LifecycleAgent {
  chat: (message: string) => AsyncGenerator<unknown>;
  handlePreToolUseRequest: (req: { requestId: string; toolName: string; input: Record<string, unknown> }) => Promise<void>;
  setCurrentTurnInvocationSource: (source: 'desktop' | 'internal' | 'messaging' | 'automation') => void;
  chatImpl: (message: string) => AsyncGenerator<unknown>;
  turnRememberedFolders: string[];
  allowLocalFolderAsking: boolean;
  onPermissionRequest: ((request: { requestId: string }) => void) | null;
  send: (msg: Record<string, unknown>) => void;
  respondToPermission: (requestId: string, allowed: boolean, alwaysAllow?: boolean, options?: { persistent?: boolean }) => void;
  permissionManager: { isFolderRemembered: (key: string) => boolean };
  destroy: () => void;
}

describe('POO-425 review r3: 「允许一次」 lifecycle across REAL chat() turns', () => {
  it('allow-once covers the rest of turn 1, attended internal turns re-ask, the next human turn re-asks, unattended internals read nothing', async () => {
    const agent = new PiAgent({
      provider: 'pi',
      workspace: { id: 'ws-lifecycle', name: 'Lifecycle', rootPath: '/tmp/poo425-lifecycle-ws' } as never,
      session: {
        id: SESSION_ID,
        workspaceRootPath: '/tmp/poo425-lifecycle-ws',
        createdAt: Date.now(),
        lastUsedAt: Date.now(),
      } as never,
      isHeadless: true,
    }) as unknown as LifecycleAgent;
    initializeModeState(SESSION_ID, 'ask');
    try {
      const requests: Array<{ requestId: string }> = [];
      agent.onPermissionRequest = (request: { requestId: string }) => {
        requests.push({ requestId: request.requestId });
        // 每张卡都点「允许一次」。
        agent.respondToPermission(request.requestId, true, false);
      };
      const sent: Array<Record<string, unknown>> = [];
      agent.send = (msg) => sent.push(msg);

      let callCount = 0;
      const readOnce = async (): Promise<'allow' | 'block' | 'other'> => {
        await agent.handlePreToolUseRequest({ requestId: `lifecycle-${++callCount}`, toolName: 'Read', input: READ_INPUT });
        const last = sent.at(-1) as { type?: string; action?: string } | undefined;
        if (!last || last.type !== 'pre_tool_use_response') return 'other';
        return last.action === 'allow' ? 'allow' : last.action === 'block' ? 'block' : 'other';
      };
      const cardsSince = (before: number): number => requests.length - before;

      const runTurn = async (label: string, source: 'desktop' | 'internal', attended: boolean, body: () => Promise<void>): Promise<void> => {
        agent.setCurrentTurnInvocationSource(source);
        agent.allowLocalFolderAsking = attended;
        agent.chatImpl = async function* () {
          await body();
        };
        for await (const event of agent.chat(`lifecycle ${label}`)) {
          void event;
        }
      };

      // ---- Turn 1 (human, attended): card → 允许一次 → same-turn re-read passes.
      await runTurn('turn1', 'desktop', true, async () => {
        const before = requests.length;
        expect(await readOnce()).toBe('allow');
        expect(cardsSince(before)).toBe(1);
        // 同一轮第二次读：不出第二张卡。
        expect(await readOnce()).toBe('allow');
        expect(cardsSince(before)).toBe(1);
      });

      // ---- Internal continuation turn (attended, non-human): the residual
      // 允许一次 from turn 1 must NOT carry over — the guard asks again
      // (r3 裁决: human-authored turns only pass turn memory).
      await runTurn('turn1-internal', 'internal', true, async () => {
        const before = requests.length;
        expect(await readOnce()).toBe('allow');
        expect(cardsSince(before)).toBe(1);
      });

      // ---- Turn 2 (human, REAL chat() turn boundary): the same read asks again.
      await runTurn('turn2', 'desktop', true, async () => {
        const before = requests.length;
        expect(await readOnce()).toBe('allow');
        expect(cardsSince(before)).toBe(1);
      });

      // ---- Internal continuation (non-human), unattended: no memory is read,
      // the prompt is denied upstream without a card.
      await runTurn('turn3-internal', 'internal', false, async () => {
        const before = requests.length;
        expect(await readOnce()).toBe('block');
        expect(cardsSince(before)).toBe(0);
      });

      // ---- Turn 4 (human again): the card is back.
      await runTurn('turn4', 'desktop', true, async () => {
        const before = requests.length;
        expect(await readOnce()).toBe('allow');
        expect(cardsSince(before)).toBe(1);
      });

      // 允许一次 never persists: not the session folder memory, not the store.
      const pm = (agent as unknown as { permissionManager: { isFolderRemembered: (key: string) => boolean } }).permissionManager;
      expect(pm.isFolderRemembered(WECHAT_CONTAINER)).toBe(false);
    } finally {
      agent.destroy();
      cleanupModeState(SESSION_ID);
    }
  });
});
