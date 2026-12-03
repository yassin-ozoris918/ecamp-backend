import {
  BadRequestException,
  ConflictException,
  Logger,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { MIME_TYPES, UPLOAD_LIMITS } from '../common/config/upload.config';
import type { StorageService } from '../storage/storage.service';
import type { CloudflareService } from './cloudflare.service';
import type { PrismaService } from '../prisma/prisma.service';

/**
 * Shared steps of the direct video upload used by lecture sessions and help-center videos:
 *   init     → validate the file and get a one-time upload URL (Cloudflare Stream, or R2 when Stream is off)
 *   complete → check the file really arrived, then the caller saves the URL
 *   abort    → delete a Stream video whose upload was cancelled (only if nothing uses it)
 *
 * The browser asks for the resumable protocol with `protocol: 'tus'`. Older browsers that don't send it
 * keep getting the original single-request upload URL, so a cached old page keeps working.
 */

const logger = new Logger('VideoUpload');

/** The backend-buffered fallback (`upload-video`) holds the whole file in memory: keep it small. */
export const SERVER_FALLBACK_VIDEO_LIMIT = 200 * 1024 * 1024;

export interface VideoUploadInitBody {
  filename?: unknown;
  mimetype?: unknown;
  fileSize?: unknown;
  protocol?: unknown;
}

export function validateVideoInit(body: VideoUploadInitBody): {
  filename: string;
  mimetype: string;
  fileSize: number;
  wantsTus: boolean;
} {
  const { filename, mimetype, fileSize } = body ?? {};
  if (typeof filename !== 'string' || !filename.trim() || typeof mimetype !== 'string' || typeof fileSize !== 'number') {
    throw new BadRequestException('Filename, mimetype, and fileSize are required.');
  }
  if (!(MIME_TYPES.VIDEO as readonly string[]).includes(mimetype)) {
    throw new BadRequestException(
      `Unsupported MIME type: "${mimetype}". Accepted: ${MIME_TYPES.VIDEO.join(', ')}`,
    );
  }
  if (!Number.isInteger(fileSize) || fileSize <= 0) {
    throw new BadRequestException('fileSize must be a positive whole number of bytes.');
  }
  if (fileSize > UPLOAD_LIMITS.VIDEO) {
    throw new BadRequestException(`File size exceeds the limit of ${UPLOAD_LIMITS.VIDEO} bytes.`);
  }
  return {
    filename: filename.trim().slice(0, 255),
    mimetype,
    fileSize,
    wantsTus: body.protocol === 'tus',
  };
}

export async function initVideoUpload(
  cloudflare: CloudflareService | undefined,
  storage: StorageService,
  body: VideoUploadInitBody,
) {
  const { filename, mimetype, fileSize, wantsTus } = validateVideoInit(body);

  if (cloudflare?.isConfigured()) {
    if (wantsTus) {
      const { uploadUrl, objectKey, assetUrl, expiresAt } = await cloudflare.createTusUpload({
        fileSize,
        filename,
      });
      return {
        uploadUrl,
        objectKey,
        assetUrl,
        provider: 'CLOUDFLARE_STREAM',
        protocol: 'tus',
        expiresAt,
        expiresIn: 3600,
      };
    }
    const { uploadUrl, objectKey, assetUrl } = await cloudflare.createDirectUploadUrl({ filename });
    return { uploadUrl, objectKey, assetUrl, provider: 'CLOUDFLARE_STREAM', expiresIn: 3600 };
  }

  const { uploadUrl, objectKey, assetUrl } = await storage.generatePresignedUrl(
    'videos',
    filename,
    mimetype,
    fileSize,
  );
  return { uploadUrl, objectKey, assetUrl, provider: 'R2', expiresIn: 3600 };
}

/**
 * Confirms the uploaded file is in storage and returns the URL to save.
 * For Cloudflare Stream the URL is rebuilt from the video id, so the saved URL never depends on what
 * the browser sent.
 */
export async function verifyCompletedVideoUpload(
  cloudflare: CloudflareService | undefined,
  storage: StorageService,
  body: { objectKey?: unknown; assetUrl?: unknown },
): Promise<string> {
  const objectKey = typeof body?.objectKey === 'string' ? body.objectKey.trim() : '';
  const assetUrl = typeof body?.assetUrl === 'string' ? body.assetUrl.trim() : '';
  if (!objectKey || !assetUrl) {
    throw new BadRequestException('Object key and asset URL are required.');
  }

  const uid = cloudflare?.isConfigured() ? cloudflare.extractVideoUid(objectKey) : null;
  const isCloudflareStream =
    Boolean(cloudflare?.isConfigured()) &&
    (Boolean(uid) || assetUrl.includes('cloudflarestream.com'));

  if (isCloudflareStream) {
    let { state, errorReason } = await cloudflare!.getVideoState(objectKey);
    // Cloudflare may need a moment to register the last bytes: re-check briefly before answering.
    for (let i = 0; i < 3 && state === 'pendingupload'; i++) {
      await new Promise((r) => setTimeout(r, 1000));
      ({ state, errorReason } = await cloudflare!.getVideoState(objectKey));
    }
    if (state === 'missing') {
      throw new BadRequestException('File not found in storage. Upload may have failed.');
    }
    if (state === 'pendingupload') {
      // The last chunk may still be landing at Cloudflare; the browser retries this call.
      throw new ConflictException({
        message: 'The upload has not finished arriving at Cloudflare yet. Try again in a moment.',
        code: 'UPLOAD_NOT_FINISHED',
      });
    }
    if (state === 'error') {
      throw new BadRequestException({
        message: `Cloudflare could not process this video${errorReason ? `: ${errorReason}` : '.'}`,
        code: 'VIDEO_PROCESSING_FAILED',
      });
    }
    return uid ? cloudflare!.getEmbedUrl(uid) : assetUrl;
  }

  const exists = await storage.verifyR2Object(objectKey);
  if (!exists) {
    throw new BadRequestException('File not found in storage. Upload may have failed.');
  }
  return assetUrl;
}

/** True when the video URL (or Stream id) is still used by any session, course intro or help video. */
async function isStreamVideoReferenced(prisma: PrismaService, uid: string): Promise<boolean> {
  const like = `%${uid}%`;
  const rows = await prisma.$queryRaw<{ n: number }[]>(Prisma.sql`
    SELECT 1 AS n WHERE
         EXISTS (SELECT 1 FROM "Session" s WHERE s."videoUrl" ILIKE ${like})
      OR EXISTS (SELECT 1 FROM "Course" c WHERE c."introductoryVideoUrl" ILIKE ${like})
      OR EXISTS (SELECT 1 FROM "HelpVideo" h WHERE h."cloudflareId" ILIKE ${like})
  `);
  return rows.length > 0;
}

/**
 * Deletes a Stream video that no row uses any more (after a cancelled upload, a replaced video or a
 * deleted session). Copies of a lecture share the same video, so anything still referenced stays.
 * R2 / external URLs are left alone. Never throws: cleanup must not fail the user's action.
 */
export async function deleteStreamVideoIfUnused(
  prisma: PrismaService,
  cloudflare: CloudflareService | undefined,
  videoUrlOrUid: string | null | undefined,
): Promise<boolean> {
  try {
    if (!videoUrlOrUid || !cloudflare?.isConfigured()) return false;
    const isStream =
      /^[a-f0-9]{32}$/i.test(videoUrlOrUid.trim()) ||
      videoUrlOrUid.includes('cloudflarestream.com') ||
      videoUrlOrUid.includes('videodelivery.net');
    if (!isStream) return false;
    const uid = cloudflare.extractVideoUid(videoUrlOrUid);
    if (!uid) return false;
    if (await isStreamVideoReferenced(prisma, uid)) return false;
    await cloudflare.deleteVideo(uid);
    return true;
  } catch (error) {
    logger.error('Stream video cleanup failed', error as Error);
    return false;
  }
}
