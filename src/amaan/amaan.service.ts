import {
  BadGatewayException,
  GatewayTimeoutException,
  Injectable,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

/**
 * Amaan secure video hosting (https://www.amaan-stream.com/docs).
 * Documented API used here: playback codes (generate-otp) and the video list. Amaan does not document
 * upload or delete endpoints, so videos are uploaded on Amaan's own site and linked here by their uid.
 * The API key stays on the server (header `Authorization: api-key <key>`).
 */
export interface AmaanOtpResponse {
  otp: string;
  playbackInfo: string;
}

export interface AmaanVideo {
  uid: string;
  title: string;
  description: string | null;
  duration: number;
  status: string; // uploading | processing | completed | failed
}

export const AMAAN_NOT_CONFIGURED = 'AMAAN_NOT_CONFIGURED';

@Injectable()
export class AmaanService {
  private readonly logger = new Logger(AmaanService.name);

  constructor(private readonly configService: ConfigService) {}

  isConfigured(): boolean {
    return Boolean(this.configService.get<string>('AMAAN_API_KEY'));
  }

  private apiBase(): string {
    return (this.configService.get<string>('AMAAN_API_BASE_URL') || 'https://api.amaaan.net/api').replace(/\/+$/, '');
  }

  private apiKey(): string {
    const key = this.configService.get<string>('AMAAN_API_KEY');
    if (!key) {
      throw new ServiceUnavailableException({
        message: 'Amaan is not set up on this server (AMAAN_API_KEY is missing).',
        code: AMAAN_NOT_CONFIGURED,
      });
    }
    return key;
  }

  /** One request to Amaan with a timeout; returns parsed JSON or throws a clean 502/504. */
  private async request<T>(path: string, init: RequestInit = {}, timeoutMs = 8000): Promise<T> {
    const key = this.apiKey();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const started = Date.now();
    try {
      const response = await fetch(`${this.apiBase()}${path}`, {
        ...init,
        headers: {
          Accept: 'application/json',
          Authorization: `api-key ${key}`,
          ...(init.body ? { 'Content-Type': 'application/json' } : {}),
          ...(init.headers || {}),
        },
        signal: controller.signal,
        cache: 'no-store',
      });
      if (!response.ok) {
        this.logger.error(`Amaan ${init.method || 'GET'} ${path.split('?')[0]} → ${response.status} (${Date.now() - started} ms)`);
        throw new BadGatewayException('The secure video service (Amaan) refused the request.');
      }
      try {
        return (await response.json()) as T;
      } catch {
        throw new BadGatewayException('The secure video service (Amaan) sent an unreadable answer.');
      }
    } catch (error) {
      if (error instanceof BadGatewayException) throw error;
      if ((error as Error)?.name === 'AbortError') {
        this.logger.error(`Amaan ${path.split('?')[0]} timed out after ${timeoutMs} ms`);
        throw new GatewayTimeoutException('The secure video service (Amaan) did not answer in time.');
      }
      this.logger.error(`Amaan request failed: ${(error as Error)?.message}`);
      throw new BadGatewayException('Could not reach the secure video service (Amaan).');
    } finally {
      clearTimeout(timer);
    }
  }

  /** One-time playback code. `wid` is burned into the video as a watermark. */
  async generateOtp(videoUid: string, wid?: string): Promise<AmaanOtpResponse> {
    if (!videoUid) throw new BadGatewayException('Video id is missing.');
    const data = await this.request<Partial<AmaanOtpResponse>>(
      `/video/generate-otp/${encodeURIComponent(videoUid)}/`,
      { method: 'POST', body: JSON.stringify(wid ? { wid } : {}) },
      6000,
    );
    if (!data || typeof data.otp !== 'string' || typeof data.playbackInfo !== 'string') {
      this.logger.error('Amaan generate-otp answer is missing otp/playbackInfo');
      throw new BadGatewayException('The secure video service (Amaan) sent an unreadable answer.');
    }
    return { otp: data.otp, playbackInfo: data.playbackInfo };
  }

  /** One page of the account's videos (newest first, as Amaan returns them). */
  async listVideos(options: { status?: string; page?: number; perPage?: number } = {}): Promise<{
    count: number;
    page: number;
    hasMore: boolean;
    results: AmaanVideo[];
  }> {
    const page = Math.max(1, Math.floor(options.page || 1));
    const perPage = Math.min(100, Math.max(1, Math.floor(options.perPage || 50)));
    const params = new URLSearchParams({ page: String(page), per_page: String(perPage) });
    if (options.status) params.set('status', options.status);
    const data = await this.request<{ count?: number; next?: string | null; results?: unknown[] }>(
      `/video/list/?${params.toString()}`,
    );
    const results = (Array.isArray(data?.results) ? data.results : [])
      .map((v: any) => ({
        uid: String(v?.uid ?? ''),
        title: typeof v?.title === 'string' ? v.title : '',
        description: typeof v?.description === 'string' ? v.description : null,
        duration: Number.isFinite(Number(v?.duration)) ? Number(v.duration) : 0,
        status: typeof v?.status === 'string' ? v.status : 'unknown',
      }))
      .filter((v) => v.uid);
    return { count: Number(data?.count) || results.length, page, hasMore: Boolean(data?.next), results };
  }

  /**
   * Finds one video by uid. Amaan has no documented "get one video" call, so this walks the list.
   * `searched: false` means the library was too large to scan fully, so absence isn't proof.
   */
  async findVideo(uid: string, maxPages = 40): Promise<{ video: AmaanVideo | null; searched: boolean }> {
    for (let page = 1; page <= maxPages; page++) {
      const { results, hasMore } = await this.listVideos({ page, perPage: 100 });
      const video = results.find((v) => v.uid === uid);
      if (video) return { video, searched: true };
      if (!hasMore || results.length === 0) return { video: null, searched: true };
    }
    return { video: null, searched: false };
  }
}
