import { Injectable, Logger } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { OnEvent } from '@nestjs/event-emitter';

@Injectable()
export class GamificationService {
  private readonly logger = new Logger(GamificationService.name);

  constructor(private prisma: PrismaService) {}

  @OnEvent('user.login')
  async handleUserLogin(userId: string) {
    const user = await this.prisma.user.findUnique({ where: { id: userId } });
    if (!user) return;

    const now = new Date();
    const lastLogin = user.lastLoginAt;

    let newStreak = user.streakDays;
    let earnedXp = 0;

    if (!lastLogin) {
      newStreak = 1;
      earnedXp = 10;
    } else {
      const msPerDay = 1000 * 60 * 60 * 24;
      const daysSinceLastLogin = Math.floor(
        (now.getTime() - lastLogin.getTime()) / msPerDay,
      );

      if (daysSinceLastLogin === 1) {
        newStreak += 1;
        earnedXp = 10;
      } else if (daysSinceLastLogin > 1) {
        newStreak = 1; // Streak reset
        earnedXp = 10;
      }
      // If daysSinceLastLogin === 0, they already logged in today. No streak update, no XP.
    }

    if (earnedXp > 0 || newStreak !== user.streakDays || !lastLogin) {
      await this.prisma.user.update({
        where: { id: userId },
        data: {
          streakDays: newStreak,
          xp: { increment: earnedXp },
          lastLoginAt: now,
        },
      });
      this.logger.log(
        `User ${userId} logged in. Streak: ${newStreak}, Earned XP: ${earnedXp}`,
      );
    }
  }

  @OnEvent('session.completed')
  async handleSessionCompleted(payload: {
    studentId: string;
    sessionId: string;
  }) {
    await this.prisma.user.update({
      where: { id: payload.studentId },
      data: { xp: { increment: 50 } },
    });
    this.logger.log(
      `User ${payload.studentId} completed a session. Earned 50 XP.`,
    );
  }

  @OnEvent('quiz.passed')
  async handleQuizPassed(payload: {
    studentId: string;
    quizId: string;
    score: number;
  }) {
    const xpReward = payload.score === 100 ? 150 : 100;

    await this.prisma.user.update({
      where: { id: payload.studentId },
      data: { xp: { increment: xpReward } },
    });
    this.logger.log(
      `User ${payload.studentId} passed a quiz. Earned ${xpReward} XP.`,
    );

    // If perfect score, check/award badge
    if (payload.score === 100) {
      await this.awardBadge(
        payload.studentId,
        'Perfect Quizzer',
        'Got 100% on a quiz!',
      );
    }
  }

  @OnEvent('exam.passed')
  async handleExamPassed(payload: {
    studentId: string;
    examId: string;
    score: number;
  }) {
    await this.prisma.user.update({
      where: { id: payload.studentId },
      data: { xp: { increment: 500 } },
    });
    this.logger.log(`User ${payload.studentId} passed an exam. Earned 500 XP.`);
  }

  private async awardBadge(
    studentId: string,
    badgeName: string,
    description: string,
  ) {
    let badge = await this.prisma.badge.findFirst({
      where: { name: badgeName },
    });
    if (!badge) {
      badge = await this.prisma.badge.create({
        data: { name: badgeName, description },
      });
    }

    // Check if user already has this badge
    const existing = await this.prisma.studentBadge.findFirst({
      where: { studentId, badgeId: badge.id, },
    });

    if (!existing) {
      await this.prisma.studentBadge.create({
        data: { studentId, badgeId: badge.id },
      });
      this.logger.log(`Awarded badge "${badgeName}" to student ${studentId}`);
    }
  }

  /**
   * Students ranked by XP. Students who chose to hide themselves are left out for every viewer,
   * so neither their name nor their account appears here. (Admin screens still list everyone.)
   */
  async getLeaderboard(limit = 50) {
    const take = Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : 50;
    return this.prisma.user.findMany({
      where: { role: 'STUDENT', hideFromLeaderboard: false },
      select: {
        id: true,
        fullName: true,
        xp: true,
        streakDays: true,
        profilePictureUrl: true,
      },
      orderBy: { xp: 'desc' },
      take,
    });
  }

  /** Turn "hide me from the leaderboard" on or off for this student. */
  async setLeaderboardVisibility(userId: string, hideFromLeaderboard: boolean) {
    const user = await this.prisma.user.update({
      where: { id: userId },
      data: { hideFromLeaderboard },
      select: { hideFromLeaderboard: true },
    });
    return { hideFromLeaderboard: user.hideFromLeaderboard };
  }

  async getMyStats(userId: string) {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: {
        xp: true,
        streakDays: true,
        hideFromLeaderboard: true,
        badges: { include: { badge: true } },
      },
    });

    // Rank among the students who appear on the leaderboard, so it matches the list. A hidden
    // student still gets the place they would have (only they see it).
    const rankQuery = await this.prisma.user.count({
      where: { role: 'STUDENT', hideFromLeaderboard: false, xp: { gt: user?.xp || 0 } },
    });

    // Distinct courses the student has (full-course access or at least one lecture of it) — the
    // same notion of "my courses" as the dashboard. It used to count lecture-access rows instead.
    const [courseRows, lectureRows] = await Promise.all([
      this.prisma.studentCourseAccess.findMany({
        where: { studentId: userId, course: { status: 'PUBLISHED' } },
        select: { courseId: true },
      }),
      this.prisma.studentLectureAccess.findMany({
        where: { studentId: userId, lecture: { course: { status: 'PUBLISHED' } } },
        select: { lecture: { select: { courseId: true } } },
      }),
    ]);
    const courseCount = new Set([
      ...courseRows.map((r) => r.courseId),
      ...lectureRows.map((r) => r.lecture.courseId),
    ]).size;

    const completedCount = await this.prisma.sessionProgress.count({
      where: { studentId: userId, isCompleted: true },
    });

    return {
      xp: user?.xp || 0,
      streakDays: user?.streakDays || 0,
      rank: rankQuery + 1,
      hideFromLeaderboard: user?.hideFromLeaderboard ?? false,
      badges: user?.badges.map((b) => b.badge) || [],
      courseCount,
      completedCount,
    };
  }
}

