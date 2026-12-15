/**
 * E2E: lecture files follow the videos. When a student's course or lecture access runs out, or an
 * admin removes it, the files lock too. The course handouts and single-file codes keep working.
 */
import { Test, TestingModule } from '@nestjs/testing';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import request from 'supertest';
import { AppModule } from './../src/app.module';
import { PrismaService } from '../src/prisma/prisma.service';
import { EducationLevel, HighSchoolGrade, HighSchoolSystem, LectureAccessSource, Role, StudyLanguage, StudyMode, TraditionalBranch } from '@prisma/client';
import { JwtService } from '@nestjs/jwt';
import * as bcrypt from 'bcrypt';
import { App } from 'supertest/types';

jest.setTimeout(120000);

const HOUR = 60 * 60 * 1000;
const ago = (ms: number) => new Date(Date.now() - ms);
const fromNow = (ms: number) => new Date(Date.now() + ms);

describe('Lecture files lock when access ends (e2e)', () => {
  let app: INestApplication<App>;
  let prisma: PrismaService;
  let studentId: string;
  let token: string;
  let courseId: string;
  let lecture: string;
  let soldAlone: string;
  let file: string;
  let soldAloneFile: string;
  let chapterFile: string;
  const suffix = Date.now();
  const hs = {
    educationLevel: EducationLevel.HIGH_SCHOOL,
    highSchoolSystem: HighSchoolSystem.TRADITIONAL,
    studyMode: StudyMode.ONLINE,
    studyLanguage: StudyLanguage.ARABIC,
    highSchoolGrade: HighSchoolGrade.GRADE_2,
    traditionalBranch: TraditionalBranch.SCIENCE,
  };

  const get = (path: string) => request(app.getHttpServer()).get(path).set('Authorization', `Bearer ${token}`).set('x-device-id', 'expiry-dev');
  const statusOf = async (id: string) =>
    ((await get(`/attachments/student/files?courseId=${courseId}&include=groups`).expect(200)).body as any[]).find((f) => f.id === id)?.accessStatus;
  /** Listed status and whether the file actually opens, which must agree. */
  const check = async (id: string) => {
    const listed = await statusOf(id);
    const view = await get(`/attachments/${id}/view`);
    expect([200, 403]).toContain(view.status);
    expect(view.status === 200).toBe(listed === 'UNLOCKED');
    return listed;
  };
  const reset = async () => {
    await prisma.studentCourseAccess.deleteMany({ where: { studentId } });
    await prisma.studentLectureAccess.deleteMany({ where: { studentId } });
    await prisma.studentFileAccess.deleteMany({ where: { studentId } });
    await prisma.course.update({ where: { id: courseId }, data: { isFree: false } });
  };

  beforeAll(async () => {
    const moduleFixture: TestingModule = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleFixture.createNestApplication();
    app.useGlobalPipes(new ValidationPipe({ transform: true, whitelist: true }));
    await app.init();
    prisma = app.get(PrismaService);
    const jwt = app.get(JwtService);
    const password = await bcrypt.hash('password123', 10);
    const s = await prisma.user.create({
      data: { email: `expiry-${suffix}@test.com`, fullName: 'Expiry Student', role: Role.STUDENT, password, isActive: true, deviceId: 'expiry-dev', ...hs },
    });
    studentId = s.id;
    token = jwt.sign({ sub: s.id, email: s.email, role: Role.STUDENT, isImpersonating: false }, { secret: 'test_secret' });

    const course = await prisma.course.create({
      data: {
        title: `Dynamics ${suffix}`,
        status: 'PUBLISHED',
        allowFileDownload: false, // view-only, so opening needs no storage in tests
        audienceType: EducationLevel.HIGH_SCHOOL,
        targetHighSchoolSystem: HighSchoolSystem.TRADITIONAL,
        targetStudyMode: StudyMode.ONLINE,
        targetStudyLanguage: StudyLanguage.ARABIC,
        targetHighSchoolGrade: HighSchoolGrade.GRADE_2,
        targetTraditionalBranch: TraditionalBranch.SCIENCE,
      },
    });
    courseId = course.id;
    const chapter = (await prisma.chapter.create({ data: { courseId, title: 'Chapter 1', orderIndex: 0 } })).id;
    lecture = (await prisma.lecture.create({ data: { courseId, chapterId: chapter, title: 'Lecture 1', isPublished: true } })).id;
    soldAlone = (await prisma.lecture.create({ data: { courseId, chapterId: chapter, title: 'Revision', isPublished: true, requiresOwnCode: true, orderIndex: 1 } })).id;
    file = (await prisma.attachment.create({ data: { lectureId: lecture, title: 'Sheet 1', fileUrl: 'https://x.test/1.pdf', type: 'PDF' } })).id;
    soldAloneFile = (await prisma.attachment.create({ data: { lectureId: soldAlone, title: 'Revision sheet', fileUrl: 'https://x.test/r.pdf', type: 'PDF' } })).id;
    chapterFile = (await prisma.chapterAttachment.create({ data: { chapterId: chapter, title: 'Chapter summary', fileUrl: 'https://x.test/c.pdf', type: 'PDF' } })).id;
  });

  afterAll(async () => {
    await reset();
    await prisma.course.delete({ where: { id: courseId } }).catch(() => undefined);
    await prisma.user.deleteMany({ where: { id: studentId } });
    await app.close();
  });

  beforeEach(reset);

  it('whole-course access opens the files while it lasts', async () => {
    await prisma.studentCourseAccess.create({ data: { studentId, courseId, expiresAt: fromNow(24 * HOUR) } });
    expect(await check(file)).toBe('UNLOCKED');
    expect(await check(chapterFile)).toBe('UNLOCKED');
  });

  it('expired course access locks the files', async () => {
    await prisma.studentCourseAccess.create({ data: { studentId, courseId, expiresAt: ago(HOUR) } });
    expect(await check(file)).toBe('LOCKED');
    expect(await check(chapterFile)).toBe('LOCKED');
  });

  it('course access removed by an admin locks the files, even for lectures the student already started', async () => {
    await prisma.studentCourseAccess.create({ data: { studentId, courseId, expiresAt: new Date(0) } });
    // Started while the course was open; no lecture timer.
    await prisma.studentLectureAccess.create({ data: { studentId, lectureId: lecture, source: LectureAccessSource.COURSE, isStarted: true, expiresAt: null } });
    expect(await check(file)).toBe('LOCKED');
    expect(await check(chapterFile)).toBe('LOCKED');
  });

  it("a lecture code opens that lecture's files until its time runs out or it is removed", async () => {
    const row = await prisma.studentLectureAccess.create({
      data: { studentId, lectureId: soldAlone, source: LectureAccessSource.CODE, isStarted: true, expiresAt: fromNow(HOUR) },
    });
    expect(await check(soldAloneFile)).toBe('UNLOCKED');

    await prisma.studentLectureAccess.update({ where: { id: row.id }, data: { expiresAt: ago(HOUR) } });
    expect(await check(soldAloneFile)).toBe('LOCKED');
    expect(await check(chapterFile)).toBe('LOCKED');

    await prisma.studentLectureAccess.update({ where: { id: row.id }, data: { expiresAt: new Date(0) } });
    expect(await check(soldAloneFile)).toBe('LOCKED');
  });

  it('a paused lecture timer gets the same extra time as the video', async () => {
    await prisma.studentLectureAccess.create({
      data: { studentId, lectureId: soldAlone, source: LectureAccessSource.CODE, isStarted: true, expiresAt: ago(HOUR / 6), timerPausedAt: ago(HOUR / 2) },
    });
    expect(await check(soldAloneFile)).toBe('UNLOCKED');
  });

  it('the course handouts and single-file codes still open files after the course ran out', async () => {
    await prisma.studentCourseAccess.create({ data: { studentId, courseId, expiresAt: ago(HOUR) } });
    await prisma.studentFileAccess.create({ data: { studentId, courseId, source: 'ADMIN_GRANT' } });
    expect(await check(file)).toBe('UNLOCKED');
    await prisma.studentFileAccess.deleteMany({ where: { studentId } });
    await prisma.studentFileAccess.create({ data: { studentId, attachmentId: soldAloneFile, source: 'FILE_CODE' } });
    expect(await check(soldAloneFile)).toBe('UNLOCKED');
    expect(await check(file)).toBe('LOCKED');
  });

  it("a course outside the student's profile, or unpublished, still lists and opens its files while the student has access to it", async () => {
    const listed = async () => ((await get('/attachments/student/files?include=groups').expect(200)).body as any[]).some((f) => f.id === file);
    // Aimed at another grade (e.g. a course from another university the student was given)
    await prisma.course.update({ where: { id: courseId }, data: { targetHighSchoolGrade: HighSchoolGrade.GRADE_3 } });
    try {
      // No access: not in Files at all, and the file doesn't open
      expect(await listed()).toBe(false);
      expect((await get(`/attachments/${file}/view`)).status).toBe(403);

      // Full-course access: listed, open and openable, as on the course page
      await prisma.studentCourseAccess.create({ data: { studentId, courseId, expiresAt: fromNow(24 * HOUR) } });
      expect(await listed()).toBe(true);
      expect(await check(file)).toBe('UNLOCKED');
      expect(await check(chapterFile)).toBe('UNLOCKED');

      // Unpublished too
      await prisma.course.update({ where: { id: courseId }, data: { status: 'DRAFT' } });
      expect(await check(file)).toBe('UNLOCKED');
      await prisma.course.update({ where: { id: courseId }, data: { status: 'PUBLISHED' } });

      // Access ran out: gone again
      await prisma.studentCourseAccess.updateMany({ where: { studentId }, data: { expiresAt: ago(HOUR) } });
      expect(await listed()).toBe(false);

      // A lecture code or a file code alone is enough to keep the course in Files
      await prisma.studentLectureAccess.create({ data: { studentId, lectureId: soldAlone, source: LectureAccessSource.CODE, isStarted: true, expiresAt: fromNow(HOUR) } });
      expect(await check(soldAloneFile)).toBe('UNLOCKED');
      expect(await check(file)).toBe('LOCKED');
      await prisma.studentLectureAccess.deleteMany({ where: { studentId } });
      await prisma.studentFileAccess.create({ data: { studentId, attachmentId: file, source: 'FILE_CODE' } });
      expect(await check(file)).toBe('UNLOCKED');
    } finally {
      await prisma.course.update({ where: { id: courseId }, data: { targetHighSchoolGrade: HighSchoolGrade.GRADE_2, status: 'PUBLISHED' } });
    }
  });

  it("a free course's files are open, except those of a lecture sold separately", async () => {
    await prisma.course.update({ where: { id: courseId }, data: { isFree: true } });
    expect(await check(file)).toBe('UNLOCKED');
    expect(await check(soldAloneFile)).toBe('LOCKED');
  });
});
