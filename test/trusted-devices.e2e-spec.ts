/**
 * E2E: trusted devices. Browsers are simulated with real P-256 keys (like WebCrypto) signing
 * "purpose|ts|nonce", so signature checks, replay protection and token binding are exercised for real.
 * Needs a disposable Postgres in DATABASE_URL.
 */
import { Test } from '@nestjs/testing';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import request from 'supertest';
import { JwtService } from '@nestjs/jwt';
import { generateKeyPairSync, randomBytes, randomUUID, sign, type KeyObject } from 'crypto';
import * as bcrypt from 'bcrypt';
import { Role } from '@prisma/client';
import { AppModule } from '../src/app.module';
import { PrismaService } from '../src/prisma/prisma.service';
import { ViewLimitService } from '../src/sessions/view-limit.service';

jest.setTimeout(180000);

class FakeBrowser {
  private priv: KeyObject;
  jwk: Record<string, string>;
  constructor(public ua: string) {
    const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
    this.priv = privateKey;
    const j = publicKey.export({ format: 'jwk' }) as Record<string, string>;
    this.jwk = { kty: j.kty, crv: j.crv, x: j.x, y: j.y };
  }
  proof(purpose: string, ts = Date.now()) {
    const nonce = randomBytes(16).toString('base64url');
    const sig = sign('sha256', Buffer.from(`${purpose}|${ts}|${nonce}`), { key: this.priv, dsaEncoding: 'ieee-p1363' }).toString('base64url');
    return { ts, nonce, sig };
  }
  device(purpose: string, signals: object, extra: object = {}) {
    return { signals, key: { jwk: this.jwk, proof: this.proof(purpose) }, legacyId: null, legacyFresh: null, ...extra };
  }
}

const LAPTOP = { v: 1, os: 'Windows', platform: 'Windows', mobile: false, cores: 8, memory: 8, screen: '1920x1080', colorDepth: 24, touch: 0, tz: 'Africa/Cairo', gpu: 'Intel Iris Xe Graphics', gpuVendor: 'intel', model: null };
// Same laptop in Firefox on an external monitor: memory hidden, other screen size, dGPU in use.
const LAPTOP_FIREFOX = { ...LAPTOP, memory: null, screen: '2560x1440', gpu: 'Intel UHD Graphics', gpuVendor: 'intel' };
const PHONE = { v: 1, os: 'Android', platform: 'Android', mobile: true, cores: 8, memory: 4, screen: '915x412', colorDepth: 24, touch: 5, tz: 'Africa/Cairo', gpu: 'Adreno (TM) 619', gpuVendor: 'qualcomm', model: 'SM-A525F' };
const OTHER_LAPTOP = { ...LAPTOP, cores: 16, screen: '1366x768', gpu: 'NVIDIA GeForce RTX 3060', gpuVendor: 'nvidia', tz: 'Europe/London' };

const CHROME = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36';
const EDGE = `${CHROME} Edg/131.0`;
const FIREFOX = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:133.0) Gecko/20100101 Firefox/133.0';
const ANDROID = 'Mozilla/5.0 (Linux; Android 14; SM-A525F) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Mobile Safari/537.36';

describe('Trusted devices (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let jwt: JwtService;
  const tag = `dev-${Date.now()}`;
  const password = 'Secret#123';
  let adminToken = '';
  const http = () => request(app.getHttpServer());
  const decode = (t: string) => JSON.parse(Buffer.from(t.split('.')[1], 'base64url').toString());

  const makeStudent = async (key: string, extra: object = {}) =>
    prisma.user.create({ data: { fullName: key, email: `${key}-${tag}@t.test`, password: await bcrypt.hash(password, 4), role: Role.STUDENT, ...extra } });
  // Each sign-in from its own address so the 5-per-minute login limit doesn't interfere.
  let ipCounter = 1;
  const nextIp = () => `10.0.${Math.floor(ipCounter / 250)}.${(ipCounter++ % 250) + 1}`;
  const login = (email: string, device: object | undefined, ua: string, header = 'hdr') =>
    http()
      .post('/auth/login')
      .set('user-agent', ua)
      .set('x-device-id', header)
      .set('x-forwarded-for', nextIp())
      .send({ email, password, ...(device ? { device } : {}) });

  beforeAll(async () => {
    const mod = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = mod.createNestApplication();
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true }));
    app.getHttpAdapter().getInstance().set('trust proxy', true);
    await app.init();
    prisma = app.get(PrismaService);
    jwt = app.get(JwtService);
    const admin = await prisma.user.create({ data: { fullName: 'admin', email: `admin-${tag}@t.test`, password: 'x', role: Role.ADMIN } });
    adminToken = jwt.sign({ sub: admin.id, email: admin.email, role: Role.ADMIN }, { secret: process.env.JWT_ACCESS_SECRET || 'test_secret' });
  });

  afterAll(async () => {
    if (prisma) {
      await prisma.course.deleteMany({ where: { title: { endsWith: tag } } });
      await prisma.user.deleteMany({ where: { email: { endsWith: `${tag}@t.test` } } });
    }
    await app?.close();
  });

  it('links the first device, then lets other browsers on the same laptop in, and blocks other machines', async () => {
    const s = await makeStudent('alice');
    const chrome = new FakeBrowser(CHROME);

    const first = await login(s.email, chrome.device('login', LAPTOP), CHROME).expect(200);
    const claims = decode(first.body.accessToken);
    expect(claims.bid).toBeTruthy();
    expect(claims.did).toBeTruthy();
    expect(await prisma.studentDevice.count({ where: { studentId: s.id, status: 'ACTIVE' } })).toBe(1);

    // Same browser again
    await login(s.email, chrome.device('login', LAPTOP), CHROME).expect(200);

    // Edge and Firefox on the same laptop (Firefox on an external monitor) → added automatically
    const edge = new FakeBrowser(EDGE);
    const firefox = new FakeBrowser(FIREFOX);
    await login(s.email, edge.device('login', LAPTOP), EDGE).expect(200);
    const ff = await login(s.email, firefox.device('login', LAPTOP_FIREFOX), FIREFOX).expect(200);
    expect(decode(ff.body.accessToken).bid).not.toBe(claims.bid);
    expect(await prisma.deviceBrowser.count({ where: { studentId: s.id, revokedAt: null } })).toBe(3);

    // Signing in on Edge did not sign Chrome out: Chrome's refresh token still works
    const refreshed = await http()
      .post('/auth/refresh')
      .set('Authorization', `Bearer ${first.body.refreshToken}`)
      .send({ device: { key: { proof: chrome.proof('refresh') } } })
      .expect(200);
    expect(decode(refreshed.body.accessToken).bid).toBe(claims.bid);

    // A different laptop → blocked, with what to use instead and a change token
    const other = new FakeBrowser(CHROME);
    const blocked = await login(s.email, other.device('login', OTHER_LAPTOP), CHROME).expect(403);
    expect(blocked.body).toMatchObject({ code: 'UNRECOGNIZED_DEVICE', reason: 'other_device', pendingRequest: false });
    expect(blocked.body.registeredDevice.label).toBe('Windows computer · Intel Iris Xe Graphics');
    expect(blocked.body.changeToken).toBeTruthy();

    // A phone → blocked
    await login(s.email, new FakeBrowser(ANDROID).device('login', PHONE), ANDROID).expect(403);

    // A 4th browser on clearly the same laptop (incognito, cleared data) → the browser unused the
    // longest is signed out and replaced; the student is never locked out of their own laptop.
    const lru = await prisma.deviceBrowser.findFirst({ where: { studentId: s.id, revokedAt: null }, orderBy: { lastSeenAt: 'asc' } });
    const fourth = await login(s.email, new FakeBrowser(CHROME).device('login', LAPTOP), CHROME).expect(200);
    expect(decode(fourth.body.accessToken).bid).toBeTruthy();
    expect(await prisma.deviceBrowser.count({ where: { studentId: s.id, revokedAt: null } })).toBe(3);
    expect((await prisma.deviceBrowser.findUnique({ where: { id: lru!.id } }))?.revokedAt).not.toBeNull();
    const attempt = await prisma.deviceLoginAttempt.findFirst({ where: { studentId: s.id }, orderBy: { createdAt: 'desc' } });
    expect(attempt?.reason).toBe('replaced_oldest_browser');

    // …but a 4th browser that only probably matches (other screen, other GPU) still needs approval
    const probable = await login(s.email, new FakeBrowser(FIREFOX).device('login', LAPTOP_FIREFOX), FIREFOX).expect(403);
    expect(probable.body.reason).toBe('needs_approval');
  });

  it('rejects forged and replayed proofs, and refresh without a valid proof', async () => {
    const s = await makeStudent('bob');
    const chrome = new FakeBrowser(CHROME);
    const ok = await login(s.email, chrome.device('login', LAPTOP), CHROME).expect(200);

    // Copying the public key but signing with another key (someone "copying the device") → not accepted as that browser
    const thief = new FakeBrowser(CHROME);
    const forged = { signals: LAPTOP, key: { jwk: chrome.jwk, proof: thief.proof('login') } };
    const res = await login(s.email, forged, CHROME).expect(403);
    expect(res.body.reason).toBe('needs_approval');
    const attempt = await prisma.deviceLoginAttempt.findFirst({ where: { studentId: s.id }, orderBy: { createdAt: 'desc' } });
    expect(attempt!.reason).toBe('bad_proof');

    // Replaying a captured proof
    const device = chrome.device('login', LAPTOP);
    await login(s.email, device, CHROME).expect(200);
    await login(s.email, device, CHROME).expect(403);

    // Old proof (10 minutes)
    await login(s.email, { signals: LAPTOP, key: { jwk: chrome.jwk, proof: chrome.proof('login', Date.now() - 600000) } }, CHROME).expect(403);

    // Refresh needs this browser's signature
    await http().post('/auth/refresh').set('Authorization', `Bearer ${ok.body.refreshToken}`).send({}).expect(403);
    await http()
      .post('/auth/refresh')
      .set('Authorization', `Bearer ${ok.body.refreshToken}`)
      .send({ device: { key: { proof: thief.proof('refresh') } } })
      .expect(403);
  });

  it('device change request → admin approves → the old device stops working at once', async () => {
    const s = await makeStudent('carol');
    const oldBrowser = new FakeBrowser(CHROME);
    const oldLogin = await login(s.email, oldBrowser.device('login', LAPTOP), CHROME).expect(200);
    await http().get('/users/me').set('Authorization', `Bearer ${oldLogin.body.accessToken}`).expect(200);

    const phone = new FakeBrowser(ANDROID);
    const blocked = await login(s.email, phone.device('login', PHONE), ANDROID).expect(403);
    await http().post('/devices/change-request').set('x-forwarded-for', nextIp()).send({ changeToken: 'nope' }).expect(403);
    await http().post('/devices/change-request').set('x-forwarded-for', nextIp()).send({ changeToken: blocked.body.changeToken, note: 'New phone' }).expect(200);

    // Shows as pending on the next blocked attempt and for the admin
    const again = await login(s.email, phone.device('login', PHONE), ANDROID).expect(403);
    expect(again.body.pendingRequest).toBe(true);
    await http().get('/admin/devices/requests').set('Authorization', `Bearer ${tokenFor(s)}`).expect(403);
    const list = await http().get('/admin/devices/requests').set('Authorization', `Bearer ${adminToken}`).expect(200);
    const req = list.body.find((r: any) => r.student.id === s.id);
    expect(req).toMatchObject({ label: 'Android phone · SM-A525F', note: 'New phone', hasKey: true, currentDevice: { label: 'Windows computer · Intel Iris Xe Graphics' } });

    await http().post(`/admin/devices/requests/${req.id}/approve`).set('Authorization', `Bearer ${adminToken}`).send({}).expect(201);
    await http().post(`/admin/devices/requests/${req.id}/approve`).set('Authorization', `Bearer ${adminToken}`).send({}).expect(400);

    // Old laptop: its access token is refused right away, and it can't sign in
    const revoked = await http().get('/users/me').set('Authorization', `Bearer ${oldLogin.body.accessToken}`).expect(401);
    expect(revoked.body.code).toBe('DEVICE_REVOKED');
    await login(s.email, oldBrowser.device('login', LAPTOP), CHROME).expect(403);
    // New phone: signs in straight away with the browser that asked
    await login(s.email, phone.device('login', PHONE), ANDROID).expect(200);
  });

  it('upgrades students linked by the old single-hash system without locking them out', async () => {
    const s = await makeStudent('dave', { deviceId: 'abc123' });
    const chrome = new FakeBrowser(CHROME);
    // Wrong old id → still blocked (we can't compare hardware for the old link)
    await login(s.email, chrome.device('login', LAPTOP, { legacyId: 'zzz' }), CHROME, 'zzz').expect(403);
    // Matching old id (cached in this browser) → upgraded to a trusted device
    const ok = await login(s.email, chrome.device('login', LAPTOP, { legacyId: 'abc123' }), CHROME, 'abc123').expect(200);
    expect(decode(ok.body.accessToken).bid).toBeTruthy();
    const dev = await prisma.studentDevice.findFirst({ where: { studentId: s.id, status: 'ACTIVE' } });
    expect(dev!.legacyId).toBe('abc123');

    // An old app version (no device details, only the header) keeps working on that device
    const legacy = await login(s.email, undefined, CHROME, 'abc123').expect(200);
    expect(decode(legacy.body.accessToken).bid).toBeUndefined();
    await login(s.email, undefined, CHROME, 'other').expect(403);
  });

  it('admin reset clears the device; demo accounts are never restricted', async () => {
    const s = await makeStudent('erin');
    const b = new FakeBrowser(CHROME);
    await login(s.email, b.device('login', LAPTOP), CHROME).expect(200);
    await http().post(`/admin/devices/students/${s.id}/reset`).set('Authorization', `Bearer ${adminToken}`).expect(201);
    expect(await prisma.studentDevice.count({ where: { studentId: s.id, status: 'ACTIVE' } })).toBe(0);
    await login(s.email, new FakeBrowser(ANDROID).device('login', PHONE), ANDROID).expect(200); // links the new device

    const demo = await makeStudent('demo', { isDemo: true });
    await login(demo.email, undefined, CHROME, '').expect(200);
  });

  it('after an admin reset, the same browser signs in again (its old key is reused, not duplicated)', async () => {
    const s = await makeStudent('gina');
    const b = new FakeBrowser(CHROME);
    await login(s.email, b.device('login', LAPTOP), CHROME).expect(200);
    await http().post(`/admin/devices/students/${s.id}/reset`).set('Authorization', `Bearer ${adminToken}`).expect(201);
    const again = await login(s.email, b.device('login', LAPTOP), CHROME).expect(200);
    expect(decode(again.body.accessToken).bid).toBeTruthy();
    expect(await prisma.deviceBrowser.count({ where: { studentId: s.id } })).toBe(1);
    expect(await prisma.deviceBrowser.count({ where: { studentId: s.id, revokedAt: null } })).toBe(1);
    // The browser is attached to the newly linked device
    const dev = await prisma.studentDevice.findFirst({ where: { studentId: s.id, status: 'ACTIVE' } });
    expect((await prisma.deviceBrowser.findFirst({ where: { studentId: s.id } }))?.deviceId).toBe(dev!.id);
  });

  it('a computer with a wrong clock is asked to re-sign with the server time, not treated as another browser', async () => {
    const s = await makeStudent('hana');
    const b = new FakeBrowser(CHROME);
    const first = await login(s.email, b.device('login', LAPTOP), CHROME).expect(200);
    const bid = decode(first.body.accessToken).bid;

    // Same browser, laptop clock 12 hours behind
    const skewed = { signals: LAPTOP, key: { jwk: b.jwk, proof: b.proof('login', Date.now() - 12 * 3600_000) } };
    const res = await login(s.email, skewed, CHROME).expect(403);
    expect(res.body).toMatchObject({ code: 'DEVICE_CLOCK' });
    expect(Math.abs(res.body.serverTime - Date.now())).toBeLessThan(60_000);
    expect(await prisma.deviceLoginAttempt.count({ where: { studentId: s.id, reason: 'bad_proof' } })).toBe(0);

    // The browser re-signs using the server time → recognised as the same browser
    const again = await login(s.email, b.device('login', LAPTOP), CHROME).expect(200);
    expect(decode(again.body.accessToken).bid).toBe(bid);

    // Login renewal with a wrong clock gets the same answer instead of a sign-out
    const r = await http()
      .post('/auth/refresh')
      .set('Authorization', `Bearer ${again.body.refreshToken}`)
      .send({ device: { key: { proof: b.proof('refresh', Date.now() + 12 * 3600_000) } } })
      .expect(403);
    expect(r.body.code).toBe('DEVICE_CLOCK');

    // Someone else's key with a wrong clock is still just a stranger
    const stranger = new FakeBrowser(CHROME);
    const forged = { signals: LAPTOP, key: { jwk: b.jwk, proof: stranger.proof('login', Date.now() - 12 * 3600_000) } };
    expect((await login(s.email, forged, CHROME).expect(403)).body.code).toBe('UNRECOGNIZED_DEVICE');
  });

  it('tells the student why: other device, similar device, or unverified browser', async () => {
    const s = await makeStudent('ivy');
    await login(s.email, new FakeBrowser(CHROME).device('login', LAPTOP), CHROME).expect(200);
    expect((await login(s.email, new FakeBrowser(CHROME).device('login', OTHER_LAPTOP), CHROME).expect(403)).body.detail).toBe('other_device');
    expect((await login(s.email, new FakeBrowser(ANDROID).device('login', PHONE), ANDROID).expect(403)).body.detail).toBe('other_device');
    // Proof signed by a different key than the one sent
    const b = new FakeBrowser(CHROME);
    const bad = { signals: LAPTOP, key: { jwk: b.jwk, proof: new FakeBrowser(CHROME).proof('login') } };
    expect((await login(s.email, bad, CHROME).expect(403)).body.detail).toBe('unverified_browser');
    // Fill the 3 browsers, then a merely similar machine
    await login(s.email, new FakeBrowser(EDGE).device('login', LAPTOP), EDGE).expect(200);
    await login(s.email, new FakeBrowser(FIREFOX).device('login', LAPTOP), FIREFOX).expect(200);
    expect((await login(s.email, new FakeBrowser(FIREFOX).device('login', LAPTOP_FIREFOX), FIREFOX).expect(403)).body.detail).toBe('similar_device');
  });

  it('a browser replaced by another one on the same device is told to just sign in again', async () => {
    const s = await makeStudent('jill');
    const first = new FakeBrowser(CHROME);
    const firstLogin = await login(s.email, first.device('login', LAPTOP), CHROME).expect(200);
    await login(s.email, new FakeBrowser(EDGE).device('login', LAPTOP), EDGE).expect(200);
    await login(s.email, new FakeBrowser(CHROME).device('login', LAPTOP), CHROME).expect(200);
    await prisma.deviceBrowser.updateMany({ where: { id: decode(firstLogin.body.accessToken).bid }, data: { lastSeenAt: new Date(Date.now() - 86400_000) } });
    await login(s.email, new FakeBrowser(CHROME).device('login', LAPTOP), CHROME).expect(200); // 4th → replaces the first
    const r = await http()
      .post('/auth/refresh')
      .set('Authorization', `Bearer ${firstLogin.body.refreshToken}`)
      .send({ device: { key: { proof: first.proof('refresh') } } })
      .expect(403);
    expect(r.body.code).toBe('BROWSER_SIGNED_OUT');
    // …and signing in again from it works (it replaces the next least-used browser)
    await login(s.email, first.device('login', LAPTOP), CHROME).expect(200);
  });

  it('a browser signed out to make room comes back without approval, even on a probable hardware match', async () => {
    const s = await makeStudent('kate');
    const firefox = new FakeBrowser(FIREFOX);
    await login(s.email, new FakeBrowser(CHROME).device('login', LAPTOP), CHROME).expect(200);
    const ff = await login(s.email, firefox.device('login', LAPTOP_FIREFOX), FIREFOX).expect(200); // probable match, added
    await login(s.email, new FakeBrowser(EDGE).device('login', LAPTOP), EDGE).expect(200);
    await prisma.deviceBrowser.updateMany({ where: { id: decode(ff.body.accessToken).bid }, data: { lastSeenAt: new Date(Date.now() - 86400_000) } });
    await login(s.email, new FakeBrowser(CHROME).device('login', LAPTOP), CHROME).expect(200); // replaces Firefox
    expect((await prisma.deviceBrowser.findUnique({ where: { id: decode(ff.body.accessToken).bid } }))?.revokedAt).not.toBeNull();

    // Firefox comes back: its key proves it was trusted on this device → let in, not "needs approval"
    const back = await login(s.email, firefox.device('login', LAPTOP_FIREFOX), FIREFOX).expect(200);
    expect(decode(back.body.accessToken).bid).toBe(decode(ff.body.accessToken).bid);
    expect(await prisma.deviceBrowser.count({ where: { studentId: s.id, revokedAt: null } })).toBe(3);
    const attempt = await prisma.deviceLoginAttempt.findFirst({ where: { studentId: s.id }, orderBy: { createdAt: 'desc' } });
    expect(attempt?.reason).toBe('returning_browser');
  });

  it('an Android tablet in "desktop site" mode is still the same tablet; the phone is not', async () => {
    const s = await makeStudent('lina');
    const TABLET = { ...PHONE, mobile: false, screen: '2000x1200', gpu: 'Mali-G52', gpuVendor: 'arm', model: 'SM-T505N' };
    const TABLET_DESKTOP_MODE = { ...TABLET, os: 'Linux', platform: 'Linux', model: null };
    const TAB_UA = 'Mozilla/5.0 (Linux; Android 13; SM-T505N) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36';
    const DESKTOP_UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36';
    await login(s.email, new FakeBrowser(TAB_UA).device('login', TABLET), TAB_UA).expect(200);
    await login(s.email, new FakeBrowser(DESKTOP_UA).device('login', TABLET_DESKTOP_MODE), DESKTOP_UA).expect(200);
    const blocked = await login(s.email, new FakeBrowser(ANDROID).device('login', PHONE), ANDROID).expect(403);
    expect(blocked.body.detail).toBe('other_device');
    expect(blocked.body.registeredDevice.label).toBe('Android tablet · SM-T505N');
  });

  it('one device streaming at a time', async () => {
    const s = await makeStudent('frank');
    const course = await prisma.course.create({ data: { title: `C ${tag}` } });
    const lecture = await prisma.lecture.create({ data: { courseId: course.id, title: 'L', orderIndex: 0 } });
    const session = await prisma.session.create({ data: { lectureId: lecture.id, title: 'S', videoUrl: 'https://x.test/v.mp4' } as any });
    const views = app.get(ViewLimitService);
    const a1 = await views.createPlaybackSession(session.id, s.id, 'browser-a');
    const a2 = await views.createPlaybackSession(session.id, s.id, 'browser-a'); // second tab, same browser
    expect((await views.heartbeat(a1, s.id)).active).toBe(true);
    const b1 = await views.createPlaybackSession(session.id, s.id, 'browser-b'); // another browser starts
    expect(await views.heartbeat(a1, s.id)).toEqual({ active: false, reason: 'playing_elsewhere' });
    expect((await views.heartbeat(a2, s.id)).active).toBe(false);
    expect((await views.heartbeat(b1, s.id)).active).toBe(true);
  });

  it('admin overview, suspicious list, attempts and student detail', async () => {
    const ov = await http().get('/admin/devices/overview').set('Authorization', `Bearer ${adminToken}`).expect(200);
    expect(ov.body.blocked24h).toBeGreaterThanOrEqual(3);
    const sus = await http().get('/admin/devices/suspicious').set('Authorization', `Bearer ${adminToken}`).expect(200);
    const alice = sus.body.find((r: any) => r.student?.email === `alice-${tag}@t.test`);
    expect(alice.reasons.map((r: any) => r.code)).toContain('blocked_attempts');
    const bob = sus.body.find((r: any) => r.student?.email === `bob-${tag}@t.test`);
    expect(bob.reasons.map((r: any) => r.code)).toContain('bad_proof');
    const attempts = await http().get('/admin/devices/attempts?outcome=problems&search=alice').set('Authorization', `Bearer ${adminToken}`).expect(200);
    expect(attempts.body.total).toBeGreaterThanOrEqual(3);
    const aliceId = alice.studentId;
    const detail = await http().get(`/admin/devices/students/${aliceId}`).set('Authorization', `Bearer ${adminToken}`).expect(200);
    // 3 active browsers + the one replaced by the 4th sign-in on the same laptop.
    expect(detail.body.activeDevice.browsers).toHaveLength(4);
    expect(detail.body.activeDevice.browsers.filter((b: any) => !b.revokedAt)).toHaveLength(3);
    const edge = detail.body.activeDevice.browsers.find((b: any) => !b.revokedAt && b.name !== 'Chrome') ?? detail.body.activeDevice.browsers.find((b: any) => !b.revokedAt);
    await http().post(`/admin/devices/browsers/${edge.id}/revoke`).set('Authorization', `Bearer ${adminToken}`).expect(201);
    const after = await http().get(`/admin/devices/students/${aliceId}`).set('Authorization', `Bearer ${adminToken}`).expect(200);
    expect(after.body.activeDevice.browsers.find((b: any) => b.id === edge.id).revokedAt).toBeTruthy();
  });

  it('PDF report: full device record for many students in one call, admins only, size-limited', async () => {
    const alice = await prisma.user.findUniqueOrThrow({ where: { email: `alice-${tag}@t.test` } });
    const carol = await prisma.user.findUniqueOrThrow({ where: { email: `carol-${tag}@t.test` } });
    const carolReq = await prisma.deviceChangeRequest.findFirstOrThrow({ where: { studentId: carol.id } });
    const frank = await prisma.user.findUniqueOrThrow({ where: { email: `frank-${tag}@t.test` } });
    await prisma.playbackSession.updateMany({ where: { studentId: frank.id }, data: { tamperCount: 2, lastTamperAt: new Date(), lastTamperKind: 'watermark_hidden' } });

    // Not for students, nor without signing in
    await http().post('/admin/devices/report').send({ studentIds: [alice.id] }).expect(401);
    await http().post('/admin/devices/report').set('Authorization', `Bearer ${tokenFor(alice)}`).send({ studentIds: [alice.id] }).expect(403);
    // Bad ids, empty, and too many are refused
    const auth = { Authorization: `Bearer ${adminToken}` };
    await http().post('/admin/devices/report').set(auth).send({ studentIds: ['nope'] }).expect(400);
    await http().post('/admin/devices/report').set(auth).send({}).expect(400);
    const many = Array.from({ length: 51 }, () => randomUUID());
    await http().post('/admin/devices/report').set(auth).send({ studentIds: many }).expect(400);

    // A change request brings its student along; the student picked directly comes first
    const res = await http().post('/admin/devices/report').set(auth).send({ studentIds: [alice.id, frank.id], requestIds: [carolReq.id] }).expect(200);
    expect(res.body.generatedBy).toMatchObject({ fullName: 'admin', email: `admin-${tag}@t.test` });
    expect(res.body.generatedAt).toBeTruthy();
    expect(res.body.students.map((s: any) => s.id)).toEqual([alice.id, frank.id, carol.id]);

    const a = res.body.students[0];
    expect(a).toMatchObject({ fullName: 'alice', email: alice.email, isActive: true, educationLevel: 'UNIVERSITY' });
    expect(a).toHaveProperty('createdAt');
    expect(a).toHaveProperty('lastLoginAt');
    expect(a).not.toHaveProperty('password');
    expect(a).not.toHaveProperty('refreshToken');
    // Device with hardware details and its browsers (including the one signed out)
    const dev = a.devices.find((d: any) => d.status === 'ACTIVE');
    expect(dev.signals).toMatchObject({ os: 'Windows', gpu: 'Intel Iris Xe Graphics', screen: '1920x1080', cores: 8 });
    expect(dev.browsers.length).toBeGreaterThanOrEqual(3);
    expect(dev.browsers[0]).toEqual(expect.objectContaining({ name: expect.any(String), userAgent: expect.any(String), createdAt: expect.any(String) }));
    expect(dev.browsers[0]).not.toHaveProperty('publicKey');
    expect(dev.browsers[0]).not.toHaveProperty('refreshTokenHash');
    // Sign-in attempts with outcome, reason, IP, user agent, time
    expect(a.attemptsTotal).toBeGreaterThanOrEqual(5);
    expect(a.attemptCounts.BLOCKED).toBeGreaterThanOrEqual(2);
    const blocked = a.attempts.find((x: any) => x.outcome === 'BLOCKED');
    expect(blocked).toEqual(expect.objectContaining({ reason: expect.any(String), ipAddress: expect.any(String), userAgent: expect.any(String), createdAt: expect.any(String) }));
    // Risk with reasons and counts
    expect(a.risk.score).toBeGreaterThan(0);
    expect(a.risk.reasons).toEqual(expect.arrayContaining([expect.objectContaining({ code: 'blocked_attempts', count: expect.any(Number) })]));

    // Watermark tampering: video, count, kind, time
    const f = res.body.students[1];
    expect(f.tampers[0]).toMatchObject({ video: 'S', count: 2, kind: 'watermark_hidden' });
    expect(f.tampers[0].at).toBeTruthy();
    expect(f.risk.reasons.map((r: any) => r.code)).toContain('watermark_tampered');

    // Change request: requested vs. the device in use then, similarity, who decided and when; device history
    const c = res.body.students[2];
    const r = c.requests.find((x: any) => x.id === carolReq.id);
    expect(r).toMatchObject({ status: 'APPROVED', label: 'Android phone · SM-A525F', note: 'New phone', hasKey: true });
    expect(r.requestedSignals).toMatchObject({ os: 'Android', model: 'SM-A525F' });
    expect(r.currentDevice).toMatchObject({ label: 'Windows computer · Intel Iris Xe Graphics', status: 'REPLACED' });
    expect(r.similarity).toEqual({ score: 0, hardMismatch: 'os' });
    expect(r.reviewedBy).toMatchObject({ fullName: 'admin' });
    expect(r.reviewedAt).toBeTruthy();
    expect(r).not.toHaveProperty('signals');
    expect(r).not.toHaveProperty('publicKey');
    expect(c.history.map((h: any) => h.action)).toContain('REPLACED');
    expect(c.devices.map((d: any) => d.status).sort()).toEqual(['ACTIVE', 'REPLACED']);
  });

  function tokenFor(u: { id: string; email: string }) {
    return jwt.sign({ sub: u.id, email: u.email, role: Role.STUDENT }, { secret: process.env.JWT_ACCESS_SECRET || 'test_secret' });
  }
});
