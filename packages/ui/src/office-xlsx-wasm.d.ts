// POO-304 (D8): the react-xlsx wasm, imported with Vite's ?url suffix —
// mirrors the pdfjs worker precedent (pdfjs-worker.d.ts) and the renderer's
// vite-env.d.ts. The runtime fetches this URL and hands the bytes to
// `setWasmSource` (see components/office/OfficeXlsxContent.tsx).
declare module '@extend-ai/react-xlsx/duke_sheets_wasm_bg.wasm?url' {
  const wasmSrc: string
  export default wasmSrc
}
