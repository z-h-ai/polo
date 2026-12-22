/**
 * POO-450 review follow-up (user-reported PDF flicker, fixed in POO-449):
 * viewer load effects list their loader in the dependency array, so an INLINE
 * arrow at the call site gives a NEW identity per parent render — the bytes
 * are cleared and re-read and the preview visibly flashes/reloads. These
 * module-level loaders have a NEVER-CHANGING identity; `window.electronAPI`
 * is read at CALL time. Every electron-renderer viewer call site funnels
 * through here (FileTabContent, ProjectFileViewer).
 */
export const loadPdfDataViaApi = (loadPath: string) => window.electronAPI.readFileBinary(loadPath)
