import {
  Controller,
  Get,
  Post,
  Body,
  Patch,
  Param,
  Delete,
  UseGuards,
  Req,
  ParseUUIDPipe,
  Query,
  UseInterceptors,
  UploadedFile,
  BadRequestException,
  Optional,
} from '@nestjs/common';
import { TutorialsService } from './tutorials.service';
import { CreateCategoryDto, CreateTutorialDto, UpdateTutorialDto } from './dto/tutorial.dto';
import { AuthGuard } from '@nestjs/passport';
import { RolesGuard } from '../auth/guards/roles.guard';
import { Roles } from '../auth/decorators/roles.decorator';
import { Role } from '@prisma/client';
import type { RequestWithUser } from '../auth/interfaces/request-with-user.interface';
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

@UseGuards(AuthGuard('jwt'), RolesGuard)
@Controller('tutorials')
export class TutorialsController {
  constructor(
    private readonly tutorialsService: TutorialsService,
    private readonly storageService: StorageService,
    private readonly prisma: PrismaService,
    @Optional() private readonly cloudflareService?: CloudflareService,
  ) {}

  // --- Admin Endpoints ---

  @Roles(Role.ADMIN)
  @Post('categories')
  createCategory(@Body() dto: CreateCategoryDto) {
    return this.tutorialsService.createCategory(dto);
  }

  @Roles(Role.ADMIN)
  @Patch('categories/:id')
  updateCategory(@Param('id', ParseUUIDPipe) id: string, @Body() dto: Partial<CreateCategoryDto>) {
    return this.tutorialsService.updateCategory(id, dto);
  }

  @Roles(Role.ADMIN)
  @Get('categories/all')
  findAllCategoriesAdmin() {
    return this.tutorialsService.findAllCategories(true);
  }

  @Roles(Role.ADMIN)
  @Post()
  createTutorial(@Body() dto: CreateTutorialDto) {
    return this.tutorialsService.createTutorial(dto);
  }

  @Roles(Role.ADMIN)
  @Get('all')
  findAllTutorialsAdmin() {
    return this.tutorialsService.findAllTutorials(true);
  }

  @Roles(Role.ADMIN)
  @Patch(':id')
  updateTutorial(@Param('id', ParseUUIDPipe) id: string, @Body() dto: UpdateTutorialDto) {
    return this.tutorialsService.updateTutorial(id, dto);
  }

  @Roles(Role.ADMIN)
  @Delete(':id')
  async deleteTutorial(@Param('id', ParseUUIDPipe) id: string) {
    const deleted = await this.tutorialsService.deleteTutorial(id);
    if (deleted?.sourceType === 'CLOUDFLARE') {
      await deleteStreamVideoIfUnused(this.prisma, this.cloudflareService, deleted.cloudflareId);
    }
    return deleted;
  }

  // Upload Endpoints
  @Roles(Role.ADMIN)
  @Post(':id/video/upload/init')
  async initUpload(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() body: VideoUploadInitBody,
  ) {
    validateVideoInit(body);
    await this.tutorialsService.findTutorialOrFail(id);
    return initVideoUpload(this.cloudflareService, this.storageService, body);
  }

  @Roles(Role.ADMIN)
  @Post(':id/video/upload/complete')
  async completeUpload(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() body: { objectKey: string; assetUrl: string },
  ) {
    const previous = await this.tutorialsService.findTutorialOrFail(id);
    const videoUrl = await verifyCompletedVideoUpload(this.cloudflareService, this.storageService, body);
    const updated = await this.tutorialsService.updateTutorialVideoUrl(id, videoUrl);
    if (previous.cloudflareId && previous.cloudflareId !== videoUrl) {
      await deleteStreamVideoIfUnused(this.prisma, this.cloudflareService, previous.cloudflareId);
    }
    return updated;
  }

  /** Cancelled upload: delete the half-uploaded Stream video so it doesn't linger in the account. */
  @Roles(Role.ADMIN)
  @Post(':id/video/upload/abort')
  async abortUpload(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() body: { objectKey?: string },
  ) {
    await this.tutorialsService.findTutorialOrFail(id);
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
  ) {
    if (!file) {
      throw new BadRequestException('No video file uploaded.');
    }
    const previous = await this.tutorialsService.findTutorialOrFail(id);
    const videoUrl = this.cloudflareService?.isConfigured()
      ? await this.cloudflareService.uploadVideoBuffer(
          file.buffer,
          file.originalname,
          file.mimetype,
        )
      : await this.storageService.uploadFile(file, 'videos');
    const updated = await this.tutorialsService.updateTutorialVideoUrl(id, videoUrl);
    if (previous.cloudflareId && previous.cloudflareId !== videoUrl) {
      await deleteStreamVideoIfUnused(this.prisma, this.cloudflareService, previous.cloudflareId);
    }
    return updated;
  }

  // --- Student Endpoints ---

  @Get('categories')
  findAllCategoriesActive() {
    return this.tutorialsService.findAllCategories(false);
  }

  @Get()
  findAllTutorialsStudent(@Req() req: RequestWithUser) {
    return this.tutorialsService.findTutorialsForStudent(req.user.sub);
  }

  @Get(':id')
  findOneTutorialStudent(@Param('id', ParseUUIDPipe) id: string, @Req() req: RequestWithUser) {
    return this.tutorialsService.findOneTutorialForStudent(id, req.user.sub);
  }
}
