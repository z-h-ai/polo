/**
 * POO-487 — self-identity client contract (polo-admin POL-401 §2).
 *
 * The `/api/me/profile` + `/api/me/avatar` +
 * `/api/me/enterprise-memberships/{enterpriseId}/name` trio: the desktop's
 * only self-service identity surface. Contract pinned jointly with the
 * server card — shape changes must land on both sides in the same batch.
 *
 * Ground rules:
 * - The desktop edits ONLY its own identity; every call derives the subject
 *   from the authenticated session (no userId on the wire).
 * - Name validation mirrors the create-enterprise ownerName rule: trim, then
 *   1–64 characters. The SERVER is the authority; the client validates first
 *   only to fail fast with friendly copy.
 * - Old servers predate these routes (404) and the `avatarUrl` /
 *   `phoneMasked` fields: field-level reads stay null-tolerant, and callers
 *   treat a route-level miss as "identity editing unavailable", never as a
 *   hard failure of login.
 * - `avatarUrl` semantics: a PATH-style URL
 *   (`/api/avatars/<userId>?v=<content sha>`) or null — resolved through the
 *   session bearer via the server-core wrapper, never a direct <img src>.
 */
import { z } from 'zod';
import { AdminError } from './types.ts';

/** Raised when a response does not match the pinned contract. */
export class MeProfileInvalidResponseError extends AdminError {
  constructor() {
    super('Admin response is invalid', 'SERVER_ERROR');
  }
}

/** trim-then-1–64, the same rule the create-enterprise ownerName enforces. */
export function validateSelfDisplayName(value: string): { ok: true; name: string } | { ok: false; reason: 'blank' | 'too_long' } {
  const trimmed = value.trim();
  if (trimmed.length === 0) return { ok: false, reason: 'blank' };
  if (trimmed.length > 64) return { ok: false, reason: 'too_long' };
  return { ok: true, name: trimmed };
}

// ---------------------------------------------------------------------------
// GET / PATCH /api/me/profile
// ---------------------------------------------------------------------------

const MeProfileSpaceSchema = z.object({
  enterpriseId: z.string().min(1),
  enterpriseName: z.string().min(1),
  name: z.string().nullable(),
});

export const MeProfileResponseSchema = z.object({
  displayName: z.string().nullable(),
  avatarUrl: z.string().nullable().catch(null),
  phoneMasked: z.string().nullable().catch(null),
  spaces: z.array(MeProfileSpaceSchema),
});

export type MeProfileSpace = z.infer<typeof MeProfileSpaceSchema>;

export interface MeProfile {
  displayName: string | null;
  avatarUrl: string | null;
  phoneMasked: string | null;
  spaces: MeProfileSpace[];
}

export function parseMeProfileResponse(data: unknown): MeProfile {
  const parsed = MeProfileResponseSchema.safeParse(data);
  if (!parsed.success) throw new MeProfileInvalidResponseError();
  return parsed.data;
}

// ---------------------------------------------------------------------------
// Avatar image read — avatarUrl is a PATH-style URL
// (`/api/avatars/<userId>?v=<content sha>`), resolved with the SESSION bearer
// (the desktop never has the server's cookie), so it can never ride an
// <img src> directly. The client fetches the bytes through the server-core
// wrapper and renders a local object URL. `?v=` is the cache sentinel
// (content-addressed; the server answers ETag/304).
// ---------------------------------------------------------------------------

/** Safety bound for one avatar image response (server crops to 256×256). */
export const AVATAR_IMAGE_MAX_BYTES = 4 * 1024 * 1024;

/**
 * Path validator: ONLY same-origin /api/avatars/ paths may be fetched —
 * never an absolute URL, never another prefix.
 */
export function isAvatarImagePath(path: string | null | undefined): path is string {
  if (typeof path !== 'string' || path.length === 0 || path.length > 512) return false;
  return /^\/api\/avatars\/[A-Za-z0-9_-]+(?:\?v=[A-Za-z0-9]+)?$/.test(path);
}

/** Magic-byte signature check for the accepted formats (fails closed). */
export function hasAvatarImageSignature(bytes: Uint8Array, mime: string | null): boolean {
  if (mime && !AVATAR_ALLOWED_MIME_TYPES.includes(mime.toLowerCase().split(';')[0] as AvatarMimeType)) return false;
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return true; // JPEG
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return true; // PNG
  if (bytes.length >= 12
    && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46
    && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) return true; // WEBP (RIFF....WEBP)
  return false;
}

// ---------------------------------------------------------------------------
// PUT / DELETE /api/me/avatar
// ---------------------------------------------------------------------------

export const AvatarMutationResponseSchema = z.object({
  avatarUrl: z.string().nullable(),
});

export type AvatarMutationResponse = z.infer<typeof AvatarMutationResponseSchema>;

export function parseAvatarMutationResponse(data: unknown): AvatarMutationResponse {
  const parsed = AvatarMutationResponseSchema.safeParse(data);
  if (!parsed.success) throw new MeProfileInvalidResponseError();
  return parsed.data;
}

/**
 * The avatar upload's request envelope (deployed POL-401 route, mirroring
 * POL-210): JSON `{contentType, contentBase64}` — base64 of the EXACT file
 * bytes, no data: URL prefix. Chunked string assembly keeps `btoa` off the
 * call-stack limit for 2MB payloads; `btoa` is a global in every runtime the
 * AdminClient runs in (Electron main/renderer, Node ≥16, Bun).
 */
export function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    binary += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
  }
  return btoa(binary);
}

/**
 * PATCH /api/me/enterprise-memberships/{enterpriseId}/name — the deployed
 * route answers the NARROW renamed row `{enterpriseId, name}` (its own
 * select), NOT a MeProfile projection. Pinned separately so the client's
 * rename call can parse the real wire answer and refetch the projection.
 */
export const MembershipNameMutationResponseSchema = z.object({
  enterpriseId: z.string().min(1),
  name: z.string(),
});

export type MembershipNameMutationResponse = z.infer<typeof MembershipNameMutationResponseSchema>;

export function parseMembershipNameMutationResponse(data: unknown): MembershipNameMutationResponse {
  const parsed = MembershipNameMutationResponseSchema.safeParse(data);
  if (!parsed.success) throw new MeProfileInvalidResponseError();
  return parsed.data;
}

/** jpeg/png/webp ≤ 2MB — the server's acceptance envelope, checked
 * client-side only to fail fast with friendly copy (the server re-checks). */
export const AVATAR_MAX_BYTES = 2 * 1024 * 1024;
export const AVATAR_ALLOWED_MIME_TYPES = ['image/jpeg', 'image/png', 'image/webp'] as const;
export type AvatarMimeType = (typeof AVATAR_ALLOWED_MIME_TYPES)[number];

export function resolveAvatarMimeType(mime: string | null | undefined): AvatarMimeType | null {
  const normalized = (mime ?? '').toLowerCase().split(';')[0]?.trim() ?? '';
  return (AVATAR_ALLOWED_MIME_TYPES as readonly string[]).includes(normalized)
    ? (normalized as AvatarMimeType)
    : null;
}

// ---------------------------------------------------------------------------
// PATCH /api/me/enterprise-memberships/{enterpriseId}/name
// ---------------------------------------------------------------------------

export function validateEnterpriseMembershipName(value: string): { ok: true; name: string } | { ok: false; reason: 'blank' | 'too_long' } {
  return validateSelfDisplayName(value);
}
