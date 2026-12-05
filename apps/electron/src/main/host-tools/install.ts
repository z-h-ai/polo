/**
 * POO-286 U5: process-level installation of the desktop-host executor for the
 * main-assistant host tools.
 *
 * The Electron main process hosts both the App SDK surface and (in the desktop
 * default deployment) the PiAgent host, so a module-level setter
 * (`setAssistantHostToolExecutor`) is the whole transport — same shape as
 * `setPublishTicketIssuer`. Installing also flips the process-wide tool
 * visibility flag (`assistantHostToolsAvailable`), which is what makes the
 * three tools appear in the model's session tool set (plan D1). CLI, remote
 * and headless surfaces never call this, so their tool set is unchanged
 * (HOST-REL-01).
 */

import { setAssistantHostToolExecutor } from '@polo-ai/server-core/runtime/host-tools'
import { createAssistantHostToolExecutor } from './assistant-host-tool-executor'

let executor: ReturnType<typeof createAssistantHostToolExecutor> | undefined

/**
 * Install the executor. Constructed once per process and (re)installed on
 * every call, so repeated calls are no-ops that never create a second
 * executor, and an external uninstall can be undone by calling this again.
 */
export function installAssistantHostToolExecutor(): void {
  executor ??= createAssistantHostToolExecutor()
  setAssistantHostToolExecutor(executor)
}
