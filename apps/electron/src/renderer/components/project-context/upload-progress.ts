import * as React from 'react'

/**
 * POO-385 review F10 (PFR-62): the upload engine's `pc:uploadProgress`
 * events reach the UI. The main process streams ONE throttled tap per
 * upload (≥200 ms between pushes, keyed by the prepare-minted
 * `uploadToken`), so this subscription is cheap even under the batch's
 * 4-lane concurrency.
 *
 * `null` until the FIRST event for THIS token arrives — the row keeps its
 * plain 「正在上传」 semantics before that (never a fabricated 0%), and a
 * token without events (legacy shape, tiny file) simply never shows a
 * percent.
 */
export function useUploadProgressPercent(uploadToken: string | null | undefined): number | null {
  const [percent, setPercent] = React.useState<number | null>(null)
  React.useEffect(() => {
    setPercent(null)
    if (!uploadToken) return
    return window.electronAPI.onPcUploadProgress((event) => {
      if (event.uploadToken !== uploadToken) return
      if (!(event.totalBytes > 0)) return
      const ratio = Math.min(1, event.sentBytes / event.totalBytes)
      setPercent(Math.floor(ratio * 100))
    })
  }, [uploadToken])
  return percent
}
