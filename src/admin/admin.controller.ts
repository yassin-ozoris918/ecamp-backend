import {
  Controller,
  Get,
  Put,
  Post,
  Body,
  Param,
  Query,
  UseGuards,
  Delete,
  Res,
  Req,
  HttpCode,
  HttpStatus,
} from '@nestjs/common';
import type { Response } from 'express';
import { AdminService } from './admin.service';
import { ReportsService } from './reports.service';
import { RolesGuard } from '../auth/guards/roles.guard';
import { Role } from '@prisma/client';
import { Roles } from '../auth/decorators/roles.decorator';
import { AuthGuard } from '@nestjs/passport';
import { AiService } from '../ai/ai.service';
import type { RequestWithUser } from '../auth/interfaces/request-with-user.interface';
import { GetUsersQueryDto } from './dto/get-users-query.dto';
import { UpdateUserDto } from './dto/update-user.dto';

@UseGuards(AuthGuard('jwt'), RolesGuard)
@Roles(Role.ADMIN)
@Controller('admin')
export class AdminController {
  constructor(
    private readonly adminService: AdminService,
    private readonly reportsService: ReportsService,
    private readonly aiService: AiService,
  ) {}

  // --- USER MANAGEMENT ---

  @Get('users')
  async getUsers(@Query() query: GetUsersQueryDto) {
    return this.adminService.getUsers(query);
  }

  @Get('users/stats/overview')
  async getStudentStats() {
    return this.adminService.getStudentStats();
  }

  @Get('users/:id')
  async getUserById(@Param('id') id: string) {
    return this.adminService.getUserById(id);
  }

  @Put('users/:id')
  async updateUser(
    @Param('id') id: string,
    @Body() data: UpdateUserDto,
  ) {
    return this.adminService.updateUser(id, data);
  }

  @Delete('users/:id')
  async deleteUser(@Param('id') id: string) {
    return this.adminService.deleteUser(id);
  }

  @Post('users/:id/force-logout')
  @HttpCode(HttpStatus.OK)
  async forceLogout(@Param('id') id: string) {
    return this.adminService.forceLogout(id);
  }

  @Post('users/:id/reset-password')
  async resetPassword(
    @Param('id') id: string,
    @Body('newPassword') newPassword: string,
    @Req() req: RequestWithUser,
  ) {
    return this.adminService.resetPassword(id, newPassword, req.user.sub);
  }

  @Post('users/:id/reset-device')
  @Put('users/:id/reset-device')
  async resetDeviceLock(@Param('id') id: string, @Req() req: RequestWithUser) {
    const browser = req.headers['user-agent'] || undefined;
    return this.adminService.resetDeviceLock(id, req.ip, browser);
  }

  @Get('users/:id/device-history')
  async getDeviceHistory(
    @Param('id') id: string,
    @Query('skip') skip?: string,
    @Query('take') take?: string,
  ) {
    const parsedSkip = skip ? parseInt(skip, 10) : 0;
    const parsedTake = take ? parseInt(take, 10) : 50;
    return this.adminService.getDeviceHistory(id, parsedSkip, parsedTake);
  }

  // --- PROGRESS MANAGEMENT ---

  @Post('users/:id/reset-quiz-attempts')
  async resetQuizAttempts(
    @Param('id') studentId: string,
    @Body('quizId') quizId: string,
  ) {
    return this.adminService.resetQuizAttempts(studentId, quizId);
  }

  @Post('users/:id/reset-exam-attempts')
  async resetExamAttempts(
    @Param('id') studentId: string,
    @Body('examId') examId: string,
  ) {
    return this.adminService.resetExamAttempts(studentId, examId);
  }

  @Post('users/:id/grant-lecture')
  async grantLectureAccess(
    @Param('id') studentId: string,
    @Body('lectureId') lectureId: string,
    @Body('validityDays') validityDays: number | undefined,
    @Req() req: RequestWithUser,
  ) {
    return this.adminService.grantLectureAccess(studentId, lectureId, validityDays, req.user.sub);
  }

  @Post('users/:id/grant-course')
  async grantCourseAccess(
    @Param('id') studentId: string,
    @Body('courseId') courseId: string,
    @Body('validityDays') validityDays: number | undefined,
    @Req() req: RequestWithUser,
  ) {
    return this.adminService.grantCourseAccess(studentId, courseId, validityDays, req.user.sub);
  }

  // Handouts only: the course files, as if the student redeemed a course-files code.
  @Post('users/:id/grant-course-files')
  async grantCourseFilesAccess(
    @Param('id') studentId: string,
    @Body('courseId') courseId: string,
    @Req() req: RequestWithUser,
  ) {
    return this.adminService.grantCourseFilesAccess(studentId, courseId, req.user.sub);
  }

  @Post('users/:id/remove-course-files')
  async removeCourseFilesAccess(
    @Param('id') studentId: string,
    @Body('courseId') courseId: string,
    @Req() req: RequestWithUser,
  ) {
    return this.adminService.removeCourseFilesAccess(studentId, courseId, req.user.sub);
  }

  @Post('users/:id/remove-lecture')
  async removeLectureAccess(
    @Param('id') studentId: string,
    @Body('lectureId') lectureId: string,
    @Req() req: RequestWithUser,
  ) {
    return this.adminService.removeLectureAccess(studentId, lectureId, req.user.sub);
  }

  @Post('users/:id/remove-course')
  async removeCourseAccess(
    @Param('id') studentId: string,
    @Body('courseId') courseId: string,
    @Req() req: RequestWithUser,
  ) {
    return this.adminService.removeCourseAccess(studentId, courseId, req.user.sub);
  }

  // Relock a course for ALL students: everyone must redeem a new code to regain access.
  @Post('courses/:courseId/relock')
  @HttpCode(HttpStatus.OK)
  async relockCourse(
    @Param('courseId') courseId: string,
    @Req() req: RequestWithUser,
  ) {
    const ip = (req.headers['cf-connecting-ip'] as string)
      || (req.headers['x-forwarded-for'] as string)
      || req.ip;
    return this.adminService.relockCourse(courseId, req.user.sub, ip);
  }

  // History of relocks for a course (used to undo an accidental relock)
  @Get('courses/:courseId/relocks')
  async getCourseRelocks(@Param('courseId') courseId: string) {
    return this.adminService.getCourseRelocks(courseId);
  }

  // Undo a relock: restore access ONLY for students who had it before that relock
  @Post('course-relocks/:relockId/restore')
  @HttpCode(HttpStatus.OK)
  async restoreCourseRelock(
    @Param('relockId') relockId: string,
    @Req() req: RequestWithUser,
  ) {
    const ip = (req.headers['cf-connecting-ip'] as string)
      || (req.headers['x-forwarded-for'] as string)
      || req.ip;
    return this.adminService.restoreCourseRelock(relockId, req.user.sub, ip);
  }

  @Post('users/:id/extend-lecture')
  async extendLectureExpiry(
    @Param('id') studentId: string,
    @Body('lectureId') lectureId: string,
    @Body('extraDays') extraDays: number,
    @Req() req: RequestWithUser,
  ) {
    return this.adminService.extendLectureExpiry(studentId, lectureId, extraDays, req.user.sub);
  }

  // --- PROGRESS & PERFORMANCE ---

  @Get('catalog/search')
  async searchCatalog(@Query('q') query: string) {
    return this.adminService.searchCatalog(query);
  }

  @Get('users/:id/unlockable-items')
  async getUnlockableItems(@Param('id') studentId: string) {
    return this.adminService.getStudentUnlockableItems(studentId);
  }

  @Get('users/:id/progress')
  async getStudentProgress(@Param('id') studentId: string) {
    return this.adminService.getStudentProgress(studentId);
  }

  @Post('progress/override')
  async overrideProgress(
    @Body('studentId') studentId: string,
    @Body('itemType') itemType: 'SESSION' | 'QUIZ' | 'EXAM' | 'COURSE',
    @Body('itemId') itemId: string,
  ) {
    return this.adminService.overrideProgress(studentId, itemType, itemId);
  }

  @Post('users/:id/sessions/:sessionId/grant-views')
  async grantSessionViews(
    @Param('id') studentId: string,
    @Param('sessionId') sessionId: string,
    @Body('additionalViews') additionalViews: number,
    @Req() req: RequestWithUser,
  ) {
    return this.adminService.grantSessionViews(studentId, sessionId, additionalViews, req.user.sub);
  }

  // --- AUDIT ---

  @Get('audit-logs')
  async getAuditLogs(
    @Query('skip') skip?: string,
    @Query('take') take?: string,
  ) {
    const parsedSkip = skip ? parseInt(skip, 10) : 0;
    const parsedTake = take ? parseInt(take, 10) : 50;
    return this.adminService.getAuditLogs(parsedSkip, parsedTake);
  }

  @Get('system-audit-logs')
  async getSystemAuditLogs(
    @Query('skip') skip?: string,
    @Query('take') take?: string,
  ) {
    const parsedSkip = skip ? parseInt(skip, 10) : 0;
    const parsedTake = take ? parseInt(take, 10) : 50;
    return this.adminService.getSystemAuditLogs(parsedSkip, parsedTake);
  }

  @Get('device-logs')
  async getDeviceLogs(
    @Query('search') search?: string,
    @Query('mismatchOnly') mismatchOnly?: string,
    @Query('skip') skip?: string,
    @Query('take') take?: string,
    @Query('all') all?: string,
  ) {
    return this.adminService.getDeviceLogs({
      search: search || '',
      mismatchOnly: mismatchOnly === 'true',
      skip: skip ? parseInt(skip, 10) : 0,
      take: take ? parseInt(take, 10) : 50,
      all: all === 'true',
    });
  }

  @Get('device-logs/export')
  async exportDeviceLogs(
    @Query('search') search?: string,
    @Query('mismatchOnly') mismatchOnly?: string,
  ) {
    return this.adminService.getDeviceLogs({
      search: search || '',
      mismatchOnly: mismatchOnly === 'true',
      all: true,
    });
  }

  // --- STATISTICS ---

  @Get('stats')
  async getStats() {
    return this.adminService.getPlatformStats();
  }

  /** Everything waiting for an admin, plus a few activity numbers (dashboard + sidebar badges). */
  @Get('attention')
  async getAttention() {
    return this.adminService.getAttention();
  }

  @Get('at-risk')
  async getAtRiskStudents(@Query('days') days?: string) {
    const daysNumber = days ? parseInt(days, 10) : 7;
    return this.adminService.getAtRiskStudents(daysNumber);
  }

  // --- REPORTS ---

  @Get('lectures/:id/viewers')
  async getLectureViewers(@Param('id') id: string) {
    return this.adminService.getLectureViewers(id);
  }

  @Get('reports/students')
  async exportStudents(@Res() res: Response) {
    return this.reportsService.exportStudents(res);
  }

  @Get('reports/courses')
  async exportCourses(@Res() res: Response) {
    return this.reportsService.exportCourses(res);
  }

  // --- AI ---

  @Post('exams/:id/extract-questions')
  async extractQuestions(
    @Param('id') examId: string,
    @Body('fileUrl') fileUrl: string,
    @Req() req: RequestWithUser,
  ) {
    const user = req.user;
    return this.aiService.extractQuestionsFromUrl(fileUrl, user.sub, examId);
  }
}
