/**
 * E2E: files added to a whole chapter or a whole course are shown to students who may open them, in
 * the course page and in the Files section, and open through the same viewer as lecture files.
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

describe('Chapter and course files for students (e2e)', () => {
  let app: INestApplication<App>;
  let prisma: PrismaService;
  let studentId: string;
  let studentToken: string;
  let courseId: string;
  let chapterA: string;
  let chapterB: string;
  let lectureA: string;
  let fileA: string;
  let fileB: string;
  let fileCourse: string;
  const suffix = Date.now();
  const hs = {
    educationLevel: EducationLevel.HIGH_SCHOOL,
    highSchoolSystem: HighSchoolSystem.TRADITIONAL,
    studyMode: StudyMode.ONLINE,
    studyLanguage: StudyLanguage.ARABIC,
    highSchoolGrade: HighSchoolGrade.GRADE_2,
    traditionalBranch: TraditionalBranch.SCIENCE,
  };

  const get = (path: string) =>
    request(app.getHttpServer()).get(path).set('Authorization', `Bearer ${studentToken}`).set('x-device-id', 'chfiles-dev');
  const files = async (include = true) =>
    (await get(`/attachments/student/files?courseId=${courseId}${include ? '&include=groups' : ''}`).expect(200)).body as any[];
  const syllabus = async () => (await get(`/progress/course/${courseId}/syllabus`).expect(200)).body;
  const status = (list: any[], id: string) => list.find((f) => f.id === id)?.accessStatus;
  const reset = async () => {
    await prisma.studentCourseAccess.deleteMany({ where: { studentId } });
    await prisma.studentLectureAccess.deleteMany({ where: { studentId } });
    await prisma.studentFileAccess.deleteMany({ where: { studentId } });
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
      data: { email: `chfiles-${suffix}@test.com`, fullName: 'Chapter Files Student', role: Role.STUDENT, password, isActive: true, deviceId: 'chfiles-dev', ...hs },
    });
    studentId = s.id;
    studentToken = jwt.sign({ sub: s.id, email: s.email, role: Role.STUDENT, isImpersonating: false }, { secret: 'test_secret' });

    const course = await prisma.course.create({
      data: {
        title: `Statics ${suffix}`,
        status: 'PUBLISHED',
        // View-only, so opening a file needs no storage in tests (the viewer streams it instead).
        allowFileDownload: false,
        audienceType: EducationLevel.HIGH_SCHOOL,
        targetHighSchoolSystem: HighSchoolSystem.TRADITIONAL,
        targetStudyMode: StudyMode.ONLINE,
        targetStudyLanguage: StudyLanguage.ARABIC,
        targetHighSchoolGrade: HighSchoolGrade.GRADE_2,
        targetTraditionalBranch: TraditionalBranch.SCIENCE,
      },
    });
    courseId = course.id;
    chapterA = (await prisma.chapter.create({ data: { courseId, title: 'Chapter A', orderIndex: 0 } })).id;
    chapterB = (await prisma.chapter.create({ data: { courseId, title: 'Chapter B', orderIndex: 1 } })).id;
    lectureA = (await prisma.lecture.create({ data: { courseId, chapterId: chapterA, title: 'Lecture A1', isPublished: true } })).id;
    await prisma.lecture.create({ data: { courseId, chapterId: chapterB, title: 'Lecture B1', isPublished: true } });
    fileA = (await prisma.chapterAttachment.create({ data: { chapterId: chapterA, title: 'Chapter A summary', fileUrl: 'https://x.test/a.pdf', type: 'PDF' } })).id;
    fileB = (await prisma.chapterAttachment.create({ data: { chapterId: chapterB, title: 'Chapter B summary', fileUrl: 'https://x.test/b.pdf', type: 'PDF' } })).id;
    fileCourse = (await prisma.courseAttachment.create({ data: { courseId, title: 'Course formula sheet', fileUrl: 'https://x.test/c.pdf', type: 'PDF' } })).id;
  });

  afterAll(async () => {
    await reset();
    await prisma.course.delete({ where: { id: courseId } }).catch(() => undefined);
    await prisma.user.deleteMany({ where: { id: studentId } });
    await app.close();
  });

  beforeEach(reset);

  it('without access: listed as locked in Files, not shown on the course page, and cannot be opened', async () => {
    const list = await files();
    expect(status(list, fileA)).toBe('LOCKED');
    expect(status(list, fileCourse)).toBe('LOCKED');
    expect(list.find((f) => f.id === fileA)).toMatchObject({ scope: 'CHAPTER', lecture: null, chapter: { id: chapterA, title: 'Chapter A' } });
    const syl = await syllabus();
    expect(syl.courseFiles).toEqual([]);
    expect(syl.chapters.every((c: any) => c.files.length === 0)).toBe(true);
    await get(`/attachments/${fileA}/view`).expect(403);
    await get(`/attachments/${fileCourse}/view`).expect(403);
  });

  it('older app versions (no include=groups) get exactly the old list', async () => {
    await prisma.studentCourseAccess.create({ data: { studentId, courseId } });
    expect((await files(false)).some((f) => [fileA, fileB, fileCourse].includes(f.id))).toBe(false);
  });

  it('a lecture code opens the files of that chapter and of the course, not of other chapters', async () => {
    await prisma.studentLectureAccess.create({ data: { studentId, lectureId: lectureA, source: LectureAccessSource.CODE } });
    const list = await files();
    expect(status(list, fileA)).toBe('UNLOCKED');
    expect(status(list, fileCourse)).toBe('UNLOCKED');
    expect(status(list, fileB)).toBe('LOCKED');

    const syl = await syllabus();
    expect(syl.chapters.find((c: any) => c.id === chapterA).files.map((f: any) => f.id)).toEqual([fileA]);
    expect(syl.chapters.find((c: any) => c.id === chapterB).files).toEqual([]);
    expect(syl.courseFiles.map((f: any) => f.id)).toEqual([fileCourse]);

    const view = await get(`/attachments/${fileA}/view`).expect(200);
    expect(view.body).toEqual({ url: null, viewOnly: true });
    await get(`/attachments/${fileA}/view?download=true`).expect(403); // the course is view-only
    await get(`/attachments/${fileB}/view`).expect(403);
  });

  it('the whole course or its handouts open every chapter file; access removed by an admin does not', async () => {
    await prisma.studentCourseAccess.create({ data: { studentId, courseId } });
    let list = await files();
    expect([fileA, fileB, fileCourse].map((id) => status(list, id))).toEqual(['UNLOCKED', 'UNLOCKED', 'UNLOCKED']);

    await prisma.studentCourseAccess.updateMany({ where: { studentId, courseId }, data: { expiresAt: new Date(0) } });
    list = await files();
    expect(status(list, fileA)).toBe('LOCKED');

    await prisma.studentFileAccess.create({ data: { studentId, courseId, source: 'ADMIN_GRANT' } });
    list = await files();
    expect(list.find((f) => f.id === fileB)).toMatchObject({ accessStatus: 'UNLOCKED', accessSource: 'ADMIN_GRANT' });
  });

  it('access that came only through the course does not count as a lecture code', async () => {
    await prisma.studentLectureAccess.create({ data: { studentId, lectureId: lectureA, source: LectureAccessSource.COURSE } });
    expect(status(await files(), fileA)).toBe('LOCKED');
  });
});
