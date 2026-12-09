/// <reference types="vite/client" />

// Image imports
declare module "*.png" {
  const src: string
  export default src
}

declare module "*.jpg" {
  const src: string
  export default src
}

declare module "*.jpeg" {
  const src: string
  export default src
}

declare module "*.svg" {
  const src: string
  export default src
}

// PDF imports (used with ?url suffix for react-pdf)
declare module "*.pdf?url" {
  const src: string
  export default src
}

// POO-304 (D8): the react-xlsx wasm, imported with Vite's ?url suffix so the
// ONE emitted asset is the only copy (no hand copy — see D8's rejected
// alternatives). packages/ui/src/office-xlsx-wasm.d.ts pins the same import
// for the component that consumes it.
declare module "*.wasm?url" {
  const src: string
  export default src
}
