import { Controller, Get, Query, UseGuards } from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import { Role } from '@prisma/client';
import { RolesGuard } from '../auth/guards/roles.guard';
import { Roles } from '../auth/decorators/roles.decorator';
import { AmaanService } from './amaan.service';

const STATUSES = ['uploading', 'processing', 'completed', 'failed'];

/** Admin-only: lets the course builder show the Amaan library so a video can be picked for a session. */
@UseGuards(AuthGuard('jwt'), RolesGuard)
@Roles(Role.ADMIN)
@Controller('amaan')
export class AmaanController {
  constructor(private readonly amaanService: AmaanService) {}

  @Get('status')
  status() {
    return { configured: this.amaanService.isConfigured() };
  }

  @Get('videos')
  videos(@Query('page') page?: string, @Query('status') status?: string) {
    return this.amaanService.listVideos({
      page: Number(page) || 1,
      perPage: 50,
      status: status && STATUSES.includes(status) ? status : undefined,
    });
  }
}
