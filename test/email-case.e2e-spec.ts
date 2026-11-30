/**
 * E2E: emails ignore capital letters. Phones capitalise the first letter, so "Moaza@…" must sign in
 * to the account saved as "moaza@…" (and older accounts saved with capitals must still work).
 */
import { Test } from '@nestjs/testing';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import request from 'supertest';
import * as bcrypt from 'bcrypt';
import * as fs from 'fs';
import * as path from 'path';
import { Role } from '@prisma/client';
import { AppModule } from '../src/app.module';
import { PrismaService } from '../src/prisma/prisma.service';

jest.setTimeout(120000);

describe('Email capital letters (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  const tag = `case${Date.now()}`;
  const login = (email: string, password = 'password123') => request(app.getHttpServer()).post('/auth/login').send({ email, password });

  beforeAll(async () => {
    const mod = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = mod.createNestApplication();
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
    await app.init();
    prisma = app.get(PrismaService);
    const password = await bcrypt.hash('password123', 10);
    await prisma.user.create({ data: { fullName: 'Lower', email: `lower-${tag}@t.test`, password, role: Role.INSTRUCTOR, isActive: true } });
    // Saved before this fix, with capital letters.
    await prisma.user.create({ data: { fullName: 'Legacy', email: `Legacy-${tag}@T.test`, password, role: Role.INSTRUCTOR, isActive: true } });
  });

  afterAll(async () => {
    await prisma?.user.deleteMany({ where: { email: { contains: tag, mode: 'insensitive' } } });
    await app?.close();
  });

  it('signs in when the typed email has capital letters or spaces', async () => {
    expect((await login(`Lower-${tag}@T.TEST`)).status).toBe(200);
    expect((await login(`  lower-${tag}@t.test `)).status).toBe(200);
  });

  it('still signs in to an older account saved with capital letters', async () => {
    expect((await login(`legacy-${tag}@t.test`)).status).toBe(200);
    expect((await login(`LEGACY-${tag}@t.test`)).status).toBe(200);
  });

  it('a wrong password is still refused', async () => {
    expect((await login(`Lower-${tag}@t.test`, 'wrong-password')).status).toBe(403);
  });

  it('the migration lowercases saved emails but leaves accounts that differ only by capitals', async () => {
    const password = 'x';
    const a = await prisma.user.create({ data: { fullName: 'A', email: `Mixed-${tag}@T.test`, password } });
    const b1 = await prisma.user.create({ data: { fullName: 'B1', email: `Dup-${tag}@t.test`, password } });
    const b2 = await prisma.user.create({ data: { fullName: 'B2', email: `DUP-${tag}@t.test`, password } });
    const sql = fs.readFileSync(path.join(__dirname, '../prisma/migrations/20261130090000_lowercase_emails/migration.sql'), 'utf8');
    await prisma.$executeRawUnsafe(sql);
    expect((await prisma.user.findUnique({ where: { id: a.id } }))?.email).toBe(`mixed-${tag}@t.test`);
    expect((await prisma.user.findUnique({ where: { id: b1.id } }))?.email).toBe(`Dup-${tag}@t.test`);
    expect((await prisma.user.findUnique({ where: { id: b2.id } }))?.email).toBe(`DUP-${tag}@t.test`);
  });
});
