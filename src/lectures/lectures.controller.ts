import {
  Controller,
  Get,
  Post,
  Body,
  Param,
  Delete,
  Put,
  Patch,
  UseGuards,
  Req,
  UseInterceptors,
  UploadedFile,
  BadRequestException,
  Header,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { imageFileFilter, UPLOAD_LIMITS } from '../common/config/upload.config';
import { StorageService } from '../storage/storage.service';
import { LecturesService } from './lectures.service';
import { CreateLectureDto } from './dto/create-lecture.dto';
import { UpdateLectureDto } from './dto/update-lecture.dto';
import { ReorderItemsPayloadDto } from './dto/reorder-items.dto';
import { PublishLectureDto, PublishManyLecturesDto } from './dto/publish-lecture.dto';
import { AuthGuard } from '@nestjs/passport';
import { RolesGuard } from '../auth/guards/roles.guard';
import { Roles } from '../auth/decorators/roles.decorator';
import { Role } from '@prisma/client';
import type { RequestWithUser } from '../auth/interfaces/request-with-user.interface';
import { RedeemCodeDto } from '../activation-codes/dto/redeem-code.dto';
import { DeviceRestrictionGuard } from '../auth/guards/device.guard';
import { ThrottlerGuard, Throttle } from '@nestjs/throttler';
import { HttpCode, HttpStatus } from '@nestjs/common';
import { ViewLimitService } from '../sessions/view-limit.service';

@UseGuards(AuthGuard('jwt'), RolesGuard)
@Controller('lectures')
export class LecturesController {
  constructor(
    private readonly lecturesService: LecturesService,
    private readonly storageService: StorageService,
    private readonly viewLimitService: ViewLimitService,
  ) {}

  @Roles(Role.ADMIN)
  @Post()
  create(@Body() dto: CreateLectureDto, @Req() req: RequestWithUser) {
    const user = req.user;
    return this.lecturesService.create(dto, user.sub, user.role);
  }

  // Get secure playback token for Cloudflare + view-limit check + playback session token
  @Roles(Role.STUDENT, Role.INSTRUCTOR, Role.ADMIN)
  @UseGuards(DeviceRestrictionGuard)
  @Get('sessions/:id/stream-token')
  @Header('Cache-Control', 'no-store') // one-time playback codes must never be cached
  getSecureStreamToken(@Param('id') id: string, @Req() req: RequestWithUser) {
    const user = req.user;
    return this.lecturesService.getSecureStreamToken(id, user.sub, user.role, user.bid);
  }

  // Player check-in every ~30 s. Answers { active: false } when the account started playing in another
  // browser, so only one device streams at a time.
  @Roles(Role.STUDENT, Role.INSTRUCTOR)
  @UseGuards(DeviceRestrictionGuard)
  @Post('sessions/:id/heartbeat')
  heartbeat(@Body() body: { playbackSessionId?: string }, @Req() req: RequestWithUser) {
    if (req.user.role === Role.INSTRUCTOR || !body?.playbackSessionId || body.playbackSessionId === 'instructor-bypass') {
      return { active: true };
    }
    return this.viewLimitService.heartbeat(body.playbackSessionId, req.user.sub);
  }

  // The player reports that its watermark was hidden or removed (it has already stopped the video).
  // Counted on the playback session and shown to admins in the account-sharing check.
  @Roles(Role.STUDENT, Role.INSTRUCTOR)
  @UseGuards(DeviceRestrictionGuard)
  @Throttle({ default: { limit: 10, ttl: 60000 } })
  @HttpCode(HttpStatus.OK)
  @Post('sessions/:id/protection-event')
  protectionEvent(@Body() body: { playbackSessionId?: string; kind?: string }, @Req() req: RequestWithUser) {
    if (req.user.role !== Role.STUDENT || typeof body?.playbackSessionId !== 'string' || body.playbackSessionId === 'instructor-bypass') {
      return { ok: true };
    }
    return this.viewLimitService.reportTamper(body.playbackSessionId, req.user.sub, body.kind);
  }

  // Get view status for a specific session (used by frontend to show usage)
  @Roles(Role.STUDENT, Role.INSTRUCTOR)
  @UseGuards(DeviceRestrictionGuard)
  @Get('sessions/:id/view-status')
  getViewStatus(@Param('id') id: string, @Req() req: RequestWithUser) {
    if (req.user.role === Role.INSTRUCTOR) {
      return { usedViews: 0, maxViews: null, grantedViews: 0, effectiveMaxViews: null, isExhausted: false };
    }
    return this.viewLimitService.getViewStatus(id, req.user.sub);
  }

  // Consume one view for a session (called when threshold is reached)
  // Uses playbackSessionId for idempotency — safe to retry.
  @Roles(Role.STUDENT, Role.INSTRUCTOR)
  @UseGuards(DeviceRestrictionGuard)
  @Post('sessions/:id/consume-view')
  consumeView(
    @Param('id') id: string,
    @Body() body: { playbackSessionId: string },
    @Req() req: RequestWithUser,
  ) {
    if (req.user.role === Role.INSTRUCTOR) {
      return { usedViews: 0, maxViews: null };
    }
    if (!body.playbackSessionId) {
      throw new BadRequestException('playbackSessionId is required.');
    }
    return this.viewLimitService.consumeView(body.playbackSessionId, req.user.sub, id);
  }

  @Get('course/:courseId')
  findByCourse(@Param('courseId') courseId: string, @Req() req: RequestWithUser) {
    return this.lecturesService.findByCourse(courseId, req.user.role === Role.STUDENT);
  }

  // Publish / unpublish every lecture of a course (or of one chapter) at once.
  @Roles(Role.ADMIN)
  @Post('publish-many')
  @HttpCode(HttpStatus.OK)
  publishMany(@Body() dto: PublishManyLecturesDto, @Req() req: RequestWithUser) {
    return this.lecturesService.setPublishedMany(dto.courseId, dto.chapterId, dto.published, dto.notify ?? true, req.user.sub, req.user.role);
  }

  // Publish / unpublish one lecture. Publishing notifies students (unless notify is false).
  @Roles(Role.ADMIN)
  @Patch(':id/publish')
  setPublished(@Param('id') id: string, @Body() dto: PublishLectureDto, @Req() req: RequestWithUser) {
    return this.lecturesService.setPublished(id, dto.published, dto.notify ?? true, req.user.sub, req.user.role);
  }

  @Roles(Role.STUDENT, Role.INSTRUCTOR, Role.ADMIN)
  @Post(':id/start-access')
  startAccess(@Param('id') id: string, @Req() req: RequestWithUser) {
    const user = req.user;
    // Staff watch without a timer and without creating a student access row.
    if (user.role === Role.INSTRUCTOR || user.role === Role.ADMIN) {
      return { success: true, isStarted: true, activatedAt: new Date(), expiresAt: null };
    }
    return this.lecturesService.startAccess(id, user.sub);
  }

  @Get(':id')
  findOne(@Param('id') id: string, @Req() req: RequestWithUser) {
    return this.lecturesService.findOneForViewer(id, req.user.role === Role.STUDENT);
  }

  @Roles(Role.ADMIN)
  @Put(':id')
  update(
    @Param('id') id: string,
    @Body() dto: UpdateLectureDto,
    @Req() req: RequestWithUser,
  ) {
    const user = req.user;
    return this.lecturesService.update(id, dto, user.sub, user.role);
  }

  @Roles(Role.ADMIN)
  @Delete(':id')
  remove(@Param('id') id: string, @Req() req: RequestWithUser) {
    const user = req.user;
    return this.lecturesService.remove(id, user.sub, user.role);
  }

  @Roles(Role.ADMIN)
  @Put(':id/reorder')
  reorder(
    @Param('id') id: string,
    @Body() dto: ReorderItemsPayloadDto,
    @Req() req: RequestWithUser,
  ) {
    const user = req.user;
    return this.lecturesService.reorder(id, dto.items, user.sub, user.role);
  }

  @Roles(Role.ADMIN)
  @Post(':id/thumbnail')
  @UseInterceptors(
    FileInterceptor('file', {
      limits: { fileSize: UPLOAD_LIMITS.THUMBNAIL },
      fileFilter: imageFileFilter,
    }),
  )
  async uploadThumbnail(
    @Param('id') id: string,
    @UploadedFile() file: Express.Multer.File,
    @Req() req: RequestWithUser,
  ) {
    const user = req.user;
    const url = await this.storageService.uploadFile(file, 'lectures');
    await this.lecturesService.updateThumbnail(id, url, user.sub, user.role);
    return { message: 'Lecture thumbnail updated successfully', url };
  }
}
