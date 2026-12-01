/**
 * One-click feedback package (POO-222 K3 · POO-226).
 *
 * - `report-contract.ts`: wire contract of `POST /api/support/reports`,
 *   redaction of every outbound text, attachment assembly and size ceilings.
 * - `report-client.ts` (`@polo-ai/shared/support/report-client`): never-throwing
 *   submission with the anonymous fallback. Main process only — it builds on
 *   `AdminClient`, and re-exporting it here pulled the admin client and its
 *   Node-only dependencies (koffi via the credential store) into the renderer
 *   bundle. The renderer imports this entry for the preview list; the
 *   submission itself runs in the main process, which owns the token.
 */
export * from './report-contract.ts';
