import {
  BadRequestException,
  Injectable,
  Logger,
} from '@nestjs/common';
import axios from 'axios';
import { ConfigService } from '@nestjs/config';
import { createReadStream, statSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, extname } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import FormData from 'form-data';
import type { PublishYoutubeJobDto } from './dto/publish-youtube-job.dto';
import { YoutubeService } from './youtube.service';

export interface YoutubePublishResult {
  ok: true;
  success: boolean;
  jobId: string;
  facebookVideoId: string;
  facebookUploadHandle?: string;
}

export type PublishPhase =
  | 'not_started'
  | 'queued'
  | 'preparing'
  | 'uploading'
  | 'completed'
  | 'failed';

export interface PublishStatusResponse {
  jobId: string;
  phase: PublishPhase;
  facebookVideoId?: string;
  error?: string;
  logTail: string[];
  updatedAt?: string;
}

type AsyncPublishRow = {
  phase: Exclude<PublishPhase, 'not_started'>;
  logTail: string[];
  facebookVideoId?: string;
  error?: string;
  updatedAt: string;
};

@Injectable()
export class YoutubePublishService {
  private readonly logger = new Logger(YoutubePublishService.name);
  private readonly execFileAsync = promisify(execFile);
  private readonly publishAsyncState = new Map<string, AsyncPublishRow>();

  constructor(
    private readonly youtube: YoutubeService,
    private readonly config: ConfigService,
  ) {}

  getPublishStatus(jobId: string): PublishStatusResponse {
    const s = this.publishAsyncState.get(jobId);
    if (!s) {
      return { jobId, phase: 'not_started', logTail: [] };
    }
    return {
      jobId,
      phase: s.phase,
      facebookVideoId: s.facebookVideoId,
      error: s.error,
      logTail: [...s.logTail],
      updatedAt: s.updatedAt,
    };
  }

  startPublishJobAsync(jobId: string, dto: PublishYoutubeJobDto): void {
    const existing = this.publishAsyncState.get(jobId);
    if (
      existing &&
      (existing.phase === 'queued' ||
        existing.phase === 'preparing' ||
        existing.phase === 'uploading')
    ) {
      this.logger.warn(
        `Publish already in progress for ${jobId}, ignoring duplicate async start`,
      );
      return;
    }
    const now = new Date().toISOString();
    this.publishAsyncState.set(jobId, {
      phase: 'queued',
      logTail: [],
      updatedAt: now,
    });
    this.appendAsyncLog(jobId, 'Đã nhận publish async — chuẩn bị file…');
    void this.runPublishAsyncJob(jobId, dto);
  }

  private appendAsyncLog(jobId: string, line: string): void {
    const s = this.publishAsyncState.get(jobId);
    if (!s) {
      return;
    }
    const ts = new Date().toISOString();
    s.logTail.push(`${ts} ${line}`);
    if (s.logTail.length > 160) {
      s.logTail.splice(0, s.logTail.length - 160);
    }
    s.updatedAt = ts;
  }

  private async runPublishAsyncJob(
    jobId: string,
    dto: PublishYoutubeJobDto,
  ): Promise<void> {
    const row = () => this.publishAsyncState.get(jobId);
    try {
      const r = row();
      if (!r) {
        return;
      }
      r.phase = 'preparing';
      this.appendAsyncLog(jobId, 'Phase: preparing — probe / transcode nếu cần');

      const result = await this.runPublishPipeline(jobId, dto, (line) =>
        this.appendAsyncLog(jobId, line),
      );

      const end = row();
      if (!end) {
        return;
      }
      end.phase = 'completed';
      end.facebookVideoId = result.facebookVideoId;
      this.appendAsyncLog(
        jobId,
        `Phase: completed — facebookVideoId=${result.facebookVideoId}`,
      );
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : String(e);
      const end = row();
      if (end) {
        end.phase = 'failed';
        end.error = msg;
        this.appendAsyncLog(jobId, `Phase: failed — ${msg}`);
      }
      this.logger.error(`Async publish ${jobId}: ${msg}`);
    }
  }

  async publishJob(
    jobId: string,
    dto: PublishYoutubeJobDto,
  ): Promise<YoutubePublishResult & { id: string }> {
    const out = await this.runPublishPipeline(jobId, dto);
    return { ...out, id: out.facebookVideoId };
  }

  private async runPublishPipeline(
    jobId: string,
    dto: PublishYoutubeJobDto,
    log?: (line: string) => void,
  ): Promise<YoutubePublishResult> {
    const mark = (line: string) => {
      log?.(line);
      this.logger.log(`[publish ${jobId}] ${line}`);
    };

    const meta = this.youtube.resolvePublishMeta(jobId);
    const filePath = meta.filePath;
    const fileName = meta.fileName;
    const ext = extname(fileName).toLowerCase();

    if (ext !== '.mp4') {
      throw new BadRequestException(
        `Facebook upload chỉ hỗ trợ file MP4. File hiện tại: ${fileName}. Đặt merge output mp4 để job ra .mp4.`,
      );
    }

    const fbAppId = this.config.get<string>('FACEBOOK_APP_ID')?.trim();
    const fbPageId = this.config.get<string>('FACEBOOK_PAGE_ID')?.trim();
    const fbPageToken = this.config
      .get<string>('FACEBOOK_PAGE_ACCESS_TOKEN')
      ?.trim();
    const fbUserToken = this.config
      .get<string>('FACEBOOK_USER_ACCESS_TOKEN')
      ?.trim();
    const fbVer =
      this.config.get<string>('FACEBOOK_GRAPH_VERSION')?.trim() || 'v21.0';

    if (!fbAppId || !fbPageId || !fbPageToken) {
      throw new BadRequestException(
        'Thiếu FACEBOOK_APP_ID / FACEBOOK_PAGE_ID / FACEBOOK_PAGE_ACCESS_TOKEN.',
      );
    }
    const fbMessage =
      dto.facebookMessage?.trim() || meta.title || basename(fileName, ext);

    let sizeMb = '?';
    try {
      sizeMb = (statSync(filePath).size / 1e6).toFixed(1);
    } catch {
      /* ignore */
    }
    mark(`File: ${fileName} (~${sizeMb} MB)`);
    console.log(`File: ${fileName} (~${sizeMb} MB)`);

    const r = this.publishAsyncState.get(jobId);
    if (r && (r.phase === 'preparing' || r.phase === 'queued')) {
      r.phase = 'uploading';
    }
    mark('Đang upload lên Facebook (Graph Video — có thể rất lâu với file lớn)…');

    let facebookVideoId = '';
    let facebookUploadHandle: string | undefined;
    const upload = await this.facebookUploadVideoSmart({
      graphVer: fbVer,
      appId: fbAppId,
      pageId: fbPageId,
      pageAccessToken: fbPageToken,
      userAccessToken: fbUserToken,
      filePath,
      fileName: basename(fileName),
      description: fbMessage,
      log: mark,
    });
    if (upload.success) {
      facebookVideoId = upload.videoId ?? '';
    }
    facebookUploadHandle = upload.handle;
    mark(`Graph API: ${upload.success ? 'success' : 'failed'}`);

    return {
      ok: true,
      success: true,
      jobId,
      facebookVideoId,
      ...(facebookUploadHandle
        ? { facebookUploadHandle }
        : {}),
    };
  }

  /**
   * Dưới ngưỡng này: thử POST multipart `source` một lần (chỉ Page token).
   * Trên ngưỡng hoặc 413: App Resumable (User token) hoặc Page `upload_phase` (range do Graph trả — chỉ Page token).
   */
  private static readonly FB_DIRECT_SAFE_BYTES = 20 * 1024 * 1024;
  /** Chunk lên graph.facebook.com/upload:… (App Resumable — cần User token). */
  private static readonly FB_RESUMABLE_CHUNK_BYTES = 10 * 1024 * 1024;

  private async facebookUploadVideoSmart(opts: {
    graphVer: string;
    appId: string;
    pageId: string;
    pageAccessToken: string;
    userAccessToken?: string;
    filePath: string;
    fileName: string;
    description: string;
    log: (line: string) => void;
  }): Promise<{ success: boolean; videoId?: string; handle?: string }> {
    const {
      graphVer,
      appId,
      pageId,
      pageAccessToken,
      userAccessToken,
      filePath,
      fileName,
      description,
      log,
    } = opts;

    const size = statSync(filePath).size;
    const canAppResumable = !!(userAccessToken && appId);

    /** Chỉ Page token: chunked `upload_phase` trên `/{page-id}/videos` (tài liệu Page Videos). */
    if (!canAppResumable && size > YoutubePublishService.FB_DIRECT_SAFE_BYTES) {
      log(
        `File >${(YoutubePublishService.FB_DIRECT_SAFE_BYTES / 1024 / 1024).toFixed(0)}MB, không có User token — dùng Page upload_phase (chunk, chỉ Page token).`,
      );
      const success = await this.facebookPageChunkedVideoUpload({
        graphVer,
        pageId,
        pageAccessToken,
        filePath,
        fileName,
        description,
        fileSize: size,
        log,
      });
      return { success, videoId: undefined, handle: undefined };
    }

    if (canAppResumable && size > YoutubePublishService.FB_DIRECT_SAFE_BYTES) {
      log(
        `File >${(YoutubePublishService.FB_DIRECT_SAFE_BYTES / 1024 / 1024).toFixed(0)}MB — dùng App Resumable Upload (FACEBOOK_USER_ACCESS_TOKEN).`,
      );
      const handle = await this.facebookResumableUploadToHandle({
        graphVer,
        appId,
        userAccessToken: userAccessToken!,
        filePath,
        fileName,
        fileSize: size,
        log,
      });
      const videoId = await this.facebookPublishPageVideoWithHandle({
        graphVer,
        pageId,
        pageAccessToken,
        fileName,
        description,
        handle,
      });
      return { success: true, videoId, handle };
    }

    const direct = await this.facebookTryDirectBinaryPublish({
      graphVer,
      pageId,
      pageAccessToken,
      filePath,
      fileName,
      description,
    });

    if (direct.ok) {
      return { success: true, videoId: direct.videoId };
    }

    if (direct.status === 413 && canAppResumable) {
      log(
        'Graph Video trả 413 (payload quá lớn) — chuyển App Resumable Upload…',
      );
      const handle = await this.facebookResumableUploadToHandle({
        graphVer,
        appId,
        userAccessToken: userAccessToken!,
        filePath,
        fileName,
        fileSize: size,
        log,
      });
      const videoId = await this.facebookPublishPageVideoWithHandle({
        graphVer,
        pageId,
        pageAccessToken,
        fileName,
        description,
        handle,
      });
      return { success: true, videoId, handle };
    }

    if (direct.status === 413 && !canAppResumable) {
      log('Graph Video 413 — chuyển Page upload_phase chunk (chỉ Page token)…');
      const success = await this.facebookPageChunkedVideoUpload({
        graphVer,
        pageId,
        pageAccessToken,
        filePath,
        fileName,
        description,
        fileSize: size,
        log,
      });
      return { success: success, videoId: undefined };
    }

    throw new Error(direct.errorMessage);
  }

  private async facebookTryDirectBinaryPublish(opts: {
    graphVer: string;
    pageId: string;
    pageAccessToken: string;
    filePath: string;
    fileName: string;
    description: string;
  }): Promise<
    | { ok: true; videoId: string }
    | { ok: false; status: number; errorMessage: string }
  > {
    const publishUrl = `https://graph-video.facebook.com/${opts.graphVer}/${opts.pageId}/videos`;
    const form = new FormData();
    form.append('access_token', opts.pageAccessToken);
    form.append('title', basename(opts.fileName, extname(opts.fileName)));
    if (opts.description) {
      form.append('description', opts.description);
    }
    form.append('source', createReadStream(opts.filePath), {
      filename: opts.fileName,
      contentType: 'video/mp4',
    });

    const res = await axios.post(publishUrl, form, {
      headers: form.getHeaders(),
      maxBodyLength: Infinity,
      maxContentLength: Infinity,
      validateStatus: () => true,
      timeout: 0,
    });
    const json = res.data as {
      id?: string;
      error?: {
        message?: string;
        code?: number;
        error_subcode?: number;
        fbtrace_id?: string;
      };
    };
    if (res.status >= 200 && res.status < 300 && json.id) {
      return { ok: true, videoId: json.id };
    }
    return {
      ok: false,
      status: res.status,
      errorMessage: `publish video (direct binary): ${res.status} ${this.formatGraphError(json.error, json)}`,
    };
  }

  /**
   * Base URL cho `upload_phase` (start / transfer / finish).
   * Sau `start`, Graph thường trả `upload_domain` — **transfer và finish phải gọi đúng host đó**;
   * nếu cứ POST lên `graph-video…` trong khi session nằm ở host khác → (#100) object does not exist…
   * @see https://developers.facebook.com/docs/graph-api/reference/page/videos/ (return type: `upload_domain`)
   */
  private buildFacebookPageVideoChunkBaseUrl(opts: {
    graphVer: string;
    pageId: string;
    uploadDomain?: string | null;
  }): string {
    const raw = (opts.uploadDomain || '').trim();
    if (!raw) {
      return `https://graph-video.facebook.com/${opts.graphVer}/${opts.pageId}/videos`;
    }
    const hasScheme = /^https?:\/\//i.test(raw);
    const stripped = raw.replace(/^https?:\/\//i, '').replace(/\/+$/, '');
    if (/\/videos(\?|$)/i.test(stripped) || /\/video-upload\//i.test(stripped)) {
      return hasScheme ? raw.replace(/\/+$/, '') : `https://${stripped}`;
    }
    return `https://${stripped}/${opts.graphVer}/${opts.pageId}/videos`;
  }

  /**
   * Video lớn / 413: chỉ **Page access token** — `upload_phase=start|transfer|finish`
   * trên host từ `upload_domain` (nếu có). Chunk theo `start_offset` / `end_offset` từ response.
   */
  private async facebookPageChunkedVideoUpload(opts: {
    graphVer: string;
    pageId: string;
    pageAccessToken: string;
    filePath: string;
    fileName: string;
    description: string;
    fileSize: number;
    log: (line: string) => void;
  }): Promise<boolean> {
    const {
      graphVer,
      pageId,
      pageAccessToken,
      filePath,
      fileName,
      description,
      fileSize,
      log,
    } = opts;
    const startUrl = `https://graph-video.facebook.com/${graphVer}/${pageId}/videos`;
    const baseTitle = basename(fileName, extname(fileName));

    type PhaseResp = {
      upload_session_id?: string;
      video_id?: string;
      id?: string;
      upload_domain?: string;
      start_offset?: string | number;
      end_offset?: string | number;
      success?: boolean;
      error?: {
        message?: string;
        code?: number;
        error_subcode?: number;
        fbtrace_id?: string;
      };
    };

    const parseOffset = (v: string | number | undefined): number => {
      if (v == null || v === '') {
        return NaN;
      }
      return Number(v);
    };

    // `start`: Meta khuyến nghị có metadata (title); thiếu có thể khiến session / quyền lỗi lạ.
    const startForm = new FormData();
    startForm.append('access_token', pageAccessToken);
    startForm.append('upload_phase', 'start');
    startForm.append('file_size', String(fileSize));
    startForm.append('title', baseTitle);
    startForm.append('published', 'true');
    if (description) {
      startForm.append('description', description);
    }

    log('Page chunked: upload_phase=start…');
    const startRes = await axios.post(startUrl, startForm, {
      headers: startForm.getHeaders(),
      validateStatus: () => true,
      maxBodyLength: Infinity,
      timeout: 120_000,
    });
    const sd = startRes.data as PhaseResp;
    if (startRes.status < 200 || startRes.status >= 300 || !sd.upload_session_id) {
      throw new Error(
        `page chunk start: ${startRes.status} ${this.formatGraphError(sd.error, sd)}`,
      );
    }
    const sessionId = String(sd.upload_session_id);
    let phaseRes: PhaseResp = sd;
    let phaseBaseUrl = this.buildFacebookPageVideoChunkBaseUrl({
      graphVer,
      pageId,
      uploadDomain: sd.upload_domain,
    });
    if (sd.upload_domain) {
      log(
        `Page chunked: Graph trả upload_domain — transfer/finish dùng host tương ứng (không dùng sai graph-video).`,
      );
    }

    const fh = await open(filePath, 'r');
    const transferRetryMax = 10;
    try {
      // uploadChain: khi start_offset === end_offset thì hết chunk cần gửi.
      while (true) {
        const start = parseOffset(phaseRes.start_offset);
        const end = parseOffset(phaseRes.end_offset);
        if (!Number.isFinite(start) || !Number.isFinite(end)) {
          throw new Error(
            `page chunk: invalid offsets from Graph start=${String(phaseRes.start_offset)} end=${String(phaseRes.end_offset)}`,
          );
        }
        if (start === end) {
          break;
        }

        const chunkLen = end - start;
        if (chunkLen <= 0 || start + chunkLen > fileSize) {
          throw new Error(
            `page chunk: bad range start=${start} end=${end} fileSize=${fileSize}`,
          );
        }

        const chunk = Buffer.alloc(chunkLen);
        const { bytesRead } = await fh.read(chunk, 0, chunkLen, start);
        if (bytesRead !== chunkLen) {
          throw new Error(
            `page chunk: short read at ${start} expected ${chunkLen} got ${bytesRead}`,
          );
        }

        log(
          `Page chunked: transfer start_offset=${start} len=${chunkLen} (${Math.round(((start + chunkLen) / fileSize) * 100)}%)`,
        );

        let td: PhaseResp = {};
        let tr: { status: number; data: PhaseResp } = { status: 0, data: td };
        for (let attempt = 0; attempt <= transferRetryMax; attempt++) {
          const tf = new FormData();
          tf.append('access_token', pageAccessToken);
          tf.append('upload_phase', 'transfer');
          tf.append('upload_session_id', sessionId);
          tf.append('start_offset', String(start));
          tf.append('video_file_chunk', chunk, {
            filename: 'chunk',
            contentType: 'video/mp4',
          });
          tr = await axios.post(phaseBaseUrl, tf, {
            headers: tf.getHeaders(),
            validateStatus: () => true,
            maxBodyLength: Infinity,
            timeout: 0,
          });
          td = tr.data as PhaseResp;
          if (tr.status >= 200 && tr.status < 300) {
            break;
          }
          if (attempt === transferRetryMax) {
            throw new Error(
              `page chunk transfer @${start}: ${tr.status} ${this.formatGraphError(td.error, td)}`,
            );
          }
          log(
            `Page chunked: transfer retry ${attempt + 1}/${transferRetryMax} @${start} (${tr.status})`,
          );
          await new Promise((r) => setTimeout(r, 500 * (attempt + 1)));
        }

        if (td.video_id && td.success === true) {
          return true;
        }
        if (td.upload_domain) {
          phaseBaseUrl = this.buildFacebookPageVideoChunkBaseUrl({
            graphVer,
            pageId,
            uploadDomain: td.upload_domain,
          });
        }
        phaseRes = td;
      }
    } finally {
      await fh.close();
    }

    const finishForm = new FormData();
    finishForm.append('access_token', pageAccessToken);
    finishForm.append('upload_phase', 'finish');
    finishForm.append('upload_session_id', sessionId);
    finishForm.append('title', baseTitle);
    if (description) {
      finishForm.append('description', description);
    }

    log('Page chunked: upload_phase=finish…');
    const fr = await axios.post(phaseBaseUrl, finishForm, {
      headers: finishForm.getHeaders(),
      validateStatus: () => true,
      maxBodyLength: Infinity,
      timeout: 120_000,
    });

    const fd = fr.data as PhaseResp;
    if (fr.status >= 200) {
      return fd.success === true;
    }
    throw new Error(
      `page chunk finish: ${fr.status} ${this.formatGraphError(fd.error, fd)}`,
    );
  }

  /**
   * `POST /{app-id}/uploads` trả `id` kiểu `upload:<blob>?sig=<hmac>`.
   * Nếu encode cả chuỗi vào một path segment, `?sig=` bị thành `%3Fsig%3D` → Graph báo object không tồn tại (code 100, subcode 33).
   */
  private buildFacebookGraphUploadSessionUrl(
    graphBase: string,
    sessionIdFromApi: string,
  ): string {
    const raw = sessionIdFromApi.trim();
    const q = raw.indexOf('?');
    const pathOnly = q >= 0 ? raw.slice(0, q) : raw;
    const query = q >= 0 ? raw.slice(q + 1) : '';
    const pathSeg = encodeURIComponent(pathOnly);
    return query.length > 0
      ? `${graphBase}/${pathSeg}?${query}`
      : `${graphBase}/${pathSeg}`;
  }

  /**
   * Meta Resumable Upload: graph.facebook.com/{app-id}/uploads + upload session,
   * rồi POST Page /videos với fbuploader_video_file_chunk (User token upload, Page token publish).
   */
  private async facebookResumableUploadToHandle(opts: {
    graphVer: string;
    appId: string;
    userAccessToken: string;
    filePath: string;
    fileName: string;
    fileSize: number;
    log: (line: string) => void;
  }): Promise<string> {
    const { graphVer, appId, userAccessToken, filePath, fileName, fileSize, log } =
      opts;
    const graphBase = `https://graph.facebook.com/${graphVer}`;
    const startUrl = `${graphBase}/${encodeURIComponent(appId)}/uploads`;

    log('Resumable: start session (POST /{app-id}/uploads)…');
    const startRes = await axios.post(startUrl, null, {
      params: {
        file_name: basename(fileName),
        file_length: String(fileSize),
        file_type: 'video/mp4',
        access_token: userAccessToken,
      },
      validateStatus: () => true,
      timeout: 120_000,
    });
    const startJson = startRes.data as {
      id?: string;
      error?: { message?: string };
    };
    if (startRes.status < 200 || startRes.status >= 300 || !startJson.id) {
      throw new Error(
        `resumable start: ${startRes.status} ${this.formatGraphError(startJson.error, startJson)}`,
      );
    }
    /** Meta có thể trả `id` = `upload:…?sig=…` — query bắt buộc giữ ngoài path, không encode vào segment. */
    const uploadUrl = this.buildFacebookGraphUploadSessionUrl(
      graphBase,
      startJson.id,
    );

    const chunk = YoutubePublishService.FB_RESUMABLE_CHUNK_BYTES;
    let handle = '';
    const fh = await open(filePath, 'r');
    const buf = Buffer.alloc(chunk);
    try {
      let offset = 0;
      while (offset < fileSize) {
        const toRead = Math.min(chunk, fileSize - offset);
        const { bytesRead } = await fh.read(buf, 0, toRead, offset);
        if (bytesRead === 0) {
          break;
        }
        const body = buf.subarray(0, bytesRead);
        log(
          `Resumable: transfer offset=${offset} len=${bytesRead} (${Math.round(((offset + bytesRead) / fileSize) * 100)}%)`,
        );
        const upRes = await axios.post(uploadUrl, body, {
          headers: {
            Authorization: `OAuth ${userAccessToken}`,
            file_offset: String(offset),
            'Content-Type': 'application/octet-stream',
          },
          maxBodyLength: Infinity,
          validateStatus: () => true,
          timeout: 0,
        });
        const upJson = upRes.data as { h?: string; error?: { message?: string } };
        if (upRes.status < 200 || upRes.status >= 300) {
          throw new Error(
            `resumable transfer @${offset}: ${upRes.status} ${this.formatGraphError(upJson.error, upJson)}`,
          );
        }
        if (upJson.h) {
          handle = upJson.h;
        }
        offset += bytesRead;
      }
    } finally {
      await fh.close();
    }

    if (!handle) {
      throw new Error(
        'Resumable upload kết thúc nhưng Meta không trả file handle (h). Kiểm tra User token (quyền, cùng app FACEBOOK_APP_ID).',
      );
    }
    log('Resumable: đã có file handle, đăng video lên Page…');
    return handle;
  }

  private async facebookPublishPageVideoWithHandle(opts: {
    graphVer: string;
    pageId: string;
    pageAccessToken: string;
    fileName: string;
    description: string;
    handle: string;
  }): Promise<string> {
    const publishUrl = `https://graph-video.facebook.com/${opts.graphVer}/${opts.pageId}/videos`;
    const form = new FormData();
    form.append('access_token', opts.pageAccessToken);
    form.append('title', basename(opts.fileName, extname(opts.fileName)));
    if (opts.description) {
      form.append('description', opts.description);
    }
    form.append('fbuploader_video_file_chunk', opts.handle);

    const res = await axios.post(publishUrl, form, {
      headers: form.getHeaders(),
      maxBodyLength: Infinity,
      maxContentLength: Infinity,
      validateStatus: () => true,
      timeout: 120_000,
    });
    const json = res.data as {
      id?: string;
      error?: {
        message?: string;
        code?: number;
        error_subcode?: number;
        fbtrace_id?: string;
      };
    };
    if (res.status < 200 || res.status >= 300 || !json.id) {
      throw new Error(
        `publish video (handle): ${res.status} ${this.formatGraphError(json.error, json)}`,
      );
    }
    return json.id;
  }

  private async prepareFacebookFile(
    filePath: string,
    fileName: string,
    log?: (line: string) => void,
  ): Promise<{ filePath: string; fileName: string; cleanupPath?: string }> {
    log?.('Kiểm tra codec video/audio (ffprobe)…');
    const streamInfo = await this.probeMediaStreams(filePath);
    const vCodec = streamInfo.videoCodec?.toLowerCase();
    const aCodec = streamInfo.audioCodec?.toLowerCase();
    const isVideoOk = vCodec === 'h264';
    const isAudioOk = aCodec === 'aac' || aCodec === 'mp4a';

    if (isVideoOk && isAudioOk) {
      log?.(`Codec OK (h264 + aac/mp4a), không transcode.`);
      return { filePath, fileName };
    }

    const outPath = `${tmpdir()}/reup-fb-${Date.now()}-${Math.random()
      .toString(36)
      .slice(2)}.mp4`;
    this.logger.warn(
      `Transcoding for Facebook compatibility: v=${vCodec ?? 'unknown'}, a=${aCodec ?? 'unknown'}`,
    );
    log?.(
      `Transcode sang H264/AAC (v=${vCodec ?? '?'}, a=${aCodec ?? '?'}) — có thể vài phút…`,
    );
    await this.transcodeToFacebookMp4(filePath, outPath);
    log?.('Transcode xong.');
    return {
      filePath: outPath,
      fileName: `${basename(fileName, extname(fileName))}.fb.mp4`,
      cleanupPath: outPath,
    };
  }

  private async probeMediaStreams(filePath: string): Promise<{
    videoCodec?: string;
    audioCodec?: string;
  }> {
    try {
      const { stdout } = await this.execFileAsync('ffprobe', [
        '-v',
        'error',
        '-print_format',
        'json',
        '-show_streams',
        filePath,
      ]);
      const parsed = JSON.parse(stdout) as {
        streams?: Array<{ codec_type?: string; codec_name?: string }>;
      };
      const video = parsed.streams?.find((s) => s.codec_type === 'video');
      const audio = parsed.streams?.find((s) => s.codec_type === 'audio');
      return {
        videoCodec: video?.codec_name,
        audioCodec: audio?.codec_name,
      };
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : String(e);
      this.logger.warn(`ffprobe failed, will transcode as fallback: ${msg}`);
      return {};
    }
  }

  private async transcodeToFacebookMp4(
    inputPath: string,
    outputPath: string,
  ): Promise<void> {
    try {
      await this.execFileAsync('ffmpeg', [
        '-y',
        '-i',
        inputPath,
        '-c:v',
        'libx264',
        '-pix_fmt',
        'yuv420p',
        '-preset',
        'veryfast',
        '-crf',
        '23',
        '-c:a',
        'aac',
        '-b:a',
        '128k',
        '-movflags',
        '+faststart',
        outputPath,
      ]);
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : String(e);
      throw new BadRequestException(
        `Không transcode được video sang định dạng Facebook hỗ trợ: ${msg}`,
      );
    }
  }

  private formatGraphError(
    err:
      | {
          message?: string;
          code?: number;
          error_subcode?: number;
          fbtrace_id?: string;
        }
      | undefined,
    raw: unknown,
  ): string {
    if (!err) {
      return typeof raw === 'string' ? raw : JSON.stringify(raw);
    }
    return `${err.message ?? 'Unknown'} (code=${err.code ?? 'n/a'}, subcode=${err.error_subcode ?? 'n/a'}, fbtrace=${err.fbtrace_id ?? 'n/a'})`;
  }
}
