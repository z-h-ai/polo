/**
 * POO-286 U4: process-level port for the desktop-host executor of the
 * main-assistant host tools (`polo_image_generate`, `polo_image_batch`,
 * `polo_publish_airdrop`).
 *
 * The executor itself lives in the Electron main process (U5) and is installed
 * once per process, exactly like `setPublishTicketIssuer`
 * (`./publish-binding.ts`): the desktop default deployment hosts PiAgent and
 * the Electron main process in the SAME process, so a module-level setter is
 * the whole transport — no WS capability or IPC surface is added.
 *
 * Installing also flips the process-level visibility flag
 * (`setAssistantHostToolsAvailable`): only a host that actually owns an
 * executor exposes the three tools to the model, so CLI / remote / headless
 * surfaces keep their exact tool set (plan D1, HOST-REL-01).
 */

import type { AssistantHostToolExecutor } from '@polo-ai/shared/agent'
import { setAssistantHostToolsAvailable } from '@polo-ai/shared/agent'

let executor: AssistantHostToolExecutor | null = null

/**
 * Install (or remove) the desktop-host executor. `null` removes it and turns
 * tool visibility back off. Idempotent; safe to call again on reinstall.
 */
export function setAssistantHostToolExecutor(next: AssistantHostToolExecutor | null): void {
  executor = next
  setAssistantHostToolsAvailable(next !== null)
}

/** The installed executor, or null when this process is not a desktop host. */
export function getAssistantHostToolExecutor(): AssistantHostToolExecutor | null {
  return executor
}
