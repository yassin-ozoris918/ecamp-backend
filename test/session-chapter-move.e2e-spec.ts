/**
 * E2E: reorder chapters inside a course, and move a video session to another lecture
 * (same chapter, another chapter, another course).
 */
import { Test } from '@nestjs/testing';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import request from 'supertest';
import { JwtService } from '@nestjs/jwt';
import { EducationLevel, Role } from '@prisma/client';
import { AppModule } from '../src/app.module';
import { PrismaService } from '../src/prisma/prisma.service';

jest.setTimeout(120000);

describe('Chapter reorder and session move (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  const tag = `mv-${Date.now()}`;
  const ids: Record<string, string> = {};
  const auth: Record<string, string> = {};
  const http = () => request(app.getHttpServer());

  beforeAll(async () => {
    const mod = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = mod.createNestApplication();
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
    await app.init();
    prisma = app.get(PrismaService);
    const jwt = app.get(JwtService);
    const secret = process.env.JWT_ACCESS_SECRET || 'test_secret';
    for (const [k, role] of [['admin', Role.ADMIN], ['student', Role.STUDENT]] as const) {
      const u = await prisma.user.create({ data: { fullName: k, email: `${k}-${tag}@t.test`, password: 'x', role, educationLevel: EducationLevel.UNIVERSITY } });
      ids[k] = u.id;
      auth[k] = `Bearer ${jwt.sign({ sub: u.id, email: u.email, role }, { secret })}`;
    }
    const a = await prisma.course.create({ data: { title: `Course A ${tag}`, status: 'PUBLISHED', audienceType: 'UNIVERSITY' } });
    const b = await prisma.course.create({ data: { title: `Course B ${tag}`, status: 'PUBLISHED', audienceType: 'UNIVERSITY' } });
    const m = await prisma.course.create({ data: { title: `Sheets ${tag}`, status: 'PUBLISHED', type: 'MATERIALS_ONLY', audienceType: 'UNIVERSITY' } });
    Object.assign(ids, { A: a.id, B: b.id, M: m.id });
    ids.CH1 = (await prisma.chapter.create({ data: { courseId: a.id, title: 'Ch 1', orderIndex: 0 } })).id;
    ids.CH2 = (await prisma.chapter.create({ data: { courseId: a.id, title: 'Ch 2', orderIndex: 1 } })).id;
    ids.CH3 = (await prisma.chapter.create({ data: { courseId: a.id, title: 'Ch 3', orderIndex: 2 } })).id;
    ids.L1 = (await prisma.lecture.create({ data: { courseId: a.id, chapterId: ids.CH1, title: 'L1' } })).id;
    ids.L1b = (await prisma.lecture.create({ data: { courseId: a.id, chapterId: ids.CH1, title: 'L1b', sortOrder: 1 } })).id;
    ids.L2 = (await prisma.lecture.create({ data: { courseId: a.id, chapterId: ids.CH2, title: 'L2' } })).id;
    ids.LB = (await prisma.lecture.create({ data: { courseId: b.id, title: 'LB' } })).id;
    ids.LM = (await prisma.lecture.create({ data: { courseId: m.id, title: 'LM' } })).id;
    ids.S1 = (await prisma.session.create({ data: { lectureId: ids.L1, title: 'Part 1', videoUrl: 'https://v.test/1', sortOrder: 0 } })).id;
    ids.S2 = (await prisma.session.create({ data: { lectureId: ids.L1, title: 'Part 2', videoUrl: 'https://v.test/2', sortOrder: 1 } })).id;
    await prisma.session.create({ data: { lectureId: ids.L2, title: 'L2 part', videoUrl: 'https://v.test/3', sortOrder: 0 } });
    await prisma.quiz.create({ data: { lectureId: ids.L2, title: 'L2 quiz', sortOrder: 4 } });
    await prisma.sessionProgress.create({ data: { studentId: ids.student, sessionId: ids.S1, isCompleted: true, completedAt: new Date() } });
  });

  afterAll(async () => {
    if (prisma) {
      await prisma.notificationEvent.deleteMany({ where: { courseId: { in: [ids.A, ids.B, ids.M].filter(Boolean) } } });
      await prisma.course.deleteMany({ where: { id: { in: [ids.A, ids.B, ids.M].filter(Boolean) } } });
      await prisma.user.deleteMany({ where: { email: { endsWith: `${tag}@t.test` } } });
    }
    await app?.close();
  });

  const move = (sessionId: string, lectureId: string, who = 'admin') =>
    http().post(`/content/sessions/${sessionId}/move`).set('Authorization', auth[who]).send({ lectureId });

  it('reorders chapters inside a course', async () => {
    await http()
      .post('/reorder')
      .set('Authorization', auth.admin)
      .send({ entityType: 'chapter', parentId: ids.A, items: [{ id: ids.CH3, orderIndex: 0 }, { id: ids.CH1, orderIndex: 1 }, { id: ids.CH2, orderIndex: 2 }] })
      .expect((r) => expect(r.status).toBeLessThan(300));
    const res = await http().get(`/courses/${ids.A}/builder`).set('Authorization', auth.admin).expect(200);
    expect(res.body.chapters.map((c: any) => c.id)).toEqual([ids.CH3, ids.CH1, ids.CH2]);
  });

  it('moves a session to a lecture in the same chapter, keeping student progress', async () => {
    const res = await move(ids.S2, ids.L1b).expect(200);
    expect(res.body).toMatchObject({ moved: true, movedToAnotherCourse: false, toLecture: 'L1b' });
    expect((await prisma.session.findUnique({ where: { id: ids.S2 } }))?.lectureId).toBe(ids.L1b);
  });

  it('moves a session to another chapter, at the end after sessions and quizzes', async () => {
    await move(ids.S1, ids.L2).expect(200);
    const s = await prisma.session.findUnique({ where: { id: ids.S1 } });
    expect(s).toMatchObject({ lectureId: ids.L2, sortOrder: 5 });
    expect(await prisma.sessionProgress.count({ where: { sessionId: ids.S1, studentId: ids.student, isCompleted: true } })).toBe(1);
  });

  it('moving to the lecture it is already in changes nothing', async () => {
    const res = await move(ids.S1, ids.L2).expect(200);
    expect(res.body.moved).toBe(false);
  });

  it('moves a session to another course: running playback stops, pending notification is cancelled', async () => {
    await prisma.playbackSession.create({ data: { studentId: ids.student, sessionId: ids.S1, expiresAt: new Date(Date.now() + 3600_000) } });
    await prisma.notificationEvent.create({
      data: { type: 'SESSION_ADDED', dedupeKey: `VIDEO:${ids.S1}`, groupKey: `VIDEO:${ids.L2}`, courseId: ids.A, lectureId: ids.L2, targetId: ids.S1, itemTitle: 'Part 1', scheduledFor: new Date(Date.now() + 60_000) },
    });
    const res = await move(ids.S1, ids.LB).expect(200);
    expect(res.body.movedToAnotherCourse).toBe(true);
    expect((await prisma.session.findUnique({ where: { id: ids.S1 } }))?.lectureId).toBe(ids.LB);
    const pb = await prisma.playbackSession.findFirst({ where: { sessionId: ids.S1 } });
    expect(pb!.expiresAt.getTime()).toBeLessThan(Date.now());
    expect(await prisma.notificationEvent.count({ where: { targetId: ids.S1, status: 'PENDING' } })).toBe(0);
  });

  it('refuses a materials-only course, an unknown lecture and non-admins', async () => {
    expect((await move(ids.S1, ids.LM).expect(400)).body.message).toMatch(/materials-only/);
    await move(ids.S1, '00000000-0000-4000-8000-000000000000').expect(404);
    await move(ids.S1, ids.L1, 'student').expect(403);
  });
});
