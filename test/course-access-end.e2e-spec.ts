/**
 * E2E: a lecture the student started through their whole-course access closes when that course
 * access runs out or an admin removes it: the course page, the lecture page, the video and quizzes.
 * Giving the course back, an admin lecture extension or a lecture code opens it again.
 */
import { Test, TestingModule } from '@nestjs/testing';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import request from 'supertest';
import { AppModule } from './../src/app.module';
import { PrismaService } from '../src/prisma/prisma.service';
import {
  ActivationCodeType,
  EducationLevel,
  HighSchoolGrade,
  HighSchoolSystem,
  LectureAccessSource,
  Role,
  StudyLanguage,
  StudyMode,
  TraditionalBranch,
} from '@prisma/client';
import { JwtService } from '@nestjs/jwt';
import * as bcrypt from 'bcrypt';
import { App } from 'supertest/types';

jest.setTimeout(120000);

const HOUR = 60 * 60 * 1000;
const ago = (ms: number) => new Date(Date.now() - ms);
const fromNow = (ms: number) => new Date(Date.now() + ms);

describe('Lectures started through the course close with the course (e2e)', () => {
  let app: INestApplication<App>;
  let prisma: PrismaService;
  let studentId: string;
  let adminId: string;
  let token: string;
  let adminToken: string;
  let courseId: string;
  let lectureId: string;
  let sessionId: string;
  const suffix = Date.now();
  const code = `CAE${suffix.toString(16).toUpperCase()}-LECT`;
  const hs = {
    educationLevel: EducationLevel.HIGH_SCHOOL,
    highSchoolSystem: HighSchoolSystem.TRADITIONAL,
    studyMode: StudyMode.ONLINE,
    studyLanguage: StudyLanguage.ARABIC,
    highSchoolGrade: HighSchoolGrade.GRADE_2,
    traditionalBranch: TraditionalBranch.SCIENCE,
  };

  const as = (t: string) => (r: request.Test) => r.set('Authorization', `Bearer ${t}`).set('x-device-id', 'cae-dev');
  const get = (path: string) => as(token)(request(app.getHttpServer()).get(path));
  const post = (path: string, body: object = {}) => as(token)(request(app.getHttpServer()).post(path)).send(body);
  const video = () => get(`/lectures/sessions/${sessionId}/stream-token`);
  const syllabusLecture = async () => {
    const body = (await get(`/progress/course/${courseId}/syllabus`).expect(200)).body;
    return [...body.standaloneLectures, ...body.chapters.flatMap((c: any) => c.lectures)].find((l: any) => l.id === lectureId);
  };
  const pageLocked = async () => (await get(`/progress/playlist/${lectureId}`).expect(200)).body.isLocked;
  const startedThroughCourse = (expiresAt: Date | null = null) =>
    prisma.studentLectureAccess.create({ data: { studentId, lectureId, source: LectureAccessSource.COURSE, isStarted: true, activatedAt: new Date(), expiresAt } });
  const setCourse = (expiresAt: Date | null) => prisma.studentCourseAccess.updateMany({ where: { studentId, courseId }, data: { expiresAt } });

  /** Everything the student can do with the lecture agrees: open or closed. */
  const expectOpen = async (open: boolean) => {
    const l = await syllabusLecture();
    expect(l.isUnlocked).toBe(open);
    expect(l.isExpired).toBe(!open);
    expect(await pageLocked()).toBe(!open);
    await video().expect(open ? 200 : 403);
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
      data: { email: `cae-${suffix}@test.com`, fullName: 'Course End Student', role: Role.STUDENT, password, isActive: true, deviceId: 'cae-dev', ...hs },
    });
    studentId = s.id;
    token = jwt.sign({ sub: s.id, email: s.email, role: Role.STUDENT, isImpersonating: false }, { secret: 'test_secret' });
    const a = await prisma.user.create({ data: { email: `cae-admin-${suffix}@test.com`, fullName: 'Admin', role: Role.ADMIN, password, isActive: true } });
    adminId = a.id;
    adminToken = jwt.sign({ sub: a.id, email: a.email, role: Role.ADMIN, isImpersonating: false }, { secret: 'test_secret' });

    const course = await prisma.course.create({
      data: {
        title: `Optics ${suffix}`,
        status: 'PUBLISHED',
        audienceType: EducationLevel.HIGH_SCHOOL,
        targetHighSchoolSystem: HighSchoolSystem.TRADITIONAL,
        targetStudyMode: StudyMode.ONLINE,
        targetStudyLanguage: StudyLanguage.ARABIC,
        targetHighSchoolGrade: HighSchoolGrade.GRADE_2,
        targetTraditionalBranch: TraditionalBranch.SCIENCE,
      },
    });
    courseId = course.id;
    lectureId = (await prisma.lecture.create({ data: { courseId, title: 'Lenses', isPublished: true } })).id;
    sessionId = (await prisma.session.create({ data: { lectureId, title: 'Part 1', videoUrl: 'https://example.test/v.mp4', sortOrder: 0 } as any })).id;
  });

  afterAll(async () => {
    await prisma.auditLog.deleteMany({ where: { entityId: studentId } });
    await prisma.activationCode.deleteMany({ where: { code } });
    await prisma.playbackSession.deleteMany({ where: { studentId } }).catch(() => undefined);
    await prisma.studentLectureAccess.deleteMany({ where: { studentId } });
    await prisma.studentCourseAccess.deleteMany({ where: { studentId } });
    await prisma.course.delete({ where: { id: courseId } }).catch(() => undefined);
    await prisma.user.deleteMany({ where: { id: { in: [studentId, adminId] } } });
    await app.close();
  });

  beforeEach(async () => {
    await prisma.studentLectureAccess.deleteMany({ where: { studentId } });
    await prisma.studentCourseAccess.deleteMany({ where: { studentId } });
    await prisma.studentCourseAccess.create({ data: { studentId, courseId, expiresAt: fromNow(24 * HOUR) } });
  });

  it('is open while the course access lasts', async () => {
    await startedThroughCourse();
    await expectOpen(true);
  });

  it('closes when an admin removes the course, and opens again when it is given back', async () => {
    await startedThroughCourse();
    await as(adminToken)(request(app.getHttpServer()).post(`/admin/users/${studentId}/remove-course`)).send({ courseId }).expect(201);
    await expectOpen(false);
    const resume = (await get('/progress/continue').expect(200)).body.resume;
    expect(resume?.lectureId).not.toBe(lectureId);

    await setCourse(fromNow(24 * HOUR));
    await expectOpen(true);
  });

  it('closes when the course access runs out, even if the lecture timer has time left', async () => {
    await startedThroughCourse(fromNow(5 * HOUR));
    await setCourse(ago(HOUR));
    await expectOpen(false);
  });

  it('a lecture timer that ran out still closes it while the course is open', async () => {
    await startedThroughCourse(ago(HOUR));
    const l = await syllabusLecture();
    expect(l).toMatchObject({ isUnlocked: false, isExpired: true });
    await video().expect(403);
  });

  it('starting a lecture is refused once the course access has run out', async () => {
    await prisma.studentLectureAccess.create({ data: { studentId, lectureId, source: LectureAccessSource.COURSE, isStarted: false } });
    await setCourse(ago(HOUR));
    await post(`/lectures/${lectureId}/start-access`).expect(403);
  });

  it('an admin extending the lecture gives it to the student on its own', async () => {
    await startedThroughCourse(ago(HOUR));
    await setCourse(new Date(0));
    await as(adminToken)(request(app.getHttpServer()).post(`/admin/users/${studentId}/extend-lecture`)).send({ lectureId, extraDays: 3 }).expect(201);
    const row = await prisma.studentLectureAccess.findFirst({ where: { studentId, lectureId } });
    expect(row?.source).toBe(LectureAccessSource.ADMIN);
    await expectOpen(true);
  });

  it('a lecture code works after the course was removed', async () => {
    await startedThroughCourse();
    await setCourse(new Date(0));
    await prisma.activationCode.create({ data: { code, targetType: ActivationCodeType.LECTURE, educationLevel: EducationLevel.HIGH_SCHOOL } });
    await post('/activation-codes/redeem', { code, targetType: 'LECTURE', targetId: lectureId }).expect(200);
    const row = await prisma.studentLectureAccess.findFirst({ where: { studentId, lectureId } });
    expect(row).toMatchObject({ source: LectureAccessSource.CODE, isStarted: false });
    await post(`/lectures/${lectureId}/start-access`).expect(201);
    await expectOpen(true);
  });
});
