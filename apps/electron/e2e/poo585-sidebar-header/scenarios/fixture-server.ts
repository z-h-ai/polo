/**
 * The fixture http server face (poo265 discipline: a tiny structural type so
 * scenarios never depend on Electron types for the server).
 */
export interface FixtureServer {
  port: number
  url: (path: string) => string
  hits: (path?: string) => number
  counts: () => Record<string, number>
  reset: () => void
}
