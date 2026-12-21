/**
 * POO-450 (U13): the Worker entry for the >256KB three-way merge — one
 * message in ({ kind, base, mine, theirs }), one message out ({ id, result }).
 * The algorithm is the shared pure function; nothing else runs here.
 */

// POO-450 (U14 收口): subpath import — the utils BARREL drags node:fs
// (files.ts / workspace.ts) into this renderer Worker chunk, which breaks
// `vite build` ("readFileSync" is not exported by __vite-browser-external).
// The merge module itself is pure; the subpath keeps the barrel out.
import { mergeThreeWay } from '@polo-ai/shared/utils/merge-three-way'

interface MergeRequest {
  kind: 'merge-three-way'
  id?: number
  base: string
  mine: string
  theirs: string
}

self.onmessage = (event: MessageEvent<MergeRequest>) => {
  const request = event.data
  if (request?.kind !== 'merge-three-way') return
  const result = mergeThreeWay(request.base, request.mine, request.theirs)
  ;(self as unknown as Worker).postMessage({ id: request.id ?? 0, result })
}
