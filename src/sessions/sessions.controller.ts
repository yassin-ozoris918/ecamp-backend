import {
  Controller,
  Get,
  Post,
  Body,
  Param,
  Delete,
  Put,
  UseGuards,
  Req,
  UseInterceptors,
  UploadedFile,
  ParseUUIDPipe,
  BadRequestException,
  Optional,
  ConflictException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { SessionsService } from './sessions.service';
import { CreateSessionDto } from './dto/create-session.dto';
import { UpdateSessionDto } from './dto/update-session.dto';
import { AuthGuard } from '@nestjs/passport';
import { RolesGuard } from '../auth/guards/roles.guard';
import { Roles } from '../auth/decorators/roles.decorator';
import { Role } from '@prisma/client';
import type { RequestWithUser } from '../auth/interfaces/request-with-user.interface';

// --- New Imports for Phase 14 Storage & Cloudflare Stream ---
import { FileInterceptor } from '@nestjs/platform-express';
import { videoFileFilter } from '../common/config/upload.config';
import { StorageService } from '../storage/storage.service';
import { CloudflareService } from '../cloudflare/cloudflare.service';
import { PrismaService } from '../prisma/prisma.service';
import {
  SERVER_FALLBACK_VIDEO_LIMIT,
  deleteStreamVideoIfUnused,
  initVideoUpload,
  validateVideoInit,
  verifyCompletedVideoUpload,
} from '../cloudflare/video-upload';
import type { VideoUploadInitBody } from '../cloudflare/video-upload';
import { AmaanService, AMAAN_NOT_CONFIGURED } from '../amaan/amaan.service';
import { normalizeAmaanUid, toAmaanRef } from '../amaan/amaan-ref';

@UseGuards(AuthGuard('jwt'), RolesGuard)
@Controller('sessions')
export class SessionsController {
  constructor(
    private readonly sessionsService: SessionsService,
    private readonly storageService: StorageService,
    private readonly prisma: PrismaService,
    @Optional() private readonly cloudflareService?: CloudflareService,
    @Optional() private readonly amaanService?: AmaanService,
  ) {}

  // --- EXISTING CRUD OPERATIONS ---

  @Roles(Role.ADMIN)
  @Post()
  create(@Body() dto: CreateSessionDto, @Req() req: RequestWithUser) {
    const user = req.user;
    return this.sessionsService.create(dto, user.sub, user.role);
  }

  // Fetch all sessions (videos) for a specific lecture
  @Get('lecture/:lectureId')
  findByLecture(@Param('lectureId') lectureId: string, @Req() req: RequestWithUser) {
    return this.sessionsService.findByLecture(lectureId, req.user.role === Role.STUDENT);
  }

  @Get(':id')
  findOne(@Param('id', ParseUUIDPipe) id: string, @Req() req: RequestWithUser) {
    return this.sessionsService.findOneForViewer(id, req.user.role === Role.STUDENT);
  }

  @Roles(Role.ADMIN)
  @Put(':id')
  update(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateSessionDto,
    @Req() req: RequestWithUser,
  ) {
    const user = req.user;
    return this.sessionsService.update(id, dto, user.sub, user.role);
  }

  @Roles(Role.ADMIN)
  @Delete(':id')
  async remove(@Param('id', ParseUUIDPipe) id: string, @Req() req: RequestWithUser) {
    const user = req.user;
    const deleted = await this.sessionsService.remove(id, user.sub, user.role);
    // After the row is gone: delete its Stream video unless another session (a lecture copy) still uses it.
    await deleteStreamVideoIfUnused(this.prisma, this.cloudflareService, deleted?.videoUrl);
    return deleted;
  }

  // --- DIRECT VIDEO UPLOAD (browser → Cloudflare Stream / R2) ---

  @Roles(Role.ADMIN)
  @Post(':id/video/upload/init')
  async initUpload(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() body: VideoUploadInitBody,
    @Req() req: RequestWithUser,
  ) {
    validateVideoInit(body);
    // Authorization check
    await this.sessionsService.verifySessionOwnershipById(id, req.user.sub, req.user.role);
    return initVideoUpload(this.cloudflareService, this.storageService, body);
  }

  @Roles(Role.ADMIN)
  @Post(':id/video/upload/complete')
  async completeUpload(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() body: { objectKey: string; assetUrl: string },
    @Req() req: RequestWithUser,
  ) {
    if (!body?.objectKey || !body?.assetUrl) {
      throw new BadRequestException('Object key and asset URL are required.');
    }

    // Authorization check (updateVideoUrl checks again)
    await this.sessionsService.verifySessionOwnershipById(id, req.user.sub, req.user.role);
    const previous = await this.sessionsService.findOne(id);

    const videoUrl = await verifyCompletedVideoUpload(this.cloudflareService, this.storageService, body);

    const updatedSession = await this.sessionsService.updateVideoUrl(
      id,
      videoUrl,
      req.user.sub,
      req.user.role,
    );

    // A replaced video is no longer used by this session: remove it from Stream unless a copy still uses it.
    if (previous?.videoUrl && previous.videoUrl !== videoUrl) {
      await deleteStreamVideoIfUnused(this.prisma, this.cloudflareService, previous.videoUrl);
    }

    return {
      message: 'Lecture video uploaded and finalized successfully.',
      session: updatedSession,
    };
  }

  /**
   * Amaan (encrypted) option: the video is uploaded on Amaan's own site, then linked here by its uid.
   * Only finished videos can be linked, so students never get a video that can't play yet.
   */
  @Roles(Role.ADMIN)
  @Post(':id/video/amaan')
  async linkAmaanVideo(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() body: { uid?: string },
    @Req() req: RequestWithUser,
  ) {
    const uid = normalizeAmaanUid(body?.uid);
    if (!uid) {
      throw new BadRequestException({ message: 'That is not a valid Amaan video id.', code: 'AMAAN_BAD_ID' });
    }
    if (!this.amaanService?.isConfigured()) {
      throw new ServiceUnavailableException({
        message: 'Amaan is not set up on this server (AMAAN_API_KEY is missing).',
        code: AMAAN_NOT_CONFIGURED,
      });
    }
    await this.sessionsService.verifySessionOwnershipById(id, req.user.sub, req.user.role);
    const previous = await this.sessionsService.findOne(id);

    const { video, searched } = await this.amaanService.findVideo(uid);
    if (!video && searched) {
      throw new BadRequestException({ message: 'No video with this id was found in your Amaan account.', code: 'AMAAN_NOT_FOUND' });
    }
    if (video && video.status !== 'completed') {
      throw new ConflictException({
        message: video.status === 'failed'
          ? 'Amaan could not process this video. Upload it again on Amaan.'
          : 'Amaan is still preparing this video. Link it when it shows as ready.',
        code: video.status === 'failed' ? 'AMAAN_FAILED' : 'AMAAN_NOT_READY',
        status: video.status,
      });
    }

    const videoUrl = toAmaanRef(uid);
    const updatedSession = await this.sessionsService.updateVideoUrl(id, videoUrl, req.user.sub, req.user.role);
    // A replaced Cloudflare video is no longer used here: remove it unless a lecture copy still uses it.
    if (previous?.videoUrl && previous.videoUrl !== videoUrl) {
      await deleteStreamVideoIfUnused(this.prisma, this.cloudflareService, previous.videoUrl);
    }
    return { message: 'Amaan video linked.', session: updatedSession, video };
  }

  /** Cancelled upload: delete the half-uploaded Stream video so it doesn't linger in the account. */
  @Roles(Role.ADMIN)
  @Post(':id/video/upload/abort')
  async abortUpload(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() body: { objectKey?: string },
    @Req() req: RequestWithUser,
  ) {
    await this.sessionsService.verifySessionOwnershipById(id, req.user.sub, req.user.role);
    const uid = typeof body?.objectKey === 'string' ? this.cloudflareService?.extractVideoUid(body.objectKey) : null;
    const deleted = uid ? await deleteStreamVideoIfUnused(this.prisma, this.cloudflareService, uid) : false;
    return { deleted };
  }

  @Roles(Role.ADMIN)
  @Post(':id/upload-video')
  @UseInterceptors(
    FileInterceptor('video', {
      limits: { fileSize: SERVER_FALLBACK_VIDEO_LIMIT },
      fileFilter: videoFileFilter,
    }),
  )
  async uploadVideo(
    @Param('id', ParseUUIDPipe) id: string,
    @UploadedFile() file: Express.Multer.File,
    @Req() req: RequestWithUser,
  ) {
    if (!file) {
      throw new BadRequestException('No video file uploaded.');
    }

    // Check permission before sending anything to storage (no orphan uploads for a refused request).
    await this.sessionsService.verifySessionOwnershipById(id, req.user.sub, req.user.role);
    const previous = await this.sessionsService.findOne(id);

    // 1. Upload directly to Cloudflare Stream (if configured) or R2 fallback
    const videoUrl = this.cloudflareService?.isConfigured()
      ? await this.cloudflareService.uploadVideoBuffer(
          file.buffer,
          file.originalname,
          file.mimetype,
        )
      : await this.storageService.uploadFile(file, 'videos');

    // 2. Persist the asset URL to the database
    const updatedSession = await this.sessionsService.updateVideoUrl(
      id,
      videoUrl,
      req.user.sub,
      req.user.role,
    );
    if (previous?.videoUrl && previous.videoUrl !== videoUrl) {
      await deleteStreamVideoIfUnused(this.prisma, this.cloudflareService, previous.videoUrl);
    }

    return {
      message: 'Lecture video uploaded and attached successfully.',
      session: updatedSession,
    };
  }
}
