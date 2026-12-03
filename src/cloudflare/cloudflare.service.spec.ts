import { InternalServerErrorException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { CloudflareService } from './cloudflare.service';

const UID = 'a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4';

function makeService(env: Record<string, string | undefined>) {
  const config = { get: (k: string) => env[k] } as unknown as ConfigService;
  return new CloudflareService(config);
}

function tusResponse(status: number, headers: Record<string, string> = {}, body = '') {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (k: string) => headers[k.toLowerCase()] ?? null },
    text: async () => body,
  } as unknown as Response;
}

const decodeMeta = (meta: string) =>
  Object.fromEntries(
    meta.split(',').map((pair) => {
      const [k, v] = pair.split(' ');
      return [k, v === undefined ? true : Buffer.from(v, 'base64').toString('utf8')];
    }),
  );

describe('CloudflareService.createTusUpload', () => {
  const env = {
    CLOUDFLARE_ACCOUNT_ID: 'acc',
    CLOUDFLARE_STREAM_TOKEN: 'tok',
    CLOUDFLARE_STREAM_CUSTOMER_CODE: 'cust',
    CLOUDFLARE_STREAM_KEY_ID: 'kid',
    CLOUDFLARE_STREAM_PEM_KEY: 'pem',
  };
  let fetchMock: jest.Mock;

  beforeEach(() => {
    fetchMock = jest.fn();
    (global as any).fetch = fetchMock;
  });

  it('sends a tus creation request and returns the one-time URL and video id', async () => {
    fetchMock.mockResolvedValue(
      tusResponse(201, {
        location: `https://upload.cloudflarestream.com/tus/${UID}?tusv2=true`,
        'stream-media-id': UID,
      }),
    );
    const svc = makeService(env);
    const res = await svc.createTusUpload({ fileSize: 5_000_000_000, filename: 'محاضرة 1.mp4' });

    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('https://api.cloudflare.com/client/v4/accounts/acc/stream?direct_user=true');
    expect(init.method).toBe('POST');
    expect(init.headers['Tus-Resumable']).toBe('1.0.0');
    expect(init.headers['Upload-Length']).toBe('5000000000');
    const meta = decodeMeta(init.headers['Upload-Metadata']);
    expect(meta.requiresignedurls).toBe(true); // signing keys configured → playback stays signed
    expect(meta.name).toBe('محاضرة 1.mp4');
    expect(meta.maxDurationSeconds).toBe('14400');
    expect(Date.parse(meta.expiry as string)).toBeGreaterThan(Date.now() + 5 * 3600 * 1000);

    expect(res.objectKey).toBe(UID);
    expect(res.uploadUrl).toContain(UID);
    expect(res.assetUrl).toBe(`https://customer-cust.cloudflarestream.com/${UID}/iframe`);
  });

  it('does not ask for signed URLs when no signing key is configured', async () => {
    fetchMock.mockResolvedValue(
      tusResponse(201, { location: `https://upload.cloudflarestream.com/tus/${UID}`, 'stream-media-id': UID }),
    );
    const svc = makeService({ ...env, CLOUDFLARE_STREAM_KEY_ID: undefined });
    await svc.createTusUpload({ fileSize: 10 });
    const meta = decodeMeta(fetchMock.mock.calls[0][1].headers['Upload-Metadata']);
    expect(meta.requiresignedurls).toBeUndefined();
  });

  it('retries without the custom expiry if Cloudflare rejects it', async () => {
    fetchMock
      .mockResolvedValueOnce(tusResponse(400, {}, 'bad expiry'))
      .mockResolvedValueOnce(
        tusResponse(201, { location: `https://upload.cloudflarestream.com/tus/${UID}`, 'stream-media-id': UID }),
      );
    const res = await makeService(env).createTusUpload({ fileSize: 10 });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(decodeMeta(fetchMock.mock.calls[1][1].headers['Upload-Metadata']).expiry).toBeUndefined();
    expect(res.expiresAt).toBeNull();
  });

  it('reads the video id from the Location URL when the id header is missing', async () => {
    fetchMock.mockResolvedValue(tusResponse(201, { location: `https://upload.cloudflarestream.com/tus/${UID}?tusv2=true` }));
    const res = await makeService(env).createTusUpload({ fileSize: 10 });
    expect(res.objectKey).toBe(UID);
  });

  it('fails cleanly on a Cloudflare server error', async () => {
    fetchMock.mockResolvedValue(tusResponse(500, {}, 'boom'));
    await expect(makeService(env).createTusUpload({ fileSize: 10 })).rejects.toThrow(InternalServerErrorException);
  });

  it('fails cleanly when credentials are missing, without calling Cloudflare', async () => {
    await expect(makeService({}).createTusUpload({ fileSize: 10 })).rejects.toThrow(InternalServerErrorException);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('CloudflareService.getVideoState', () => {
  beforeEach(() => {
    (global as any).fetch = jest.fn();
  });

  it('returns the Stream processing state', async () => {
    (global as any).fetch.mockResolvedValue({
      ok: true,
      json: async () => ({ success: true, result: { uid: UID, status: { state: 'inprogress' } } }),
    });
    const svc = makeService({ CLOUDFLARE_ACCOUNT_ID: 'acc', CLOUDFLARE_API_TOKEN: 'tok' });
    expect(await svc.getVideoState(UID)).toEqual({ state: 'inprogress', errorReason: undefined });
  });

  it('treats a 404 or a network failure as missing', async () => {
    const svc = makeService({ CLOUDFLARE_ACCOUNT_ID: 'acc', CLOUDFLARE_API_TOKEN: 'tok' });
    (global as any).fetch.mockResolvedValue({ ok: false, json: async () => ({}) });
    expect((await svc.getVideoState(UID)).state).toBe('missing');
    (global as any).fetch.mockRejectedValue(new Error('offline'));
    expect((await svc.getVideoState(UID)).state).toBe('missing');
  });
});
