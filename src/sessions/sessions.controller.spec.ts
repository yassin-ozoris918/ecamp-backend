import { Test, TestingModule } from '@nestjs/testing';
import { SessionsController } from './sessions.controller';
import { SessionsService } from './sessions.service';
import { StorageService } from '../storage/storage.service';
import { CloudflareService } from '../cloudflare/cloudflare.service';
import { BadRequestException, ConflictException } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { AmaanService } from '../amaan/amaan.service';

describe('SessionsController', () => {
  let controller: SessionsController;
  let mockSessionsService: any;
  let mockStorageService: any;
  let mockCloudflareService: any;
  let mockPrisma: any;
  let mockAmaan: any;

  beforeEach(async () => {
    mockSessionsService = {
      verifySessionOwnershipById: jest.fn(),
      updateVideoUrl: jest.fn(),
      findOne: jest.fn().mockResolvedValue({ id: 'session-1', videoUrl: null }),
      remove: jest.fn(),
    };
    // Stream-cleanup reference check: by default nothing else uses the video.
    mockPrisma = { $queryRaw: jest.fn().mockResolvedValue([]) };
    mockAmaan = { isConfigured: jest.fn().mockReturnValue(true), findVideo: jest.fn() };

    mockStorageService = {
      generatePresignedUrl: jest.fn(),
      verifyR2Object: jest.fn(),
    };

    mockCloudflareService = {
      isConfigured: jest.fn().mockReturnValue(false),
      createDirectUploadUrl: jest.fn(),
      verifyVideoExists: jest.fn(),
      getVideoState: jest.fn().mockResolvedValue({ state: 'ready' }),
      createTusUpload: jest.fn(),
      deleteVideo: jest.fn(),
      getEmbedUrl: jest.fn((uid: string) => `https://customer-123.cloudflarestream.com/${uid}/iframe`),
      extractVideoUid: jest.fn((v: string) => (/^[a-f0-9]{32}$/i.test(v) ? v : (v.match(/\/([a-f0-9]{32})\//)?.[1] ?? null))),
    };

    const module: TestingModule = await Test.createTestingModule({
      controllers: [SessionsController],
      providers: [
        { provide: SessionsService, useValue: mockSessionsService },
        { provide: StorageService, useValue: mockStorageService },
        { provide: CloudflareService, useValue: mockCloudflareService },
        { provide: PrismaService, useValue: mockPrisma },
        { provide: AmaanService, useValue: mockAmaan },
      ],
    }).compile();

    controller = module.get<SessionsController>(SessionsController);
  });

  describe('initUpload', () => {
    it('should generate a Cloudflare Stream direct upload URL when Cloudflare Stream is configured', async () => {
      const mockReq = { user: { sub: 'inst-1', role: 'INSTRUCTOR' } };
      mockCloudflareService.isConfigured.mockReturnValue(true);
      mockCloudflareService.createDirectUploadUrl.mockResolvedValue({
        uploadUrl: 'https://upload.videodelivery.net/direct-upload-token',
        objectKey: 'a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4',
        assetUrl: 'https://customer-123.cloudflarestream.com/a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4/iframe',
      });

      const res = await controller.initUpload(
        'session-1',
        { filename: 'lecture.mp4', mimetype: 'video/mp4', fileSize: 1024 },
        mockReq as any,
      );

      expect(mockSessionsService.verifySessionOwnershipById).toHaveBeenCalledWith('session-1', 'inst-1', 'INSTRUCTOR');
      expect(mockCloudflareService.createDirectUploadUrl).toHaveBeenCalledWith({ filename: 'lecture.mp4' });
      expect(res.provider).toBe('CLOUDFLARE_STREAM');
      expect(res.uploadUrl).toBe('https://upload.videodelivery.net/direct-upload-token');
      expect(res.objectKey).toBe('a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4');
    });

    it('should generate a presigned R2 URL when Cloudflare Stream is not configured', async () => {
      const mockReq = { user: { sub: 'inst-1', role: 'INSTRUCTOR' } };
      mockStorageService.generatePresignedUrl.mockResolvedValue({
        uploadUrl: 'http://r2/presigned',
        objectKey: 'videos/123.mp4',
        assetUrl: 'http://r2-public/videos/123.mp4',
      });

      const res = await controller.initUpload('session-1', { filename: 'test.mp4', mimetype: 'video/mp4', fileSize: 1024 }, mockReq as any);
      
      expect(mockSessionsService.verifySessionOwnershipById).toHaveBeenCalledWith('session-1', 'inst-1', 'INSTRUCTOR');
      expect(mockStorageService.generatePresignedUrl).toHaveBeenCalledWith('videos', 'test.mp4', 'video/mp4', 1024);
      expect(res.uploadUrl).toBe('http://r2/presigned');
      expect(res.objectKey).toBe('videos/123.mp4');
    });

    it('should reject if filename, mimetype, or fileSize is missing', async () => {
      const mockReq = { user: { sub: 'inst-1', role: 'INSTRUCTOR' } };
      await expect(controller.initUpload('session-1', { filename: '', mimetype: 'video/mp4', fileSize: 1024 }, mockReq as any))
        .rejects.toThrow(BadRequestException);
      await expect(controller.initUpload('session-1', { filename: 'test.mp4', mimetype: 'video/mp4', fileSize: undefined as any }, mockReq as any))
        .rejects.toThrow(BadRequestException);
    });
  });

  describe('completeUpload', () => {
    it('should finalize if Cloudflare Stream video exists', async () => {
      const mockReq = { user: { sub: 'inst-1', role: 'INSTRUCTOR' } };
      const uid = 'a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4';
      const embedUrl = `https://customer-123.cloudflarestream.com/${uid}/iframe`;
      mockCloudflareService.isConfigured.mockReturnValue(true);
      mockCloudflareService.getVideoState.mockResolvedValue({ state: 'queued' });
      mockSessionsService.updateVideoUrl.mockResolvedValue({ id: 'session-1', videoUrl: embedUrl });

      const res = await controller.completeUpload(
        'session-1',
        { objectKey: uid, assetUrl: embedUrl },
        mockReq as any,
      );

      expect(mockCloudflareService.getVideoState).toHaveBeenCalledWith(uid);
      expect(mockSessionsService.updateVideoUrl).toHaveBeenCalledWith('session-1', embedUrl, 'inst-1', 'INSTRUCTOR');
      expect(res.session.videoUrl).toBe(embedUrl);
    });

    it('should finalize if R2 object exists', async () => {
      const mockReq = { user: { sub: 'inst-1', role: 'INSTRUCTOR' } };
      mockStorageService.verifyR2Object.mockResolvedValue(true);
      mockSessionsService.updateVideoUrl.mockResolvedValue({ id: 'session-1', videoUrl: 'http://r2-public/videos/123.mp4' });

      const res = await controller.completeUpload('session-1', { objectKey: 'videos/123.mp4', assetUrl: 'http://r2-public/videos/123.mp4' }, mockReq as any);

      expect(mockStorageService.verifyR2Object).toHaveBeenCalledWith('videos/123.mp4');
      expect(mockSessionsService.updateVideoUrl).toHaveBeenCalledWith('session-1', 'http://r2-public/videos/123.mp4', 'inst-1', 'INSTRUCTOR');
      expect(res.session.videoUrl).toBe('http://r2-public/videos/123.mp4');
    });

    it('should reject if R2 object does not exist', async () => {
      const mockReq = { user: { sub: 'inst-1', role: 'INSTRUCTOR' } };
      mockStorageService.verifyR2Object.mockResolvedValue(false);

      await expect(controller.completeUpload('session-1', { objectKey: 'videos/123.mp4', assetUrl: 'http://r2-public/videos/123.mp4' }, mockReq as any))
        .rejects.toThrow(BadRequestException);
      
      expect(mockSessionsService.updateVideoUrl).not.toHaveBeenCalled();
    });
  });
  describe('resumable (tus) uploads and cleanup', () => {
    const mockReq = { user: { sub: 'admin-1', role: 'ADMIN' } };
    const uid = 'a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4';
    const embedUrl = `https://customer-123.cloudflarestream.com/${uid}/iframe`;

    beforeEach(() => mockCloudflareService.isConfigured.mockReturnValue(true));

    it('creates a tus upload only when the browser asks for it', async () => {
      mockCloudflareService.createTusUpload.mockResolvedValue({
        uploadUrl: `https://upload.cloudflarestream.com/tus/${uid}?tusv2=true`,
        objectKey: uid,
        assetUrl: embedUrl,
        expiresAt: '2026-12-02T10:00:00Z',
      });
      const res: any = await controller.initUpload(
        'session-1',
        { filename: 'big.mp4', mimetype: 'video/mp4', fileSize: 3 * 1024 ** 3, protocol: 'tus' },
        mockReq as any,
      );
      expect(mockCloudflareService.createTusUpload).toHaveBeenCalledWith({ fileSize: 3 * 1024 ** 3, filename: 'big.mp4' });
      expect(mockCloudflareService.createDirectUploadUrl).not.toHaveBeenCalled();
      expect(res.protocol).toBe('tus');
      expect(res.objectKey).toBe(uid);
    });

    it('rejects a zero, negative or fractional size and an unknown type before calling Cloudflare', async () => {
      for (const fileSize of [0, -5, 1.5]) {
        await expect(
          controller.initUpload('session-1', { filename: 'a.mp4', mimetype: 'video/mp4', fileSize, protocol: 'tus' }, mockReq as any),
        ).rejects.toThrow(BadRequestException);
      }
      await expect(
        controller.initUpload('session-1', { filename: 'a.exe', mimetype: 'application/x-msdownload', fileSize: 10 }, mockReq as any),
      ).rejects.toThrow(BadRequestException);
      expect(mockCloudflareService.createTusUpload).not.toHaveBeenCalled();
      expect(mockSessionsService.verifySessionOwnershipById).not.toHaveBeenCalled();
    });

    it('answers 409 while Cloudflare still waits for the last bytes, and saves nothing', async () => {
      jest.useFakeTimers();
      mockCloudflareService.getVideoState.mockResolvedValue({ state: 'pendingupload' });
      const p = controller.completeUpload('session-1', { objectKey: uid, assetUrl: embedUrl }, mockReq as any);
      const assertion = expect(p).rejects.toThrow(ConflictException);
      await jest.advanceTimersByTimeAsync(5000);
      await assertion;
      jest.useRealTimers();
      expect(mockSessionsService.updateVideoUrl).not.toHaveBeenCalled();
    });

    it('reports a Cloudflare processing error instead of saving a broken video', async () => {
      mockCloudflareService.getVideoState.mockResolvedValue({ state: 'error', errorReason: 'Unsupported codec' });
      await expect(
        controller.completeUpload('session-1', { objectKey: uid, assetUrl: embedUrl }, mockReq as any),
      ).rejects.toThrow(/Unsupported codec/);
      expect(mockSessionsService.updateVideoUrl).not.toHaveBeenCalled();
    });

    it('saves the URL built from the video id, not the one the browser sent', async () => {
      mockSessionsService.updateVideoUrl.mockResolvedValue({ id: 'session-1', videoUrl: embedUrl });
      await controller.completeUpload('session-1', { objectKey: uid, assetUrl: 'https://evil.example/x' }, mockReq as any);
      expect(mockSessionsService.updateVideoUrl).toHaveBeenCalledWith('session-1', embedUrl, 'admin-1', 'ADMIN');
    });

    it('deletes the replaced Stream video when nothing else uses it', async () => {
      const oldUid = 'ffffffffffffffffffffffffffffffff';
      mockSessionsService.findOne.mockResolvedValue({ id: 'session-1', videoUrl: `https://customer-123.cloudflarestream.com/${oldUid}/iframe` });
      mockSessionsService.updateVideoUrl.mockResolvedValue({ id: 'session-1', videoUrl: embedUrl });
      await controller.completeUpload('session-1', { objectKey: uid, assetUrl: embedUrl }, mockReq as any);
      expect(mockCloudflareService.deleteVideo).toHaveBeenCalledWith(oldUid);
    });

    it('keeps the replaced video when a lecture copy still uses it', async () => {
      const oldUid = 'ffffffffffffffffffffffffffffffff';
      mockSessionsService.findOne.mockResolvedValue({ id: 'session-1', videoUrl: `https://customer-123.cloudflarestream.com/${oldUid}/iframe` });
      mockSessionsService.updateVideoUrl.mockResolvedValue({ id: 'session-1', videoUrl: embedUrl });
      mockPrisma.$queryRaw.mockResolvedValue([{ n: 1 }]);
      await controller.completeUpload('session-1', { objectKey: uid, assetUrl: embedUrl }, mockReq as any);
      expect(mockCloudflareService.deleteVideo).not.toHaveBeenCalled();
    });

    it('does not delete anything when the same video is completed twice (a retried request)', async () => {
      mockSessionsService.findOne.mockResolvedValue({ id: 'session-1', videoUrl: embedUrl });
      mockSessionsService.updateVideoUrl.mockResolvedValue({ id: 'session-1', videoUrl: embedUrl });
      await controller.completeUpload('session-1', { objectKey: uid, assetUrl: embedUrl }, mockReq as any);
      expect(mockCloudflareService.deleteVideo).not.toHaveBeenCalled();
    });

    it('abort deletes the unfinished Stream video only if nothing uses it', async () => {
      expect(await controller.abortUpload('session-1', { objectKey: uid }, mockReq as any)).toEqual({ deleted: true });
      expect(mockCloudflareService.deleteVideo).toHaveBeenCalledWith(uid);
      mockCloudflareService.deleteVideo.mockClear();
      mockPrisma.$queryRaw.mockResolvedValue([{ n: 1 }]);
      expect(await controller.abortUpload('session-1', { objectKey: uid }, mockReq as any)).toEqual({ deleted: false });
      expect(mockCloudflareService.deleteVideo).not.toHaveBeenCalled();
      expect(await controller.abortUpload('session-1', { objectKey: 'videos/x.mp4' }, mockReq as any)).toEqual({ deleted: false });
    });

    it('deleting a session removes its Stream video after the row is gone', async () => {
      mockSessionsService.remove.mockResolvedValue({ id: 'session-1', videoUrl: embedUrl });
      await controller.remove('session-1', mockReq as any);
      expect(mockSessionsService.remove).toHaveBeenCalled();
      expect(mockCloudflareService.deleteVideo).toHaveBeenCalledWith(uid);
    });

    it('deleting a session never touches non-Stream videos', async () => {
      mockSessionsService.remove.mockResolvedValue({ id: 'session-1', videoUrl: 'https://youtube.com/watch?v=abc' });
      await controller.remove('session-1', mockReq as any);
      expect(mockCloudflareService.deleteVideo).not.toHaveBeenCalled();
    });

    it('a Cloudflare delete failure never fails the user action', async () => {
      mockSessionsService.remove.mockResolvedValue({ id: 'session-1', videoUrl: embedUrl });
      mockCloudflareService.deleteVideo.mockRejectedValue(new Error('network'));
      await expect(controller.remove('session-1', mockReq as any)).resolves.toEqual({ id: 'session-1', videoUrl: embedUrl });
    });
  });
  describe('linkAmaanVideo', () => {
    const mockReq = { user: { sub: 'admin-1', role: 'ADMIN' } };
    const UID = '390a756f-ef46-4311-bfb7-120ff5efcc2d';

    it('links a finished Amaan video as amaan:<uid>', async () => {
      mockAmaan.findVideo.mockResolvedValue({ video: { uid: UID, status: 'completed', title: 'L1' }, searched: true });
      mockSessionsService.updateVideoUrl.mockResolvedValue({ id: 'session-1', videoUrl: `amaan:${UID}` });
      const res = await controller.linkAmaanVideo('session-1', { uid: ` ${UID} ` }, mockReq as any);
      expect(mockSessionsService.verifySessionOwnershipById).toHaveBeenCalledWith('session-1', 'admin-1', 'ADMIN');
      expect(mockSessionsService.updateVideoUrl).toHaveBeenCalledWith('session-1', `amaan:${UID}`, 'admin-1', 'ADMIN');
      expect(res.session.videoUrl).toBe(`amaan:${UID}`);
    });

    it('rejects ids that are not id-like before calling Amaan', async () => {
      await expect(controller.linkAmaanVideo('session-1', { uid: 'https://evil/x' }, mockReq as any)).rejects.toThrow(BadRequestException);
      expect(mockAmaan.findVideo).not.toHaveBeenCalled();
    });

    it('rejects an id that is not in the Amaan account', async () => {
      mockAmaan.findVideo.mockResolvedValue({ video: null, searched: true });
      await expect(controller.linkAmaanVideo('session-1', { uid: UID }, mockReq as any)).rejects.toThrow(BadRequestException);
      expect(mockSessionsService.updateVideoUrl).not.toHaveBeenCalled();
    });

    it('refuses a video Amaan is still processing (409), so students never get an unplayable video', async () => {
      mockAmaan.findVideo.mockResolvedValue({ video: { uid: UID, status: 'processing' }, searched: true });
      await expect(controller.linkAmaanVideo('session-1', { uid: UID }, mockReq as any)).rejects.toThrow(ConflictException);
      expect(mockSessionsService.updateVideoUrl).not.toHaveBeenCalled();
    });

    it('allows a pasted id when the library is too big to search fully', async () => {
      mockAmaan.findVideo.mockResolvedValue({ video: null, searched: false });
      mockSessionsService.updateVideoUrl.mockResolvedValue({ id: 'session-1', videoUrl: `amaan:${UID}` });
      await controller.linkAmaanVideo('session-1', { uid: UID }, mockReq as any);
      expect(mockSessionsService.updateVideoUrl).toHaveBeenCalled();
    });

    it('answers 503 when the server has no Amaan key', async () => {
      mockAmaan.isConfigured.mockReturnValue(false);
      await expect(controller.linkAmaanVideo('session-1', { uid: UID }, mockReq as any)).rejects.toThrow(/AMAAN_API_KEY/);
    });

    it('replacing a Cloudflare video with Amaan removes the unused Stream video', async () => {
      mockCloudflareService.isConfigured.mockReturnValue(true);
      const old = 'ffffffffffffffffffffffffffffffff';
      mockSessionsService.findOne.mockResolvedValue({ id: 'session-1', videoUrl: `https://customer-123.cloudflarestream.com/${old}/iframe` });
      mockAmaan.findVideo.mockResolvedValue({ video: { uid: UID, status: 'completed' }, searched: true });
      mockSessionsService.updateVideoUrl.mockResolvedValue({ id: 'session-1', videoUrl: `amaan:${UID}` });
      await controller.linkAmaanVideo('session-1', { uid: UID }, mockReq as any);
      expect(mockCloudflareService.deleteVideo).toHaveBeenCalledWith(old);
    });

    it('deleting a session with an Amaan video never calls Cloudflare', async () => {
      mockCloudflareService.isConfigured.mockReturnValue(true);
      mockSessionsService.remove.mockResolvedValue({ id: 'session-1', videoUrl: `amaan:${UID}` });
      await controller.remove('session-1', mockReq as any);
      expect(mockCloudflareService.deleteVideo).not.toHaveBeenCalled();
    });
  });
});
