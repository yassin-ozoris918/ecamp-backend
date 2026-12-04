/**
 * E2E: a student can hide themselves from the leaderboard.
 *
 * Needs a disposable Postgres in DATABASE_URL (it creates and deletes its own rows).
 * Covers: the toggle endpoint (validation, role guard), hidden students missing from the
 * leaderboard for other students and admins, the hidden student's private rank in my-stats,
 * the setting in /users/me, and showing up again after turning it off.
 */
import { Test } from '@nestjs/testing';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import request from 'supertest';
import { JwtService } from '@nestjs/jwt';
import { Role } from '@prisma/client';
import { AppModule } from '../src/app.module';
import { PrismaService } from '../src/prisma/prisma.service';

jest.setTimeout(120000);

describe('Hide from leaderboard (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  const tokens: Record<string, string> = {};
  const ids: Record<string, string> = {};
  const tag = `lbvis-${Date.now()}`;
  // XP far above anything else in the test database, so these students are the top three.
  const BASE = 900_000_000;

  const as = (who: string) => ({ Authorization: `Bearer ${tokens[who]}` });
  const http = () => request(app.getHttpServer());
  const board = async (who: string) => {
    const res = await http().get('/gamification/leaderboard?limit=10').set(as(who));
    expect(res.status).toBe(200);
    return res.body as { id: string; fullName: string; xp: number }[];
  };
  const setHidden = (who: string, hideFromLeaderboard: unknown) =>
    http().patch('/gamification/leaderboard-visibility').set(as(who)).send({ hideFromLeaderboard });

  beforeAll(async () => {
    const mod = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = mod.createNestApplication();
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
    await app.init();
    prisma = app.get(PrismaService);
    const jwt = app.get(JwtService);

    const mkUser = async (key: string, role: Role, xp = 0) => {
      const u = await prisma.user.create({
        data: { fullName: `${key} ${tag}`, email: `${key}-${tag}@t.test`, password: 'x', role, educationLevel: 'UNIVERSITY', xp },
      });
      ids[key] = u.id;
      tokens[key] = jwt.sign({ sub: u.id, email: u.email, role }, { secret: process.env.JWT_ACCESS_SECRET || 'test_secret' });
    };
    await mkUser('admin', Role.ADMIN);
    await mkUser('instructor', Role.INSTRUCTOR);
    await mkUser('top', Role.STUDENT, BASE + 3);
    await mkUser('shy', Role.STUDENT, BASE + 2);
    await mkUser('third', Role.STUDENT, BASE + 1);
  });

  afterAll(async () => {
    if (prisma) await prisma.user.deleteMany({ where: { email: { endsWith: `${tag}@t.test` } } });
    await app?.close();
  });

  it('everyone is visible by default', async () => {
    const top3 = (await board('third')).slice(0, 3).map((e) => e.id);
    expect(top3).toEqual([ids.top, ids.shy, ids.third]);
    const me = await http().get('/users/me').set(as('shy'));
    expect(me.body.hideFromLeaderboard).toBe(false);
    const stats = await http().get('/gamification/my-stats').set(as('shy'));
    expect(stats.body).toMatchObject({ rank: 2, hideFromLeaderboard: false });
  });

  it('rejects a missing or non-boolean value, and non-students', async () => {
    expect((await setHidden('shy', undefined)).status).toBe(400);
    expect((await setHidden('shy', 'yes')).status).toBe(400);
    expect((await setHidden('admin', true)).status).toBe(403);
    expect((await setHidden('instructor', true)).status).toBe(403);
    expect((await http().patch('/gamification/leaderboard-visibility').send({ hideFromLeaderboard: true })).status).toBe(401);
  });

  it('a hidden student disappears from the leaderboard for other students and admins', async () => {
    const res = await setHidden('shy', true);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ hideFromLeaderboard: true });

    for (const viewer of ['third', 'top', 'admin', 'shy']) {
      const list = await board(viewer);
      expect(list.map((e) => e.id)).not.toContain(ids.shy);
      expect(JSON.stringify(list)).not.toContain(`shy ${tag}`);
    }
    expect((await board('third')).slice(0, 2).map((e) => e.id)).toEqual([ids.top, ids.third]);
  });

  it('ranks match the list, and the hidden student still sees their own place privately', async () => {
    const third = await http().get('/gamification/my-stats').set(as('third'));
    expect(third.body).toMatchObject({ rank: 2, hideFromLeaderboard: false });
    const shy = await http().get('/gamification/my-stats').set(as('shy'));
    expect(shy.body).toMatchObject({ rank: 2, hideFromLeaderboard: true, xp: BASE + 2 });
    const me = await http().get('/users/me').set(as('shy'));
    expect(me.body.hideFromLeaderboard).toBe(true);
  });

  it('admin screens still list the hidden student', async () => {
    const res = await http().get(`/admin/users?search=${encodeURIComponent(`shy ${tag}`)}`).set(as('admin'));
    expect(res.status).toBe(200);
    expect(JSON.stringify(res.body)).toContain(ids.shy);
  });

  it('turning it off brings the student back', async () => {
    const res = await setHidden('shy', false);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ hideFromLeaderboard: false });
    const top3 = (await board('third')).slice(0, 3).map((e) => e.id);
    expect(top3).toEqual([ids.top, ids.shy, ids.third]);
    const third = await http().get('/gamification/my-stats').set(as('third'));
    expect(third.body.rank).toBe(3);
  });
});
