import { ServiceUnavailableException } from '@nestjs/common';
import { Role } from '@prisma/client';
import { LecturesService } from './lectures.service';

/** Playback of an Amaan-linked session: one-time code instead of a URL; Cloudflare/R2 untouched. */
describe('LecturesService.getSecureStreamToken — Amaan videos', () => {
  const UID = '390a756f-ef46-4311-bfb7-120ff5efcc2d';
  const STUDENT = 'ab12cd34-ef56-7890-abcd-ef1234567890';

  function setup(videoUrl: string, amaanConfigured = true) {
    const prisma: any = {
      session: {
        findUnique: jest.fn().mockResolvedValue({
          id: 's1',
          videoUrl,
          lectureId: 'l1',
          lecture: { id: 'l1', courseId: 'c1', isPublished: true },
        }),
      },
      user: { findUnique: jest.fn().mockResolvedValue({ id: STUDENT, isDemo: true }) },
      courseInstructor: { findFirst: jest.fn().mockResolvedValue({ courseId: 'c1' }) },
      course: { findUnique: jest.fn().mockResolvedValue({ id: 'c1' }) },
    };
    const cloudflare: any = { generateSignedUrl: jest.fn((id: string) => `https://customer-x.cloudflarestream.com/${id}/iframe?token=t`) };
    const viewLimit: any = { createPlaybackSession: jest.fn().mockResolvedValue('ps-1'), assertCanWatch: jest.fn() };
    const amaan: any = {
      isConfigured: jest.fn().mockReturnValue(amaanConfigured),
      generateOtp: jest.fn().mockResolvedValue({ otp: 'o1', playbackInfo: 'p1' }),
    };
    const service = new LecturesService(prisma, cloudflare, viewLimit, amaan);
    return { service, prisma, cloudflare, viewLimit, amaan };
  }

  it('student: returns provider AMAAN with a watermarked one-time code and the playback session id', async () => {
    const { service, amaan, cloudflare, viewLimit } = setup(`amaan:${UID}`);
    const res = await service.getSecureStreamToken('s1', STUDENT, Role.STUDENT, 'browser-1');
    expect(res).toEqual({ provider: 'AMAAN', otp: 'o1', playbackInfo: 'p1', playbackSessionId: 'ps-1' });
    expect(amaan.generateOtp).toHaveBeenCalledWith(UID, 'AB12CD34');
    expect(viewLimit.createPlaybackSession).toHaveBeenCalledWith('s1', STUDENT, 'browser-1');
    expect(cloudflare.generateSignedUrl).not.toHaveBeenCalled();
  });

  it('instructor: same, with the instructor bypass id', async () => {
    const { service } = setup(`amaan:${UID}`);
    const res = await service.getSecureStreamToken('s1', STUDENT, Role.INSTRUCTOR);
    expect(res).toEqual({ provider: 'AMAAN', otp: 'o1', playbackInfo: 'p1', playbackSessionId: 'instructor-bypass' });
  });

  it('Cloudflare videos are unchanged', async () => {
    const cfUid = 'a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4';
    const { service, amaan } = setup(`https://customer-x.cloudflarestream.com/${cfUid}/iframe`);
    const res: any = await service.getSecureStreamToken('s1', STUDENT, Role.STUDENT);
    expect(res.playbackUrl).toContain(cfUid);
    expect(res.provider).toBeUndefined();
    expect(amaan.generateOtp).not.toHaveBeenCalled();
  });

  it('Amaan not configured on the server: clear 503 instead of a broken player', async () => {
    const { service } = setup(`amaan:${UID}`, false);
    await expect(service.getSecureStreamToken('s1', STUDENT, Role.STUDENT)).rejects.toThrow(ServiceUnavailableException);
  });
});
