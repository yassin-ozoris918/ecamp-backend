import { BadGatewayException, GatewayTimeoutException, ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { AmaanService } from './amaan.service';
import { amaanUidFromRef, amaanWatermarkId, isAmaanRef, normalizeAmaanUid, toAmaanRef } from './amaan-ref';

const UID = '390a756f-ef46-4311-bfb7-120ff5efcc2d';

const make = (env: Record<string, string | undefined> = { AMAAN_API_KEY: 'k123' }) =>
  new AmaanService({ get: (k: string) => env[k] } as unknown as ConfigService);

const json = (status: number, body: unknown) =>
  ({ ok: status >= 200 && status < 300, status, json: async () => body }) as unknown as Response;

describe('amaan-ref', () => {
  it('round-trips a uid through the stored value', () => {
    expect(toAmaanRef(UID)).toBe(`amaan:${UID}`);
    expect(isAmaanRef(`amaan:${UID}`)).toBe(true);
    expect(amaanUidFromRef(`amaan:${UID}`)).toBe(UID);
  });

  it('does not treat Cloudflare / R2 / empty values as Amaan', () => {
    for (const v of ['https://customer-x.cloudflarestream.com/abc/iframe', 'https://r2.dev/videos/a.mp4', '', null, undefined]) {
      expect(isAmaanRef(v)).toBe(false);
      expect(amaanUidFromRef(v)).toBeNull();
    }
  });

  it('accepts only id-like input from admins', () => {
    expect(normalizeAmaanUid(`  ${UID} `)).toBe(UID);
    for (const bad of ['', 'abc', '../../etc/passwd', 'https://evil.example/x', 'a b c d e f', 42, null]) {
      expect(normalizeAmaanUid(bad)).toBeNull();
    }
  });

  it('watermark id is the same 8-character viewer code the platform overlay shows', () => {
    expect(amaanWatermarkId('ab12cd34-ef56-7890-abcd-ef1234567890')).toBe('AB12CD34');
  });
});

describe('AmaanService', () => {
  let fetchMock: jest.Mock;
  beforeEach(() => {
    fetchMock = jest.fn();
    (global as any).fetch = fetchMock;
  });

  it('generateOtp: posts the watermark id with the api-key header and returns otp + playbackInfo', async () => {
    fetchMock.mockResolvedValue(json(200, { otp: 'o1', playbackInfo: 'p1' }));
    const res = await make().generateOtp(UID, 'AB12CD34');
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe(`https://api.amaaan.net/api/video/generate-otp/${UID}/`);
    expect(init.method).toBe('POST');
    expect(init.headers.Authorization).toBe('api-key k123');
    expect(JSON.parse(init.body)).toEqual({ wid: 'AB12CD34' });
    expect(res).toEqual({ otp: 'o1', playbackInfo: 'p1' });
  });

  it('generateOtp: 401/5xx and malformed answers become a 502, never leaking details', async () => {
    fetchMock.mockResolvedValue(json(401, {}));
    await expect(make().generateOtp(UID)).rejects.toThrow(BadGatewayException);
    fetchMock.mockResolvedValue(json(500, {}));
    await expect(make().generateOtp(UID)).rejects.toThrow(BadGatewayException);
    fetchMock.mockResolvedValue(json(200, { otp: 'only' }));
    await expect(make().generateOtp(UID)).rejects.toThrow(BadGatewayException);
  });

  it('generateOtp: a timeout becomes a 504', async () => {
    fetchMock.mockRejectedValue(Object.assign(new Error('aborted'), { name: 'AbortError' }));
    await expect(make().generateOtp(UID)).rejects.toThrow(GatewayTimeoutException);
  });

  it('without AMAAN_API_KEY: 503 and Amaan is never called', async () => {
    const svc = make({});
    expect(svc.isConfigured()).toBe(false);
    await expect(svc.generateOtp(UID)).rejects.toThrow(ServiceUnavailableException);
    await expect(svc.listVideos()).rejects.toThrow(ServiceUnavailableException);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('listVideos: builds the query itself (never follows the http:// next link) and cleans the rows', async () => {
    fetchMock.mockResolvedValue(
      json(200, {
        count: 67,
        next: 'http://api.amaaan.net/api/video/list/?page=2&per_page=10&status=completed',
        results: [{ uid: UID, title: 'Lecture 1', description: null, duration: 309, status: 'completed' }, { title: 'no uid' }],
      }),
    );
    const res = await make().listVideos({ status: 'completed', page: 1 });
    expect(fetchMock.mock.calls[0][0]).toBe('https://api.amaaan.net/api/video/list/?page=1&per_page=50&status=completed');
    expect(res).toEqual({
      count: 67,
      page: 1,
      hasMore: true,
      results: [{ uid: UID, title: 'Lecture 1', description: null, duration: 309, status: 'completed' }],
    });
  });

  it('findVideo: walks pages until found, reports a full search when absent', async () => {
    fetchMock
      .mockResolvedValueOnce(json(200, { count: 2, next: 'x', results: [{ uid: 'other-video-1', status: 'completed' }] }))
      .mockResolvedValueOnce(json(200, { count: 2, next: null, results: [{ uid: UID, status: 'processing' }] }));
    const found = await make().findVideo(UID);
    expect(found).toEqual({ video: expect.objectContaining({ uid: UID, status: 'processing' }), searched: true });

    fetchMock.mockReset();
    fetchMock.mockResolvedValue(json(200, { count: 1, next: null, results: [{ uid: 'other-video-1', status: 'completed' }] }));
    expect(await make().findVideo(UID)).toEqual({ video: null, searched: true });
  });

  it('findVideo: says "not fully searched" when the library is bigger than the page cap', async () => {
    fetchMock.mockResolvedValue(json(200, { count: 9999, next: 'x', results: [{ uid: 'other-video-1', status: 'completed' }] }));
    expect(await make().findVideo(UID, 2)).toEqual({ video: null, searched: false });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});
