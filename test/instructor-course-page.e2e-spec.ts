/**
 * E2E: the instructor's course page. It lists chapter and course files (not only lecture files),
 * hides deleted lectures and files, tells whole-course students from lecture-only ones, and an
 * instructor can open files only in courses they are assigned to.
 */
import { Test, TestingModule } from '@nestjs/testing';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import request from 'supertest';
import { AppModule } from './../src/app.module';
import { PrismaService } from '../src/prisma/prisma.service';
import { LectureAccessSource, Role } from '@prisma/client';
import { JwtService } from '@nestjs/jwt';
import * as bcrypt from 'bcrypt';
import { App } from 'supertest/types';

jest.setTimeout(120000);

describe('Instructor course page (e2e)', () => {
  let app: INestApplication<App>;
  let prisma: PrismaService;
  let mine: string;
  let other: string;
  let otherToken: string;
  let admin: string;
  let adminToken: string;
  let videoId: string;
  let token: string;
  let courseId: string;
  let chapterA: string;
  let lectureA: string;
  let deletedLecture: string;
  let chapterFile: string;
  let courseFile: string;
  let lectureFile: string;
  let deletedFile: string;
  const students: string[] = [];
  const suffix = Date.now();

  const as = (tok: string, dev: string) => (path: string) =>
    request(app.getHttpServer()).get(path).set('Authorization', `Bearer ${tok}`).set('x-device-id', dev);
  let get: (path: string) => request.Test;

  beforeAll(async () => {
    const moduleFixture: TestingModule = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleFixture.createNestApplication();
    app.useGlobalPipes(new ValidationPipe({ transform: true, whitelist: true }));
    await app.init();
    prisma = app.get(PrismaService);
    const jwt = app.get(JwtService);
    const password = await bcrypt.hash('password123', 10);
    const mk = async (name: string, role: Role) =>
      prisma.user.create({ data: { email: `icp-${name}-${suffix}@test.com`, fullName: name, role, password, isActive: true, deviceId: `icp-${name}` } });
    const sign = (u: { id: string; email: string }, role: Role) =>
      jwt.sign({ sub: u.id, email: u.email, role, isImpersonating: false }, { secret: 'test_secret' });

    const i1 = await mk('teacher', Role.INSTRUCTOR);
    const i2 = await mk('stranger', Role.INSTRUCTOR);
    mine = i1.id;
    other = i2.id;
    token = sign(i1, Role.INSTRUCTOR);
    otherToken = sign(i2, Role.INSTRUCTOR);
    get = as(token, 'icp-teacher');
    const a = await mk('admin', Role.ADMIN);
    admin = a.id;
    adminToken = sign(a, Role.ADMIN);

    courseId = (await prisma.course.create({ data: { title: `Dynamics ${suffix}`, status: 'PUBLISHED', allowFileDownload: false } })).id;
    await prisma.courseInstructor.create({ data: { courseId, instructorId: mine } });
    chapterA = (await prisma.chapter.create({ data: { courseId, title: 'Kinematics', orderIndex: 0 } })).id;
    const goneChapter = (await prisma.chapter.create({ data: { courseId, title: 'Old chapter', orderIndex: 1, deletedAt: new Date() } })).id;
    lectureA = (await prisma.lecture.create({ data: { courseId, chapterId: chapterA, title: 'Velocity', isPublished: true } })).id;
    deletedLecture = (await prisma.lecture.create({ data: { courseId, chapterId: chapterA, title: 'Deleted one', deletedAt: new Date() } })).id;
    await prisma.lecture.create({ data: { courseId, chapterId: goneChapter, title: 'In deleted chapter' } });
    videoId = (await prisma.session.create({ data: { lectureId: lectureA, title: 'Part 1', duration: 600, videoUrl: 'https://video.test/part1.mp4' } })).id;
    await prisma.session.create({ data: { lectureId: lectureA, title: 'Removed part', deletedAt: new Date() } });
    chapterFile = (await prisma.chapterAttachment.create({ data: { chapterId: chapterA, title: 'Kinematics summary', fileUrl: 'attachments/a.pdf', type: 'PDF' } })).id;
    courseFile = (await prisma.courseAttachment.create({ data: { courseId, title: 'Formula sheet', fileUrl: 'attachments/c.pdf', type: 'SHEET' } })).id;
    lectureFile = (await prisma.attachment.create({ data: { lectureId: lectureA, title: 'Velocity notes', fileUrl: 'attachments/l.pdf', type: 'PDF' } })).id;
    deletedFile = (await prisma.attachment.create({ data: { lectureId: lectureA, title: 'Old notes', fileUrl: 'attachments/o.pdf', deletedAt: new Date() } })).id;

    // Three students: whole course (active), whole course removed by an admin, one lecture only.
    for (const name of ['Amira Full', 'Bassel Removed', 'Carma Lecture']) {
      const s = await mk(name.replace(' ', '-'), Role.STUDENT);
      students.push(s.id);
    }
    await prisma.studentCourseAccess.create({ data: { studentId: students[0], courseId } });
    await prisma.studentCourseAccess.create({ data: { studentId: students[1], courseId, expiresAt: new Date(0) } });
    await prisma.studentLectureAccess.create({ data: { studentId: students[2], lectureId: lectureA, source: LectureAccessSource.CODE, isStarted: true } });
  });

  afterAll(async () => {
    await prisma.studentCourseAccess.deleteMany({ where: { courseId } });
    await prisma.studentLectureAccess.deleteMany({ where: { studentId: { in: students } } });
    await prisma.course.delete({ where: { id: courseId } }).catch(() => undefined);
    await prisma.user.deleteMany({ where: { id: { in: [mine, other, admin, ...students] } } });
    await app.close();
  });

  it('course page lists course files and chapters with their files, and skips deleted chapters', async () => {
    const { body } = await get(`/instructor/courses/${courseId}`).expect(200);
    expect(body.attachments.map((f: any) => f.id)).toEqual([courseFile]);
    expect(body.chapters.map((c: any) => c.title)).toEqual(['Kinematics']);
    expect(body.chapters[0].attachments.map((f: any) => f.id)).toEqual([chapterFile]);
    expect(body.counts).toEqual({ chapters: 1, lectures: 1 });
    expect(body.attachments[0].fileUrl).toBeUndefined();
  });

  it('lecture list skips deleted lectures, files and videos', async () => {
    const { body } = await get(`/instructor/courses/${courseId}/lectures`).expect(200);
    expect(body.map((l: any) => l.id)).toEqual([lectureA]);
    expect(body[0].attachments.map((f: any) => f.id)).toEqual([lectureFile]);
    expect(body[0].attachments.map((f: any) => f.id)).not.toContain(deletedFile);
    expect(body[0]._count.sessions).toBe(1);
    expect(body[0].startedCount).toBe(1);
    expect(body.map((l: any) => l.id)).not.toContain(deletedLecture);
  });

  it('students show whole-course vs lecture-only access, whether it still works, and can be searched', async () => {
    const { body } = await get(`/instructor/courses/${courseId}/students?page=1&limit=20`).expect(200);
    expect(body.total).toBe(3);
    const by = (id: string) => body.data.find((s: any) => s.id === id);
    expect(by(students[0])).toMatchObject({ accessType: 'FULL', active: true });
    expect(by(students[1])).toMatchObject({ accessType: 'FULL', active: false });
    expect(by(students[2])).toMatchObject({ accessType: 'LECTURES', active: true, lecturesOpened: 1, lecturesStarted: 1 });

    const found = await get(`/instructor/courses/${courseId}/students?search=carma`).expect(200);
    expect(found.body.total).toBe(1);
    expect(found.body.data[0].id).toBe(students[2]);
  });

  it('lecture analytics include the lecture, its live videos and files', async () => {
    const { body } = await get(`/instructor/courses/${courseId}/lectures/${lectureA}/analytics`).expect(200);
    expect(body.lecture.title).toBe('Velocity');
    expect(body.lecture.chapter.title).toBe('Kinematics');
    expect(body.lecture.sessions.map((s: any) => s.title)).toEqual(['Part 1']);
    expect(body.lecture.attachments.map((f: any) => f.id)).toEqual([lectureFile]);
    await get(`/instructor/courses/${courseId}/lectures/${deletedLecture}/analytics`).expect(404);
  });

  it('an instructor not assigned to the course cannot see it or open its files', async () => {
    const stranger = as(otherToken, 'icp-stranger');
    await stranger(`/instructor/courses/${courseId}`).expect(403);
    for (const id of [chapterFile, courseFile, lectureFile]) {
      await stranger(`/attachments/${id}/view`).expect(403);
    }
  });

  it('the assigned instructor gets past the course check for every kind of file', async () => {
    for (const id of [chapterFile, courseFile, lectureFile]) {
      const res = await get(`/attachments/${id}/view`);
      expect(res.status).not.toBe(403);
      expect(res.status).not.toBe(404);
    }
    await get(`/attachments/${deletedFile}/view`).expect(404);
  });

  it('an admin who is not assigned can open the course, its lectures, files and videos', async () => {
    const adm = as(adminToken, 'icp-admin');
    const course = await adm(`/instructor/courses/${courseId}`).expect(200);
    expect(course.body.chapters[0].attachments.map((f: any) => f.id)).toEqual([chapterFile]);
    await adm(`/instructor/courses/${courseId}/lectures`).expect(200);
    await adm(`/instructor/courses/${courseId}/students`).expect(200);
    await adm(`/instructor/courses/${courseId}/lectures/${lectureA}/analytics`).expect(200);
    const list = await adm('/instructor/courses').expect(200);
    expect(list.body.map((c: any) => c.id)).toContain(courseId);
    for (const id of [chapterFile, courseFile, lectureFile]) {
      const res = await adm(`/attachments/${id}/view`);
      expect([403, 404]).not.toContain(res.status);
    }

    await request(app.getHttpServer()).post(`/lectures/${lectureA}/start-access`)
      .set('Authorization', `Bearer ${adminToken}`).expect(201);
    const token = await adm(`/lectures/sessions/${videoId}/stream-token`).expect(200);
    expect(token.body.playbackUrl).toBe('https://video.test/part1.mp4');
    // Watching as staff leaves no student access row behind.
    expect(await prisma.studentLectureAccess.count({ where: { studentId: admin } })).toBe(0);
  });

  it('an instructor still cannot watch a video in a course they are not assigned to', async () => {
    await as(otherToken, 'icp-stranger')(`/lectures/sessions/${videoId}/stream-token`).expect(403);
  });
});
