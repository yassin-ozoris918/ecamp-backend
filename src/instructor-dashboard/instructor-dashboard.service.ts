import { Injectable, ForbiddenException, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { accessActive, lectureAccessActive } from '../common/access-active';

/** Lectures students can see: not deleted, and not inside a deleted chapter. */
const visibleLecture = (courseId: string) => ({
  courseId,
  deletedAt: null,
  OR: [{ chapterId: null }, { chapter: { deletedAt: null } }],
});
const FILE_SELECT = { id: true, title: true, type: true, createdAt: true } as const;

@Injectable()
export class InstructorDashboardService {
  constructor(private prisma: PrismaService) {}

  /** Instructors see only courses they are assigned to; admins see every course. */
  private async checkCourseAssignment(instructorId: string, courseId: string) {
    const isAssigned = await this.prisma.courseInstructor.findFirst({
      where: {
        courseId,
        instructorId,
      },
    });
    if (!isAssigned) {
      const user = await this.prisma.user.findUnique({ where: { id: instructorId }, select: { role: true } });
      if (user?.role === 'ADMIN') return;
      throw new ForbiddenException('You are not assigned to this course.');
    }
  }

  async getInstructorCourses(instructorId: string, role?: string) {
    if (role === 'ADMIN') {
      return this.prisma.course.findMany({
        orderBy: { updatedAt: 'desc' },
        select: {
          id: true, title: true, thumbnailUrl: true, description: true, status: true, type: true, isFree: true, updatedAt: true,
          _count: { select: { lectures: true, chapters: true, studentAccess: true } },
        },
      });
    }
    const assignments = await this.prisma.courseInstructor.findMany({
      where: { instructorId },
      include: {
        course: {
          select: {
            id: true,
            title: true,
            thumbnailUrl: true,
            description: true,
            status: true,
            type: true,
            isFree: true,
            updatedAt: true,
            _count: {
              select: { lectures: true, chapters: true, studentAccess: true },
            },
          },
        },
      },
    });
    return assignments.map(a => a.course);
  }

  async getDashboardStats(instructorId: string) {
    const myCourses = await this.prisma.courseInstructor.findMany({
      where: { instructorId },
      select: { courseId: true }
    });
    const courseIds = myCourses.map(c => c.courseId);

    const courseAccess = await this.prisma.studentCourseAccess.findMany({
      where: { courseId: { in: courseIds } },
      select: { studentId: true }
    });
    
    const lectureAccess = await this.prisma.studentLectureAccess.findMany({
      where: { lecture: { courseId: { in: courseIds } } },
      select: { studentId: true }
    });

    const uniqueMyStudents = new Set([
      ...courseAccess.map(a => a.studentId),
      ...lectureAccess.map(a => a.studentId)
    ]);
    const myTotalStudents = uniqueMyStudents.size;

    const totalHighSchoolStudents = await this.prisma.user.count({
      where: { role: 'STUDENT', educationLevel: 'HIGH_SCHOOL', isDemo: false, deletedAt: null }
    });

    const totalUniversityStudents = await this.prisma.user.count({
      where: { role: 'STUDENT', educationLevel: 'UNIVERSITY', isDemo: false, deletedAt: null }
    });

    return {
      myTotalStudents,
      totalHighSchoolStudents,
      totalUniversityStudents
    };
  }

  /**
   * The course header plus every file group the instructor can open: files added to the whole
   * course, and the chapters (in the order students see them) with the files added to each chapter.
   * Lecture files come with the lecture list.
   */
  async getCourseOverview(instructorId: string, courseId: string) {
    await this.checkCourseAssignment(instructorId, courseId);
    const course = await this.prisma.course.findUnique({
      where: { id: courseId },
      select: {
        id: true,
        title: true,
        description: true,
        thumbnailUrl: true,
        status: true,
        type: true,
        isFree: true,
        validityDays: true,
        allowFileDownload: true,
        updatedAt: true,
        attachments: { select: FILE_SELECT, orderBy: { createdAt: 'asc' } },
        chapters: {
          where: { deletedAt: null },
          orderBy: [{ orderIndex: 'asc' }, { createdAt: 'asc' }],
          select: {
            id: true,
            title: true,
            isPublished: true,
            attachments: { select: FILE_SELECT, orderBy: { createdAt: 'asc' } },
          },
        },
      },
    });
    if (!course) return null;
    const lectures = await this.prisma.lecture.count({ where: visibleLecture(courseId) });
    return { ...course, counts: { chapters: course.chapters.length, lectures } };
  }

  async getCourseAnalytics(instructorId: string, courseId: string) {
    await this.checkCourseAssignment(instructorId, courseId);
    
    const courseAccessStudents = await this.prisma.studentCourseAccess.findMany({
      where: { courseId },
      select: { studentId: true }
    });
    
    const lectureAccessStudents = await this.prisma.studentLectureAccess.findMany({
      where: { lecture: { courseId } },
      select: { studentId: true }
    });

    const fullCourseStudentsSet = new Set(courseAccessStudents.map(s => s.studentId));
    const lectureAccessStudentsSet = new Set(lectureAccessStudents.map(s => s.studentId));

    const uniqueStudents = new Set([
      ...fullCourseStudentsSet,
      ...lectureAccessStudentsSet
    ]);
    const enrolledStudents = uniqueStudents.size;
    const fullCourseEnrolled = fullCourseStudentsSet.size;
    const lectureOnlyEnrolled = enrolledStudents - fullCourseEnrolled;

    const startedStudents = await this.prisma.studentLectureAccess.findMany({
      where: { lecture: { courseId }, isStarted: true },
      select: { studentId: true }
    });
    const studentsStarted = new Set(startedStudents.map(s => s.studentId)).size;

    const totalLectures = await this.prisma.lecture.count({ where: { courseId } });
    const completedProgress = await this.prisma.sessionProgress.count({
      where: { isCompleted: true, session: { lecture: { courseId } } }
    });

    // 1. Progress Distribution
    const allSessions = await this.prisma.session.count({ where: { lecture: { courseId } } });
    const progressDistribution = { '0': 0, '1-50': 0, '51-99': 0, '100': 0 };

    if (allSessions > 0) {
      const studentProgress = await this.prisma.sessionProgress.findMany({
        where: { session: { lecture: { courseId } }, isCompleted: true },
        select: { studentId: true }
      });
      
      const counts = studentProgress.reduce((acc, p) => {
        acc[p.studentId] = (acc[p.studentId] || 0) + 1;
        return acc;
      }, {} as Record<string, number>);

      uniqueStudents.forEach(studentId => {
        const completed = counts[studentId] || 0;
        const percentage = (completed / allSessions) * 100;
        if (percentage === 0) progressDistribution['0']++;
        else if (percentage <= 50) progressDistribution['1-50']++;
        else if (percentage < 100) progressDistribution['51-99']++;
        else progressDistribution['100']++;
      });
    } else {
       progressDistribution['0'] = uniqueStudents.size;
    }

    // 2. Enrollments Timeline (Last 7 days)
    const sevenDaysAgo = new Date();
    sevenDaysAgo.setDate(sevenDaysAgo.getDate() - 6);
    sevenDaysAgo.setHours(0,0,0,0);
    
    const timelineData = await this.prisma.studentCourseAccess.findMany({
      where: { courseId, createdAt: { gte: sevenDaysAgo } },
      select: { createdAt: true }
    });
    
    const timelineGroups = timelineData.reduce((acc, curr) => {
      const date = curr.createdAt.toISOString().split('T')[0];
      acc[date] = (acc[date] || 0) + 1;
      return acc;
    }, {} as Record<string, number>);

    const enrollmentsTimeline = Array.from({ length: 7 }).map((_, i) => {
      const d = new Date();
      d.setDate(d.getDate() - (6 - i));
      const dateStr = d.toISOString().split('T')[0];
      return {
        date: dateStr,
        count: timelineGroups[dateStr] || 0
      };
    });

    // 3. Top Lectures
    const allLecturesWithCounts = await this.prisma.lecture.findMany({
      where: { courseId },
      include: { _count: { select: { studentAccess: true } } }
    });
    const topLectures = allLecturesWithCounts
      .sort((a, b) => b._count.studentAccess - a._count.studentAccess)
      .slice(0, 3)
      .map(l => ({ id: l.id, title: l.title, watches: l._count.studentAccess }));

    // 4. Recent Activity Feed
    const recentCourseAccess = await this.prisma.studentCourseAccess.findMany({
      where: { courseId },
      orderBy: { createdAt: 'desc' },
      take: 5,
      include: { student: { select: { fullName: true } } }
    });
    const recentLectureAccess = await this.prisma.studentLectureAccess.findMany({
      where: { lecture: { courseId } },
      orderBy: { createdAt: 'desc' },
      take: 5,
      include: { student: { select: { fullName: true } }, lecture: { select: { title: true } } }
    });
    const recentActivity = [
      ...recentCourseAccess.map(a => ({
        type: 'ENROLLMENT',
        studentName: a.student?.fullName || 'Unknown Student',
        date: a.createdAt
      })),
      ...recentLectureAccess.map(a => ({
        type: 'LECTURE_ACCESS',
        studentName: a.student?.fullName || 'Unknown Student',
        lectureTitle: a.lecture?.title,
        date: a.createdAt
      }))
    ].sort((a, b) => b.date.getTime() - a.date.getTime()).slice(0, 5);

    return {
      enrolledStudents,
      fullCourseEnrolled,
      lectureOnlyEnrolled,
      studentsStarted,
      totalLectures,
      completedProgress,
      courseCompletionEstimate: enrolledStudents > 0 ? (studentsStarted / enrolledStudents) * 100 : 0,
      progressDistribution,
      enrollmentsTimeline,
      topLectures,
      recentActivity
    };
  }

  /**
   * Everyone with access to this course (whole course or single lectures), newest first.
   * accessType: FULL = whole-course access, LECTURES = single lectures only.
   * active: whether that access still opens anything today (removed or ended access is not active).
   */
  async getCourseStudents(instructorId: string, courseId: string, page: number, limit: number, search?: string) {
    await this.checkCourseAssignment(instructorId, courseId);
    page = Math.max(1, page || 1);
    limit = Math.min(100, Math.max(1, limit || 20));
    const skip = (page - 1) * limit;
    const now = new Date();

    const [courseAccess, lectureAccess] = await Promise.all([
      this.prisma.studentCourseAccess.findMany({
        where: { courseId },
        select: { studentId: true, createdAt: true, expiresAt: true },
      }),
      this.prisma.studentLectureAccess.findMany({
        where: { lecture: { courseId } },
        select: { studentId: true, createdAt: true, expiresAt: true, timerPausedAt: true, source: true, isStarted: true },
        orderBy: { createdAt: 'asc' },
      }),
    ]);

    type Row = { since: Date; full: boolean; active: boolean; lectures: number; started: number };
    const rows = new Map<string, Row>();
    const courseByStudent = new Map(courseAccess.map((a) => [a.studentId, a]));
    courseAccess.forEach((a) =>
      rows.set(a.studentId, { since: a.createdAt, full: true, active: accessActive(a, now), lectures: 0, started: 0 }),
    );
    lectureAccess.forEach((a) => {
      const row = rows.get(a.studentId) ?? { since: a.createdAt, full: false, active: false, lectures: 0, started: 0 };
      if (a.createdAt < row.since) row.since = a.createdAt;
      row.lectures++;
      if (a.isStarted) row.started++;
      if (!row.active && lectureAccessActive(a, courseByStudent.get(a.studentId) ?? null, now)) row.active = true;
      rows.set(a.studentId, row);
    });

    let ids = Array.from(rows.keys());
    const q = search?.trim();
    if (q && ids.length) {
      const found = await this.prisma.user.findMany({
        where: {
          id: { in: ids },
          OR: [{ fullName: { contains: q, mode: 'insensitive' } }, { email: { contains: q, mode: 'insensitive' } }],
        },
        select: { id: true },
      });
      const keep = new Set(found.map((u) => u.id));
      ids = ids.filter((id) => keep.has(id));
    }

    ids.sort((a, b) => rows.get(b)!.since.getTime() - rows.get(a)!.since.getTime());
    const total = ids.length;
    const pageIds = ids.slice(skip, skip + limit);

    const users = await this.prisma.user.findMany({
      where: { id: { in: pageIds } },
      select: { id: true, fullName: true, email: true, profilePictureUrl: true, createdAt: true },
    });
    const byId = new Map(users.map((u) => [u.id, u]));
    const data = pageIds
      .map((id) => {
        const s = byId.get(id);
        if (!s) return null;
        const r = rows.get(id)!;
        return {
          ...s,
          enrollmentDate: r.since,
          accessType: r.full ? 'FULL' : 'LECTURES',
          active: r.active,
          lecturesOpened: r.lectures,
          lecturesStarted: r.started,
        };
      })
      .filter(Boolean);

    return { data, total, page, limit };
  }

  /** Lectures in the order students see them, each with its files, video count and how many students started it. */
  async getCourseLectures(instructorId: string, courseId: string) {
    await this.checkCourseAssignment(instructorId, courseId);
    const lectures = await this.prisma.lecture.findMany({
      where: visibleLecture(courseId),
      select: {
        id: true,
        title: true,
        chapterId: true,
        isPublished: true,
        requiresOwnCode: true,
        durationDays: true,
        durationHours: true,
        durationMinutes: true,
        createdAt: true,
        chapter: { select: { id: true, title: true } },
        attachments: { where: { deletedAt: null }, select: FILE_SELECT, orderBy: [{ orderIndex: 'asc' }, { createdAt: 'asc' }] },
        _count: { select: { studentAccess: { where: { deletedAt: null } }, sessions: { where: { deletedAt: null } } } },
      },
      orderBy: [{ sortOrder: 'asc' }, { createdAt: 'asc' }],
    });
    const started = await this.prisma.studentLectureAccess.groupBy({
      by: ['lectureId'],
      where: { lecture: { courseId }, isStarted: true },
      _count: { _all: true },
    });
    const startedBy = new Map(started.map((g) => [g.lectureId, g._count._all]));
    return lectures.map((l) => ({ ...l, startedCount: startedBy.get(l.id) ?? 0 }));
  }

  async getLectureAnalytics(instructorId: string, courseId: string, lectureId: string) {
    await this.checkCourseAssignment(instructorId, courseId);
    
    const courseAccessStudents = await this.prisma.studentCourseAccess.findMany({
      where: { courseId },
      select: { studentId: true }
    });
    const thisLectureAccessStudents = await this.prisma.studentLectureAccess.findMany({
      where: { lectureId },
      select: { studentId: true, isStarted: true }
    });

    const uniqueEnrolledIds = new Set([
      ...courseAccessStudents.map(s => s.studentId),
      ...thisLectureAccessStudents.map(s => s.studentId)
    ]);
    const enrolledStudents = uniqueEnrolledIds.size;

    const watchedStudents = thisLectureAccessStudents.filter(s => s.isStarted).length;

    const lecture = await this.prisma.lecture.findFirst({
      where: { id: lectureId, courseId },
      select: {
        id: true,
        title: true,
        description: true,
        isPublished: true,
        requiresOwnCode: true,
        durationDays: true,
        durationHours: true,
        durationMinutes: true,
        maxViews: true,
        chapter: { select: { id: true, title: true } },
        course: { select: { id: true, title: true } },
        sessions: {
          where: { deletedAt: null },
          orderBy: [{ sortOrder: 'asc' }, { createdAt: 'asc' }],
          select: { id: true, title: true, duration: true, isPublished: true },
        },
        attachments: { where: { deletedAt: null }, select: FILE_SELECT, orderBy: [{ orderIndex: 'asc' }, { createdAt: 'asc' }] },
      },
    });
    if (!lecture) throw new NotFoundException('Lecture not found in this course.');

    return {
      lecture,
      enrolledStudents,
      watchedStudents,
      unwatchedStudents: enrolledStudents - watchedStudents,
      watchRate: enrolledStudents > 0 ? (watchedStudents / enrolledStudents) * 100 : 0
    };
  }

  async getLectureWatchers(instructorId: string, courseId: string, lectureId: string, page: number, limit: number) {
    await this.checkCourseAssignment(instructorId, courseId);
    const skip = (page - 1) * limit;

    const [total, watchers] = await Promise.all([
      this.prisma.studentLectureAccess.count({ where: { lectureId, isStarted: true } }),
      this.prisma.studentLectureAccess.findMany({
        where: { lectureId, isStarted: true },
        skip,
        take: limit,
        orderBy: { activatedAt: 'desc' },
        include: {
          student: { select: { id: true, fullName: true, email: true, profilePictureUrl: true } }
        }
      })
    ]);

    return { data: watchers.map(w => ({ ...w.student, firstWatched: w.createdAt, lastWatched: w.activatedAt || w.createdAt })), total, page, limit };
  }

  async getLectureUnwatchedStudents(instructorId: string, courseId: string, lectureId: string, page: number, limit: number) {
    await this.checkCourseAssignment(instructorId, courseId);
    const skip = (page - 1) * limit;

    const courseAccess = await this.prisma.studentCourseAccess.findMany({
      where: { courseId },
      select: { studentId: true }
    });
    
    const thisLectureAccess = await this.prisma.studentLectureAccess.findMany({
      where: { lectureId },
      select: { studentId: true, isStarted: true }
    });

    const canWatchIds = new Set([
      ...courseAccess.map(s => s.studentId),
      ...thisLectureAccess.map(s => s.studentId)
    ]);

    const watchedIds = new Set(thisLectureAccess.filter(s => s.isStarted).map(s => s.studentId));

    const unwatchedStudentIds = Array.from(canWatchIds).filter(id => !watchedIds.has(id));
    const total = unwatchedStudentIds.length;
    const paginatedIds = unwatchedStudentIds.slice(skip, skip + limit);

    const students = await this.prisma.user.findMany({
      where: { id: { in: paginatedIds } },
      select: { id: true, fullName: true, email: true, profilePictureUrl: true }
    });

    return { data: students, total, page, limit };
  }

  /**
   * Exam attempts that were submitted but still need manual grading (status PENDING), with how many
   * essay / short answers have no grade yet. Instructors only see exams of their own courses.
   */
  async getPendingExamAttempts(userId: string, role: string) {
    const mine = { instructors: { some: { instructorId: userId, deletedAt: null } } };
    const scope =
      role === 'ADMIN'
        ? {}
        : { exam: { OR: [{ course: mine }, { chapter: { course: mine } }, { lecture: { course: mine } }] } };
    const attempts = await this.prisma.examAttempt.findMany({
      where: { status: 'PENDING', submittedAt: { not: null }, ...scope },
      orderBy: { submittedAt: 'asc' },
      take: 200,
      select: {
        id: true,
        examId: true,
        submittedAt: true,
        student: { select: { id: true, fullName: true, profilePictureUrl: true } },
        exam: { select: { title: true } },
        responses: {
          where: { instructorOverrideScore: null, question: { type: { in: ['ESSAY', 'SHORT_ANSWER'] } } },
          select: { id: true },
        },
      },
    });
    return attempts.map((a) => ({
      attemptId: a.id,
      examId: a.examId,
      studentId: a.student.id,
      studentName: a.student.fullName,
      studentProfilePictureUrl: a.student.profilePictureUrl,
      examTitle: a.exam.title,
      ungradedEssaysCount: a.responses.length,
      submittedAt: a.submittedAt,
    }));
  }
}
