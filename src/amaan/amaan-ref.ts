/**
 * An Amaan video is stored in the existing `Session.videoUrl` column as `amaan:<uid>`, so no database
 * change is needed. Everything that reads `videoUrl` keeps working: "has a video" checks see a value,
 * lecture copies share it, and playback turns it into a one-time Amaan code (see LecturesService).
 */
export const AMAAN_PREFIX = 'amaan:';

/** Amaan video ids are UUIDs in their docs; accept any similar id, nothing that could be a URL or path. */
const UID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{5,63}$/;

export function isAmaanRef(value: string | null | undefined): boolean {
  return typeof value === 'string' && value.startsWith(AMAAN_PREFIX);
}

export function amaanUidFromRef(value: string | null | undefined): string | null {
  if (!value || !isAmaanRef(value)) return null;
  const uid = value.slice(AMAAN_PREFIX.length);
  return UID_RE.test(uid) ? uid : null;
}

/** Validates a uid typed or pasted by an admin; returns it trimmed, or null if it isn't a valid id. */
export function normalizeAmaanUid(input: unknown): string | null {
  if (typeof input !== 'string') return null;
  const uid = input.trim();
  return UID_RE.test(uid) ? uid : null;
}

export function toAmaanRef(uid: string): string {
  return `${AMAAN_PREFIX}${uid}`;
}

/**
 * Watermark id sent to Amaan with each playback code: the same 8-character viewer code the platform's own
 * on-screen watermark shows (see frontend lib/watermark viewerCode), so a leaked recording traces to the
 * student without exposing their name or email.
 */
export function amaanWatermarkId(userId: string): string {
  return userId.replace(/-/g, '').slice(0, 8).toUpperCase();
}
