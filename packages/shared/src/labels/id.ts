/**
 * Label ID Generation
 *
 * Derives a stable, format-valid label id from a label name:
 * - English-ish names keep the legacy slug rule (lowercase [a-z0-9-]) —
 *   byte-for-byte identical to the old generateLabelSlug.
 * - Names that produce an empty slug (e.g. Chinese) fall back to
 *   `u-` + 16 hex chars derived from a double FNV-1a pass over the name's
 *   UTF-8 bytes (forward + reversed, different bases), so distinct
 *   non-ASCII names get distinct, deterministic ids.
 *
 * POO-510: the ids produced here are PERSISTED in labels/config.json and in
 * session headers — the algorithm must never change once shipped, or every
 * existing workspace's label ids would silently stop matching. The golden
 * vectors in __tests__/id.test.ts pin the exact output.
 */

/**
 * Derive the base id for a label name.
 * Returns the legacy slug when non-empty; otherwise the `u-` hash form.
 */
export function deriveLabelIdBase(name: string): string {
  // NFC-normalize FIRST so composed (é) and decomposed (e + U+0301) spellings
  // of the same name take the same path and get the SAME id. For every
  // pure-ASCII (English) name normalization is the identity, so the legacy
  // slug rule below is byte-for-byte unchanged for them.
  const normalized = name.normalize('NFC').trim().toLowerCase();
  const slug = normalized
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .substring(0, 30);
  if (slug !== '') return slug;

  // Non-slug name (e.g. Chinese): two FNV-1a 32-bit passes over the UTF-8
  // bytes of the normalized name — one forward (h1), one reversed (h2)
  // with a different base — so short names still spread across all 64 bits.
  // Pure JS on purpose: TextEncoder/Math.imul are globals in every runtime
  // this package runs in (Electron main, standalone server, tests), and no
  // new dependency may be introduced here.
  const bytes = new TextEncoder().encode(normalized);

  let h1 = 0x811c9dc5;
  for (let i = 0; i < bytes.length; i++) {
    h1 ^= bytes[i]!;
    h1 = Math.imul(h1, 0x01000193) >>> 0;
  }
  let h2 = (0x811c9dc5 ^ 0xa3c9a135) >>> 0;
  for (let i = bytes.length - 1; i >= 0; i--) {
    h2 ^= bytes[i]!;
    h2 = Math.imul(h2, 0x01000193) >>> 0;
  }
  return 'u-' + h1.toString(16).padStart(8, '0') + h2.toString(16).padStart(8, '0');
}

/**
 * Generate a unique label id for `name`, avoiding every id in `existingIds`.
 * Uniqueness loop matches the legacy createLabel behavior: `-2`, `-3`, …
 * appended to the SAME base each round.
 * @throws Error when the name is empty/whitespace.
 */
export function generateLabelId(name: string, existingIds: Set<string>): string {
  if (name.trim() === '') {
    throw new Error('Label name cannot be empty');
  }
  const base = deriveLabelIdBase(name);
  let id = base;
  let suffix = 2;
  while (existingIds.has(id)) {
    id = `${base}-${suffix}`;
    suffix++;
  }
  return id;
}
