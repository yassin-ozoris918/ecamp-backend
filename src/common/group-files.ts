import type { PrismaService } from '../prisma/prisma.service';
import { isOwnLectureAccess, PUBLISHED_LECTURE } from './lecture-lock.policy';

/**
 * Files added to a whole chapter (ChapterAttachment) or a whole course (CourseAttachment), as opposed
 * to a single lecture (Attachment).
 *
 * Who may open them (the student must also be eligible for the course; callers check that):
 * - the course is free, or
 * - the student has the whole course, or
 * - the student has the course's handouts (course-files code or admin grant), or
 * - the student can open at least one published lecture in that chapter (for a course file: anywhere
 *   in the course), with a lecture code, an admin grant or a demo account.
 * Access an admin removed (end date 1 Jan 1970) does not count.
 */
export type GroupFileScope = 'CHAPTER' | 'COURSE';

export interface GroupFile {
  id: string;
  scope: GroupFileScope;
  title: string;
  type: string;
  fileUrl: string;
  createdAt: Date;
  courseId: string;
  courseTitle: string;
  courseType: string;
  allowFileDownload: boolean | null;
  chapter: { id: string; title: string; orderIndex: number } | null;
}

export interface GroupFileAccess {
  accessStatus: 'UNLOCKED' | 'LOCKED';
  accessSource: 'FREE' | 'COURSE' | 'COURSE_FILES_CODE' | 'ADMIN_GRANT' | 'LECTURE' | null;
}

const REMOVED_BEFORE = new Date(Date.UTC(1971, 0, 1));
const notRemoved = (expiresAt: Date | null | undefined) => !expiresAt || expiresAt >= REMOVED_BEFORE;

/** All chapter and course files of these courses, in course order. */
export async function loadGroupFiles(prisma: PrismaService, courseIds: string[], search?: string): Promise<GroupFile[]> {
  if (!courseIds.length) return [];
  const titleFilter = search ? { title: { contains: search, mode: 'insensitive' as const } } : {};
  const [chapterFiles, courseFiles] = await Promise.all([
    prisma.chapterAttachment.findMany({
      where: { chapter: { courseId: { in: courseIds } }, ...titleFilter },
      orderBy: { createdAt: 'asc' },
      include: {
        chapter: {
          select: { id: true, title: true, orderIndex: true, course: { select: { id: true, title: true, type: true, allowFileDownload: true } } },
        },
      },
    }),
    prisma.courseAttachment.findMany({
      where: { courseId: { in: courseIds }, ...titleFilter },
      orderBy: { createdAt: 'asc' },
      include: { course: { select: { id: true, title: true, type: true, allowFileDownload: true } } },
    }),
  ]);
  return [
    ...courseFiles.map((f) => ({
      id: f.id,
      scope: 'COURSE' as const,
      title: f.title,
      type: f.type,
      fileUrl: f.fileUrl,
      createdAt: f.createdAt,
      courseId: f.course.id,
      courseTitle: f.course.title,
      courseType: f.course.type,
      allowFileDownload: f.course.allowFileDownload,
      chapter: null,
    })),
    ...chapterFiles.map((f) => ({
      id: f.id,
      scope: 'CHAPTER' as const,
      title: f.title,
      type: f.type,
      fileUrl: f.fileUrl,
      createdAt: f.createdAt,
      courseId: f.chapter.course.id,
      courseTitle: f.chapter.course.title,
      courseType: f.chapter.course.type,
      allowFileDownload: f.chapter.course.allowFileDownload,
      chapter: { id: f.chapter.id, title: f.chapter.title, orderIndex: f.chapter.orderIndex },
    })),
  ];
}

/** One chapter or course file by id, or null when the id isn't one. */
export async function findGroupFile(prisma: PrismaService, id: string): Promise<GroupFile | null> {
  const ch = await prisma.chapterAttachment.findUnique({
    where: { id },
    include: { chapter: { select: { id: true, title: true, orderIndex: true, course: { select: { id: true, title: true, type: true, allowFileDownload: true } } } } },
  });
  if (ch) {
    return {
      id: ch.id,
      scope: 'CHAPTER',
      title: ch.title,
      type: ch.type,
      fileUrl: ch.fileUrl,
      createdAt: ch.createdAt,
      courseId: ch.chapter.course.id,
      courseTitle: ch.chapter.course.title,
      courseType: ch.chapter.course.type,
      allowFileDownload: ch.chapter.course.allowFileDownload,
      chapter: { id: ch.chapter.id, title: ch.chapter.title, orderIndex: ch.chapter.orderIndex },
    };
  }
  const co = await prisma.courseAttachment.findUnique({
    where: { id },
    include: { course: { select: { id: true, title: true, type: true, allowFileDownload: true } } },
  });
  if (!co) return null;
  return {
    id: co.id,
    scope: 'COURSE',
    title: co.title,
    type: co.type,
    fileUrl: co.fileUrl,
    createdAt: co.createdAt,
    courseId: co.course.id,
    courseTitle: co.course.title,
    courseType: co.course.type,
    allowFileDownload: co.course.allowFileDownload,
    chapter: null,
  };
}

/** Works out, once for a set of courses, what this student may open; returns a checker per file. */
export async function groupFileAccessChecker(prisma: PrismaService, studentId: string, courseIds: string[]) {
  const [courses, courseAccess, handouts, lectureRows] = await Promise.all([
    prisma.course.findMany({ where: { id: { in: courseIds } }, select: { id: true, isFree: true } }),
    prisma.studentCourseAccess.findMany({ where: { studentId, courseId: { in: courseIds } }, select: { courseId: true, expiresAt: true } }),
    prisma.studentFileAccess.findMany({ where: { studentId, courseId: { in: courseIds }, attachmentId: null }, select: { courseId: true, source: true } }),
    prisma.studentLectureAccess.findMany({
      where: { studentId, lecture: { courseId: { in: courseIds }, deletedAt: null, ...PUBLISHED_LECTURE } },
      select: { source: true, expiresAt: true, lecture: { select: { courseId: true, chapterId: true, requiresOwnCode: true } } },
    }),
  ]);
  const free = new Set(courses.filter((c) => c.isFree).map((c) => c.id));
  const whole = new Set(courseAccess.filter((a) => notRemoved(a.expiresAt)).map((a) => a.courseId));
  const handoutsBy = new Map(handouts.filter((h) => h.courseId).map((h) => [h.courseId as string, h.source]));
  const lectureCourses = new Set<string>();
  const lectureChapters = new Set<string>();
  for (const r of lectureRows) {
    // Only access to the lecture itself: rows created through the course follow the course rule above.
    if (!notRemoved(r.expiresAt) || !isOwnLectureAccess(r)) continue;
    lectureCourses.add(r.lecture.courseId);
    if (r.lecture.chapterId) lectureChapters.add(r.lecture.chapterId);
  }

  return (file: Pick<GroupFile, 'courseId' | 'scope' | 'chapter'>): GroupFileAccess => {
    if (free.has(file.courseId)) return { accessStatus: 'UNLOCKED', accessSource: 'FREE' };
    if (whole.has(file.courseId)) return { accessStatus: 'UNLOCKED', accessSource: 'COURSE' };
    const h = handoutsBy.get(file.courseId);
    if (h) return { accessStatus: 'UNLOCKED', accessSource: h === 'ADMIN_GRANT' ? 'ADMIN_GRANT' : 'COURSE_FILES_CODE' };
    const viaLecture = file.scope === 'CHAPTER' ? !!file.chapter && lectureChapters.has(file.chapter.id) : lectureCourses.has(file.courseId);
    if (viaLecture) return { accessStatus: 'UNLOCKED', accessSource: 'LECTURE' };
    return { accessStatus: 'LOCKED', accessSource: null };
  };
}
