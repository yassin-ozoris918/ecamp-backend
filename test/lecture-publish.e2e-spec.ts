/**
 * E2E: publish / unpublish single lectures.
 *
 * An unpublished lecture is hidden from students everywhere (course page, playlist, streaming, files,
 * codes, notifications) but nothing is deleted. Publishing it again announces it like a new lecture.
 */
import { Test } from '@nestjs/testing';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import request from 'supertest';
import { randomUUID } from 'crypto';
import { JwtService } from '@nestjs/jwt';
import { ActivationCodeType, CodeStatus, EducationLevel, Role } from '@prisma/client';
import { AppModule } from '../src/app.module';
import { PrismaService } from '../src/prisma/prisma.service';
import { StorageService } from '../src/storage/storage.service';
import { NotificationWorkerService } from '../src/notifications/notification-worker.service';

jest.setTimeout(120000);

describe('Publish / unpublish lectures (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let worker: NotificationWorkerService;
  const tag = `pub-${Date.now()}`;
  const ids: Record<string, string> = {};
  const tokens: Record<string, string> = {};
  const DEVICE = `dev-${tag}`;

  const http = () => request(app.getHttpServer());
  const asAdmin = { Authorization: '' };
  const student = (req: request.Test) => req.set('Authorization', `Bearer ${tokens.student}`).set('x-device-id', DEVICE);
  const publish = (lectureId: string, body: Record<string, unknown>) =>
    http().patch(`/lectures/${lectureId}/publish`).set(asAdmin).send(body);
  const syllabusLectureIds = async () => {
    const res = await student(http().get(`/progress/course/${ids.C}/syllabus`)).expect(200);
    return [...res.body.standaloneLectures, ...res.body.chapters.flatMap((c: any) => c.lectures)].map((l: any) => l.id);
  };
  const inbox = () => prisma.notification.findMany({ where: { userId: ids.student }, orderBy: { createdAt: 'asc' } });
  async function deliver() {
    await prisma.notificationEvent.updateMany({
      where: { status: 'PENDING', courseId: ids.C },
      data: { scheduledFor: new Date(Date.now() - 1000) },
    });
    await worker.processDueBatch();
  }

  beforeAll(async () => {
    const mod = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(StorageService)
      .useValue({ uploadFile: async () => `https://files.test/${randomUUID()}.pdf` })
      .compile();
    app = mod.createNestApplication();
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true }));
    await app.init();
    prisma = app.get(PrismaService);
    worker = app.get(NotificationWorkerService);
    const jwt = app.get(JwtService);
    const secret = process.env.JWT_ACCESS_SECRET || 'test_secret';

    const admin = await prisma.user.create({ data: { fullName: 'Admin', email: `admin-${tag}@t.test`, password: 'x', role: Role.ADMIN } });
    const s = await prisma.user.create({
      data: { fullName: 'Student', email: `student-${tag}@t.test`, password: 'x', role: Role.STUDENT, educationLevel: EducationLevel.UNIVERSITY, deviceId: DEVICE },
    });
    ids.admin = admin.id;
    ids.student = s.id;
    tokens.admin = jwt.sign({ sub: admin.id, email: admin.email, role: Role.ADMIN }, { secret });
    tokens.student = jwt.sign({ sub: s.id, email: s.email, role: Role.STUDENT }, { secret });
    asAdmin.Authorization = `Bearer ${tokens.admin}`;

    const c = await prisma.course.create({ data: { title: `Mechanics ${tag}`, status: 'PUBLISHED', audienceType: 'UNIVERSITY' } });
    ids.C = c.id;
    const ch = await prisma.chapter.create({ data: { courseId: c.id, title: 'Chapter 1', orderIndex: 0 } });
    ids.CH = ch.id;
    ids.LA = (await prisma.lecture.create({ data: { courseId: c.id, chapterId: ch.id, title: 'Lecture A', isPublished: true } })).id;
    ids.LB = (await prisma.lecture.create({ data: { courseId: c.id, chapterId: ch.id, title: 'Lecture B', isPublished: true, sortOrder: 1 } })).id;
    ids.SA = (await prisma.session.create({ data: { lectureId: ids.LA, title: 'Part 1', videoUrl: 'https://video.test/a.mp4' } })).id;
    await prisma.session.create({ data: { lectureId: ids.LB, title: 'Part 1', videoUrl: 'https://video.test/b.mp4' } });
    ids.FA = (await prisma.attachment.create({ data: { lectureId: ids.LA, title: 'Sheet A', fileUrl: 'https://files.test/a.pdf', type: 'PDF' } })).id;
    await prisma.studentCourseAccess.create({ data: { studentId: s.id, courseId: c.id } });

    const other = await prisma.course.create({ data: { title: `Other ${tag}`, status: 'DRAFT', audienceType: 'UNIVERSITY' } });
    ids.OTHER = other.id;
    ids.OTHER_CH = (await prisma.chapter.create({ data: { courseId: other.id, title: 'X' } })).id;
  });

  afterAll(async () => {
    if (prisma) {
      await prisma.notificationEvent.deleteMany({ where: { courseId: { in: [ids.C, ids.OTHER].filter(Boolean) } } });
      await prisma.activationCodeHistory.deleteMany({ where: { code: { startsWith: `PUB${tag}` } } });
      await prisma.activationCode.deleteMany({ where: { code: { startsWith: `PUB${tag}` } } });
      await prisma.course.deleteMany({ where: { id: { in: [ids.C, ids.OTHER].filter(Boolean) } } });
      await prisma.user.deleteMany({ where: { email: { endsWith: `${tag}@t.test` } } });
    }
    await app?.close();
  });

  it('new lectures are published by default, and the edit form cannot change it', async () => {
    const res = await http().post('/lectures').set(asAdmin).send({ courseId: ids.OTHER, title: 'Fresh lecture' }).expect(201);
    expect(res.body.isPublished).toBe(true);
    await http().put(`/lectures/${res.body.id}`).set(asAdmin).send({ title: 'Renamed', isPublished: false }).expect(200);
    expect((await prisma.lecture.findUnique({ where: { id: res.body.id } }))?.isPublished).toBe(true);
  });

  it('a copy of a hidden lecture starts published', async () => {
    const src = await prisma.lecture.create({ data: { courseId: ids.OTHER, title: 'Hidden original', isPublished: false } });
    const res = await http().post(`/content/lectures/${src.id}/copy`).set(asAdmin).send({ courseId: ids.OTHER });
    expect(res.status).toBeLessThan(300);
    const copy = await prisma.lecture.findFirst({ where: { courseId: ids.OTHER, title: 'Hidden original (copy)' } });
    expect(copy?.isPublished).toBe(true);
  });

  it('unpublishing hides a lecture from students everywhere, while admins still see it', async () => {
    // A new video is waiting to be announced; unpublishing cancels that.
    await http().post('/sessions').set(asAdmin).send({ lectureId: ids.LA, title: 'Part 2', videoUrl: 'https://video.test/a2.mp4' }).expect(201);
    expect(await prisma.notificationEvent.count({ where: { lectureId: ids.LA, status: 'PENDING' } })).toBe(1);

    const res = await publish(ids.LA, { published: false }).expect(200);
    expect(res.body).toMatchObject({ isPublished: false, changed: true, notified: false });
    expect(await prisma.notificationEvent.count({ where: { lectureId: ids.LA, status: 'PENDING' } })).toBe(0);

    expect(await syllabusLectureIds()).toEqual([ids.LB]);
    const playlist = await student(http().get(`/progress/playlist/${ids.LA}`)).expect(404);
    expect(playlist.body.code).toBe('LECTURE_UNPUBLISHED');
    await student(http().post(`/lectures/${ids.LA}/start-access`)).expect(404);
    expect((await student(http().get(`/lectures/sessions/${ids.SA}/stream-token`)).expect(404)).body.code).toBe('LECTURE_UNPUBLISHED');
    await student(http().get(`/lectures/${ids.LA}`)).expect(404);
    await student(http().get(`/sessions/lecture/${ids.LA}`)).expect(404);
    const listed = (await student(http().get(`/lectures/course/${ids.C}`)).expect(200)).body.map((l: any) => l.id);
    expect(listed).toEqual([ids.LB]);

    const files = (await student(http().get(`/attachments/student/files?courseId=${ids.C}`)).expect(200)).body;
    expect(files.find((f: any) => f.id === ids.FA)).toBeUndefined();
    expect((await student(http().get(`/attachments/lecture/${ids.LA}`)).expect(200)).body).toEqual([]);
    const view = await student(http().get(`/attachments/${ids.FA}/view`));
    expect(view.status).toBeGreaterThanOrEqual(400);

    // Admin still sees and edits it; nothing was deleted.
    const adminList = (await http().get(`/lectures/course/${ids.C}`).set(asAdmin).expect(200)).body.map((l: any) => l.id);
    expect(adminList).toEqual(expect.arrayContaining([ids.LA, ids.LB]));
    expect(await prisma.studentCourseAccess.count({ where: { studentId: ids.student, courseId: ids.C } })).toBe(1);
  });

  it('a lecture code is not spent on a hidden lecture', async () => {
    const code = `PUB${tag}-LECT`;
    await prisma.activationCode.create({ data: { code, targetType: ActivationCodeType.LECTURE, educationLevel: EducationLevel.UNIVERSITY } });
    const res = await http()
      .post('/activation-codes/redeem')
      .set('Authorization', `Bearer ${tokens.student}`)
      .send({ code, targetType: 'LECTURE', targetId: ids.LA })
      .expect(404);
    expect(res.body.code).toBe('TARGET_NOT_FOUND');
    expect((await prisma.activationCode.findUnique({ where: { code } }))?.status).toBe(CodeStatus.UNUSED);
  });

  it('a video added while the lecture is hidden is not announced', async () => {
    await http().post('/sessions').set(asAdmin).send({ lectureId: ids.LA, title: 'Part 3', videoUrl: 'https://video.test/a3.mp4' }).expect(201);
    await deliver();
    expect(await inbox()).toHaveLength(0);
  });

  it('publishing again announces it to students like a newly released lecture', async () => {
    const res = await publish(ids.LA, { published: true }).expect(200);
    expect(res.body).toMatchObject({ isPublished: true, changed: true, notified: true });
    await deliver();
    const items = await inbox();
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ type: 'LECTURE_ADDED', link: `/lecture/${ids.LA}` });
    expect(items[0].params).toMatchObject({ lectureTitle: 'Lecture A' });

    expect(await syllabusLectureIds()).toEqual([ids.LA, ids.LB]);
    await student(http().get(`/progress/playlist/${ids.LA}`)).expect(200);

    // Publishing an already-published lecture changes nothing and sends nothing.
    expect((await publish(ids.LA, { published: true }).expect(200)).body).toMatchObject({ changed: false, notified: false });
  });

  it('can publish without notifying', async () => {
    await publish(ids.LB, { published: false }).expect(200);
    const res = await publish(ids.LB, { published: true, notify: false }).expect(200);
    expect(res.body).toMatchObject({ changed: true, notified: false });
    expect(await prisma.notificationEvent.count({ where: { lectureId: ids.LB, status: 'PENDING' } })).toBe(0);
  });

  it('end of term: unpublish every lecture of a course at once, then bring them back one by one', async () => {
    const off = await http().post('/lectures/publish-many').set(asAdmin).send({ courseId: ids.C, published: false }).expect(200);
    expect(off.body).toEqual({ changed: 2, notified: 0 });
    expect(await syllabusLectureIds()).toEqual([]);

    await publish(ids.LB, { published: true }).expect(200);
    expect(await syllabusLectureIds()).toEqual([ids.LB]);

    // Whole chapter back at once, with notifications.
    const on = await http().post('/lectures/publish-many').set(asAdmin).send({ courseId: ids.C, chapterId: ids.CH, published: true }).expect(200);
    expect(on.body).toEqual({ changed: 1, notified: 1 });
    expect(await syllabusLectureIds()).toEqual([ids.LA, ids.LB]);
  });

  it('rejects a chapter from another course, and students cannot publish', async () => {
    await http().post('/lectures/publish-many').set(asAdmin).send({ courseId: ids.C, chapterId: ids.OTHER_CH, published: false }).expect(404);
    await student(http().patch(`/lectures/${ids.LA}/publish`)).send({ published: false }).expect(403);
    await student(http().post('/lectures/publish-many')).send({ courseId: ids.C, published: false }).expect(403);
  });
});
