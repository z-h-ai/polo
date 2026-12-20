/**
 * POO-300: main↔preload channels for the Finder reveal / open-with-default
 * shell capabilities. Shared so the main handler and the preload controller
 * cannot drift. Why they exist: see src/main/shell-bridge.ts
 * (electron/electron#38540).
 *
 * POO-422 (rule 03): these constants moved out of `./types.ts` into this
 * zod-free leaf so the preload can import them without evaluating types.ts'
 * re-exports (the protocol barrel drags the whole contract schema chain in).
 * `types.ts` re-exports them, so every existing import path keeps working
 * with the same values and the same module instance.
 */

export const SHELL_SHOW_ITEM_IN_FOLDER_CHANNEL = '__shell:showItemInFolder'
export const SHELL_OPEN_PATH_CHANNEL = '__shell:openPath'
