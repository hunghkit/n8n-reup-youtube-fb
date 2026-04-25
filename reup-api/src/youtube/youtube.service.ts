import {
  BadRequestException,
  ConflictException,
  Injectable,
  InternalServerErrorException,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  type ChildProcess,
  execFile,
  execFileSync,
  spawn,
} from 'node:child_process';
import { createReadStream, existsSync, readdirSync, statSync } from 'node:fs';
import { mkdir, readdir, readFile, rm } from 'node:fs/promises';
import {
  basename,
  dirname,
  extname,
  isAbsolute,
  join,
  relative,
} from 'node:path';
import { randomUUID } from 'node:crypto';
import { promisify } from 'node:util';
import type {
  StorageFileRow,
  YoutubeJobMeta,
  YoutubeJobProgress,
} from './youtube-job.types';
import { extractYoutubeVideoId, isYouTubeUrl } from './youtube-url';
import {
  consumeYtDlpStderrChunk,
  parseYtDlpDownloadProgressLine,
} from './youtube-ytdlp-progress';

/** yt-dlp / YouTube “not a bot” cookie guidance (same links as yt-dlp stderr). */
const YT_DLP_WIKI_COOKIES_FAQ =
  'https://github.com/yt-dlp/yt-dlp/wiki/FAQ#how-do-i-pass-cookies-to-yt-dlp';
const YT_DLP_WIKI_EXPORT_YOUTUBE_COOKIES =
  'https://github.com/yt-dlp/yt-dlp/wiki/Extractors#exporting-youtube-cookies';
const YT_DLP_WIKI_YOUTUBE_EXTRACTOR =
  'https://github.com/yt-dlp/yt-dlp/wiki/Extractors#youtube';

const LOG_TAIL_MAX = 40;

/**
 * PATH mở rộng cho lookup `yt-dlp` (systemd/PM2/Docker thường thiếu ~/.local/bin so với shell login).
 */
function augmentPathForBinaryLookup(pathEnv: string | undefined): string {
  const parts = (pathEnv ?? '').split(':').filter(Boolean);
  const extras: string[] = [process.env.YT_DLP_NODE_PATH ?? '', '/usr/local/bin', '/usr/bin', '/bin', '/snap/bin'];
  const home = process.env.HOME;
  if (home) {
    extras.push(join(home, '.local', 'bin'), join(home, 'bin'));
  }
  return [...extras, ...parts].join(':');
}

function tryResolveYtDlpOnPath(): string | undefined {
  const pathAug = augmentPathForBinaryLookup(process.env.PATH);
  const env = { ...process.env, PATH: pathAug };
  try {
    if (process.platform === 'win32') {
      const out = execFileSync('cmd.exe', ['/d', '/s', '/c', 'where yt-dlp'], {
        encoding: 'utf8',
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
        maxBuffer: 64 * 1024,
      }).trim();
      const line = out.split(/\r?\n/)[0]?.trim();
      if (line && existsSync(line)) {
        return line;
      }
    } else {
      const out = execFileSync('sh', ['-c', 'command -v yt-dlp'], {
        encoding: 'utf8',
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
        maxBuffer: 64 * 1024,
      }).trim();
      const line = out.split(/\r?\n/)[0]?.trim();
      if (line && existsSync(line)) {
        return line;
      }
    }
  } catch {
    /* ignore */
  }
  return undefined;
}
/** Số dòng format tối đa đưa vào logTail job (GET …/status); bản đủ nằm trong Logger. */
const FORMAT_LOG_TAIL_MAX = 28;
const execFileAsync = promisify(execFile);

/** Một phần tử trong `formats` của yt-dlp --dump-json. */
interface YtDlpFormatJson {
  format_id?: string;
  ext?: string;
  width?: number | null;
  height?: number | null;
  resolution?: string;
  vcodec?: string;
  acodec?: string;
  filesize?: number | null;
  filesize_approx?: number | null;
  format_note?: string;
}

function formatBytesShort(n: number | undefined | null): string {
  if (n == null || !Number.isFinite(n) || n <= 0) {
    return '-';
  }
  const units = ['B', 'KB', 'MB', 'GB'] as const;
  let v = n;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i += 1;
  }
  const rounded = i > 0 && v < 100 ? v.toFixed(1) : String(Math.round(v));
  return `${rounded}${units[i]}`;
}

function summarizeYtDlpFormatLine(f: YtDlpFormatJson): string {
  const id = String(f.format_id ?? '?').slice(0, 14);
  const ext = (f.ext ?? '-').slice(0, 5);
  const res =
    (f.resolution && String(f.resolution).trim()) ||
    (f.width && f.height ? `${f.width}x${f.height}` : '') ||
    '-';
  const vPart = (f.vcodec ?? 'none').toString().split(/[,.]/)[0] || 'none';
  const aPart = (f.acodec ?? 'none').toString().split(/[,.]/)[0] || 'none';
  const v = vPart.slice(0, 14);
  const a = aPart.slice(0, 10);
  const sz = formatBytesShort(f.filesize ?? f.filesize_approx);
  const note = (f.format_note ?? '').replace(/\s+/g, ' ').trim().slice(0, 18);
  const tail = note ? ` ${note}` : '';
  return `[fmt] ${id.padEnd(14)} ${ext.padEnd(4)} ${res.slice(0, 12).padEnd(12)} v:${v} a:${a} ~${sz}${tail}`;
}

/**
 * Tương đương hành vi mặc định yt-dlp được khuyến nghị ghi rõ: `bv*+ba/b`
 * — gộp video+audio tách; nếu chỉ có bản pre-merged (web_safari, v.v.) thì rơi xuống `b` (best).
 * Chỉ `bestvideo+bestaudio/best` không có `/b` dễ lỗi ngay từ bước download.
 */
const DEFAULT_YT_DLP_FORMAT = 'bv*+ba/b';

const DEFAULT_YT_DLP_FORMAT_FROM_BROWSER = 'bv*+ba/b';

/**
 * Các lần thử `-f` sau chuỗi mặc định / YT_DLP_FORMAT.
 * Mở rộng cho yt-dlp mới + YouTube (2025–2026): nhiều video chỉ còn subset codec / pre-merged;
 * `bestvideo*+bestaudio/best/b` và `bv+ba/b` thường cứu khi `bv*+ba/b` không khớp.
 */
const YT_DLP_FORMAT_RELAX_FALLBACKS: readonly string[] = [
  'bestvideo*+bestaudio/best/b',
  'bv+ba/b',
  'bestvideo[height<=1080]+bestaudio/best[height<=1080]/bestvideo+bestaudio/best',
  'bestvideo[height<=720]+bestaudio/best[height<=720]/bestvideo+bestaudio/best',
  'bestvideo[ext=mp4]+bestaudio[ext=m4a]/bestvideo+bestaudio/best',
  'bestvideo+bestaudio/best',
  'best',
  'worst',
] as const;

const DEFAULT_YT_DLP_RETRIES = 5;
const DEFAULT_YT_DLP_FRAGMENT_RETRIES = 5;
const DEFAULT_YT_DLP_SLEEP_INTERVAL = 1;

function siblingFfprobePath(ffmpegPath: string): string {
  const d = dirname(ffmpegPath);
  const b = ffmpegPath.split(/[/\\]/).pop() ?? ffmpegPath;
  if (/^ffprobe/i.test(b)) {
    return ffmpegPath;
  }
  if (/^ffmpeg\.exe$/i.test(b)) {
    return join(d, 'ffprobe.exe');
  }
  if (/^ffmpeg$/i.test(b)) {
    return join(d, 'ffprobe');
  }
  return join(d, /\.exe$/i.test(b) ? 'ffprobe.exe' : 'ffprobe');
}

function sanitizeFilename(name: string): string {
  return name
    .replace(/[/\\?%*:|"<>#{}`]/g, '_')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Escape % for yt-dlp -o templates (literal % must be %%). */
function escForOutputTmpl(s: string): string {
  return s.replace(/%/g, '%%');
}

/** Basename phải khớp (yt-dlp/ffmpeg; bỏ `.part` ở bước gọi walk). */
const YTDLP_MEDIA_FILENAME_RE =
  /\.(mp4|mkv|webm|mov|m4a|opus|avi|flv|mpeg|mpg|ts|m2ts|3gp|ogv|oga|mka|ytdl)$/i;

function collectMediaPathsSync(
  jobDir: string,
  namePredicate: (baseName: string) => boolean,
): { fullPath: string; size: number }[] {
  const out: { fullPath: string; size: number }[] = [];
  const walk = (dir: string): void => {
    let ents: import('node:fs').Dirent[];
    try {
      ents = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of ents) {
      const full = join(dir, ent.name);
      if (ent.isDirectory()) {
        walk(full);
      } else if (ent.isFile()) {
        if (ent.name.endsWith('.part')) {
          continue;
        }
        if (!namePredicate(ent.name)) {
          continue;
        }
        try {
          const st = statSync(full);
          if (st.isFile()) {
            out.push({ fullPath: full, size: st.size });
          }
        } catch {
          /* ignore */
        }
      }
    }
  };
  walk(jobDir);
  return out;
}

function buildJobDirListingHintSync(jobDir: string): string {
  const paths: string[] = [];
  const walk = (dir: string, depth: number): void => {
    if (depth > 8 || paths.length >= 35) {
      return;
    }
    let ents: import('node:fs').Dirent[];
    try {
      ents = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of ents) {
      if (paths.length >= 35) {
        return;
      }
      const full = join(dir, ent.name);
      const rel = relative(jobDir, full) || ent.name;
      if (ent.isDirectory()) {
        paths.push(`${rel}/`);
        walk(full, depth + 1);
      } else {
        paths.push(rel);
      }
    }
  };
  walk(jobDir, 0);
  if (!paths.length) {
    return ' (thư mục job trống hoặc không đọc được — kiểm tra STORAGE_DIR và quyền ghi.)';
  }
  return ` Có trong job: ${paths.join('; ')}${paths.length >= 35 ? '…' : ''}.`;
}

class YtDlpFailureError extends Error {
  constructor(
    message: string,
    readonly detailLines: string[],
    readonly code: number | null,
    readonly signal: NodeJS.Signals | null,
  ) {
    super(message);
    this.name = 'YtDlpFailureError';
  }
}

function isYoutubeBotChallengeText(text: string): boolean {
  const t = text.toLowerCase();
  return (
    t.includes('sign in to confirm') ||
    t.includes("confirm you're not a bot") ||
    t.includes('confirm you’re not a bot') ||
    (t.includes('not a bot') &&
      (t.includes('sign in') || t.includes('authentication')))
  );
}

function youtubeCookieEnvHint(): string {
  return (
    '\n\n[reup-api] YouTube is blocking anonymous access. In reup-api/.env set either:\n' +
    '  YT_DLP_COOKIES_FROM_BROWSER=chrome\n' +
    '    (or brave, firefox, edge, chromium, safari, vivaldi, opera, whale, … — same values as yt-dlp --cookies-from-browser)\n' +
    '  and/or export a Netscape cookie file and set:\n' +
    '  YT_DLP_COOKIEFILE=./path/to/youtube-cookies.txt\n\n' +
    `How to pass cookies: ${YT_DLP_WIKI_COOKIES_FAQ}\n` +
    `Exporting YouTube cookies: ${YT_DLP_WIKI_EXPORT_YOUTUBE_COOKIES}`
  );
}

function isRequestedFormatUnavailableText(text: string): boolean {
  return /requested format is not available/i.test(text);
}

/** YouTube blocks some InnerTube clients (“watch in the official app”). */
function isYoutubeAppRestrictionText(text: string): boolean {
  const t = text.toLowerCase();
  return (
    t.includes('not available on this app') ||
    t.includes('watch on the latest version of youtube')
  );
}

function youtubeAppClientHint(): string {
  return (
    '\n\n[reup-api] YouTube refused this client (“not available on this app” / playability). Try in order:\n' +
    '  • Update yt-dlp on the server: yt-dlp -U (or install the latest release / nightly).\n' +
    '  • Prefer web-style clients (reup-api default when YT_DLP_EXTRACTOR_ARGS is unset). Override if needed, e.g.:\n' +
    '      YT_DLP_EXTRACTOR_ARGS=youtube:player_client=web,ios,tv_embedded\n' +
    '    If web is blocked without login, export cookies and keep web first, or try: youtube:player_client=ios,web\n' +
    '  • For logged-in or age-gated videos: YT_DLP_COOKIES_FROM_BROWSER or YT_DLP_COOKIEFILE.\n' +
    '  • To use yt-dlp’s own evolving defaults only: YT_DLP_EXTRACTOR_ARGS=none\n' +
    `YouTube extractor options: ${YT_DLP_WIKI_YOUTUBE_EXTRACTOR}`
  );
}

function requestedFormatUnavailableHint(): string {
  const linuxExtra =
    process.platform === 'linux'
      ? '\n  • Linux/VPS: merge mặc định **mkv**; đồng bộ **YT_DLP_COOKIEFILE** với Mac; thử **YT_DLP_FORMAT_SORT** (vd. `+hasvid,+hasaud,res,br`) hoặc **YT_DLP_EXTRACTOR_ARGS=none** nếu client mặc định lọc hết format; thử **YT_DLP_FORCE_IPV4=1**; **YT_DLP_FFMPEG_LOCATION** đúng binary.\n'
      : '';
  return (
    '\n\n[reup-api] No yt-dlp format string matched this video. Options:\n' +
    '  • Broaden YT_DLP_FORMAT in .env (comma-separated fallbacks), or unset it to use built-in fallbacks.\n' +
    '  • Inspect formats: yt-dlp --list-formats "https://www.youtube.com/watch?v=VIDEO_ID"\n' +
    '  • Pick a working -f value and set YT_DLP_FORMAT=that_string\n' +
    '  • Recent yt-dlp + YouTube: some streams need cookies or different player_client; see wiki PO-token / SABR threads if list-formats shows formats but download still fails.\n' +
    '  • If this only fails on a headless server: copy the same YT_DLP_COOKIEFILE / cookies as on your Mac.' +
    linuxExtra
  );
}

function formatYtDlpFailureMessage(err: YtDlpFailureError): string {
  const tail = err.detailLines.slice(-12).join('\n');
  const where = tail ? `\n\n--- yt-dlp (last lines) ---\n${tail}` : '';
  const blob = `${err.message}\n${tail}`;
  const bot = isYoutubeBotChallengeText(blob);
  const appOnly = isYoutubeAppRestrictionText(blob);
  const fmtMissing = isRequestedFormatUnavailableText(blob);
  const base = `${err.message}${where}`;
  if (bot) {
    return base + youtubeCookieEnvHint();
  }
  if (appOnly) {
    return base + youtubeAppClientHint();
  }
  if (fmtMissing) {
    return base + requestedFormatUnavailableHint();
  }
  return base;
}

/** Spawned yt-dlp process (có thể kill khi DELETE job). */
type YtDlpKillable = ChildProcess;

function extractLeadingJsonObject(stdout: string): string {
  const t = stdout.trim();
  const i = t.indexOf('{');
  if (i < 0) {
    throw new Error('yt-dlp did not return JSON on stdout');
  }
  return t.slice(i);
}

/** Flags we pass to `yt-dlp` via argv (no wrapper lib). */
interface YtDlpCliOptions {
  dumpSingleJson?: boolean;
  skipDownload?: boolean;
  noWarnings?: boolean;
  noCheckCertificates?: boolean;
  noPlaylist?: boolean;
  cookies?: string;
  cookiesFromBrowser?: string;
  extractorArgs?: string;
  output?: string;
  restrictFilenames?: boolean;
  format?: string;
  retries?: number;
  fragmentRetries?: number;
  sleepInterval?: number;
  socketTimeout?: number;
  mergeOutputFormat?: string;
  formatSort?: string[];
  ffmpegLocation?: string;
  forceIpv4?: boolean;
  jsRuntime?: string;
  /** Mỗi phần tử → `--print`, `template` (vd. `%(title)s`). */
  prints?: string[];
  /** Ghi file `.info.json` cạnh media (để lấy lại title khi dump JSON lỗi). */
  writeInfoJson?: boolean;
  /** Mỗi cập nhật progress một dòng mới (dễ parse % trong log / API). */
  newline?: boolean;
}

function buildYtDlpArgv(opts: YtDlpCliOptions, url: string): string[] {
  const a: string[] = [];
  if (opts.noWarnings) {
    a.push('--no-warnings');
  }
  if (opts.newline) {
    a.push('--newline');
  }
  a.push('--js-runtimes', opts.jsRuntime || 'node');
  if (opts.noCheckCertificates) {
    a.push('--no-check-certificates');
  }
  if (opts.noPlaylist) {
    a.push('--no-playlist');
  }
  if (opts.forceIpv4) {
    a.push('-4');
  }
  if (opts.dumpSingleJson) {
    a.push('--dump-single-json');
  }
  if (opts.skipDownload) {
    a.push('--skip-download');
  }
  if (opts.restrictFilenames) {
    a.push('--restrict-filenames');
  }
  if (opts.retries != null) {
    a.push('--retries', String(opts.retries));
  }
  if (opts.fragmentRetries != null) {
    a.push('--fragment-retries', String(opts.fragmentRetries));
  }
  if (opts.sleepInterval != null) {
    a.push('--sleep-interval', String(opts.sleepInterval));
  }
  if (opts.socketTimeout != null) {
    a.push('--socket-timeout', String(opts.socketTimeout));
  }
  if (opts.cookies) {
    a.push('--cookies', opts.cookies);
  }
  if (opts.cookiesFromBrowser) {
    a.push('--cookies-from-browser', opts.cookiesFromBrowser);
  }
  if (opts.extractorArgs) {
    a.push('--extractor-args', opts.extractorArgs);
  }
  if (opts.formatSort?.length) {
    a.push('--format-sort', opts.formatSort.join(','));
  }
  if (opts.mergeOutputFormat) {
    a.push('--merge-output-format', opts.mergeOutputFormat);
  }
  if (opts.ffmpegLocation) {
    a.push('--ffmpeg-location', opts.ffmpegLocation);
  }
  if (opts.output) {
    a.push('-o', opts.output + '.mp4');
  }
  if (opts.format) {
    a.push('-f', opts.format);
  }
  if (opts.prints?.length) {
    for (const p of opts.prints) {
      if (p.trim()) {
        a.push('--print', p);
      }
    }
  }
  if (opts.writeInfoJson) {
    a.push('--write-info-json');
  }
  a.push(url);
  return a;
}

interface JobRecord {
  jobId: string;
  taskId: string;
  url: string;
  title?: string;
  status: YoutubeJobProgress['status'];
  phase: string;
  percent: number | null;
  logTail: string[];
  error?: string;
  fileName?: string;
  filePath?: string;
  /** Active yt-dlp `spawn` (metadata, cookie refresh, hoặc download) — kill khi DELETE job. */
  activeOp: YtDlpKillable | null;
}

@Injectable()
export class YoutubeService {
  private readonly logger = new Logger(YoutubeService.name);
  private readonly records = new Map<string, JobRecord>();
  /** Cache đường dẫn yt-dlp sau lần resolve đầu (tránh gọi `command -v` lặp). */
  private cachedYtDlpBinary: string | undefined;

  constructor(private readonly config: ConfigService) {}

  getJobProgress(jobId: string): YoutubeJobProgress {
    const r = this.records.get(jobId);
    if (!r) {
      throw new NotFoundException('Job not found');
    }
    return this.recordToProgress(r);
  }

  getJob(jobId: string): YoutubeJobMeta {
    const r = this.records.get(jobId);
    if (
      !r ||
      r.status !== 'completed' ||
      !r.filePath ||
      !existsSync(r.filePath)
    ) {
      throw new NotFoundException('Job not found or file already removed');
    }
    return {
      taskId: r.taskId,
      jobId: r.jobId,
      fileName: r.fileName!,
      filePath: r.filePath,
      url: r.url,
      title: r.title,
    };
  }

  /**
   * Title / fileName while job is in progress (or after completion while record exists).
   * Unlike `getJob()`, does not require `completed` or file on disk.
   */
  getJobDisplayMeta(jobId: string): { title?: string; fileName?: string } {
    const r = this.records.get(jobId);
    if (!r) {
      throw new NotFoundException('Job not found');
    }
    return { title: r.title, fileName: r.fileName };
  }

  createReadStream(jobId: string) {
    const meta = this.getJob(jobId);
    return createReadStream(meta.filePath);
  }

  async startDownloadJob(
    url: string,
  ): Promise<{ taskId: string; jobId: string; title?: string }> {
    const trimmed = url.trim();
    if (!isYouTubeUrl(trimmed)) {
      throw new BadRequestException('URL is not a supported YouTube link');
    }

    const storageRoot = this.config.get<string>('STORAGE_DIR', './storage');
    const jobId = randomUUID();
    const taskId = jobId;
    const jobDir = join(storageRoot, jobId);
    await mkdir(jobDir, { recursive: true });

    const record: JobRecord = {
      jobId,
      taskId,
      url: trimmed,
      title: undefined,
      status: 'downloading',
      phase: 'starting',
      percent: null,
      logTail: [],
      activeOp: null,
    };
    this.records.set(jobId, record);

    this.logger.log(`Job ${jobId} started (async, yt-dlp)`);

    try {
      console.log('prefetchTitleForSubmit start');
      await this.prefetchTitleForSubmit(record, trimmed);
      console.log('prefetchTitleForSubmit end');
    } catch (e: unknown) {
      this.records.delete(jobId);
      try {
        if (existsSync(jobDir)) {
          await rm(jobDir, { recursive: true, force: true });
        }
      } catch {
        /* ignore */
      }
      throw e;
    }

    void this.runDownloadPipeline(jobId, jobDir, trimmed, record).catch(
      (err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        this.logger.error(`Job ${jobId} failed: ${msg}`);
      },
    );

    return { taskId, jobId, title: record.title };
  }

  /**
   * Resolve video title before returning POST /youtube/jobs (same cookies/extractor as pipeline).
   */
  private async prefetchTitleForSubmit(
    record: JobRecord,
    url: string,
  ): Promise<void> {
    const bin = this.resolveYtDlpBinary();
    const cookie = this.youtubeCookieOpts();
    if (cookie.cookies && cookie.cookiesFromBrowser) {
      try {
        await this.refreshCookieFileFromBrowser(
          bin,
          url,
          cookie.cookies,
          cookie.cookiesFromBrowser,
          record,
        );
      } catch {
        /* pipeline will retry */
      }
    }
    const resolved = await this.resolveVideoMetadataForTitle(bin, url, record);
    let t = resolved.title?.trim();
    if (!t) {
      const vid = extractYoutubeVideoId(url);
      if (vid) {
        t = vid;
        this.pushLog(
          record,
          '[reup-api] JSON/--print không có title; dùng video ID cho job (có thể cập nhật từ .info.json sau tải).',
        );
      }
    }
    if (!t) {
      throw new BadRequestException(
        '[reup-api] Không lấy được tiêu đề từ YouTube (metadata, --print, và video ID đều không dùng được). Kiểm tra URL, cookies (YT_DLP_COOKIEFILE / YT_DLP_COOKIES_FROM_BROWSER), và yt-dlp mới nhất.',
      );
    }
    record.title = t;
  }

  private recordToProgress(r: JobRecord): YoutubeJobProgress {
    return {
      status: r.status,
      phase: r.phase,
      percent: r.percent,
      logTail: [...r.logTail],
      error: r.error,
    };
  }

  /** Ghi danh sách format từ dump JSON: logTail (rút gọn) + Logger (đủ dòng). */
  private logVideoFormatsToJobAndServer(
    record: JobRecord,
    formats: YtDlpFormatJson[] | undefined,
  ): void {
    if (!formats?.length) {
      this.pushLog(
        record,
        '[yt-dlp] Metadata không có formats[] (video hạn chế hoặc lỗi extractor).',
      );
      return;
    }
    this.pushLog(record, `[yt-dlp] Danh sách format (${formats.length}):`);
    const lines = formats.map((f) => summarizeYtDlpFormatLine(f));
    const cap = FORMAT_LOG_TAIL_MAX;
    for (let i = 0; i < Math.min(lines.length, cap); i++) {
      this.pushLog(record, lines[i]);
    }
    if (lines.length > cap) {
      this.pushLog(
        record,
        `[yt-dlp] … và ${lines.length - cap} format nữa (full: log server job ${record.jobId})`,
      );
    }
    this.logger.log(
      `[yt-dlp formats job=${record.jobId} n=${lines.length}]\n${lines.join('\n')}`,
    );
  }

  private pushLog(record: JobRecord, line: string) {
    const t = line.trim();
    if (!t) {
      return;
    }
    record.logTail.push(t);
    if (record.logTail.length > LOG_TAIL_MAX) {
      record.logTail.splice(0, record.logTail.length - LOG_TAIL_MAX);
    }
  }

  private resolveYtDlpBinary(): string {
    if (this.cachedYtDlpBinary !== undefined) {
      return this.cachedYtDlpBinary;
    }
    const fromEnv = this.config.get<string>('YT_DLP_PATH')?.trim();
    if (fromEnv) {
      const p = isAbsolute(fromEnv) ? fromEnv : join(process.cwd(), fromEnv);
      if (existsSync(p)) {
        this.cachedYtDlpBinary = p;
        return p;
      }
      this.logger.warn(
        `YT_DLP_PATH set but file missing: ${p} — thử tìm yt-dlp trên PATH (đã bổ sung ~/.local/bin, /snap/bin, …)`,
      );
    }
    const resolved = tryResolveYtDlpOnPath();
    if (resolved) {
      this.logger.debug(`yt-dlp resolved to absolute path: ${resolved}`);
      this.cachedYtDlpBinary = resolved;
      return resolved;
    }
    this.logger.warn(
      'Không resolve được yt-dlp (command -v). Trên Ubuntu hãy đặt YT_DLP_PATH=/đường/dầy/đủ/yt-dlp hoặc chỉnh PATH của service (systemd Environment=PATH=…).',
    );
    this.cachedYtDlpBinary = 'yt-dlp';
    return 'yt-dlp';
  }

  private ytDlpSpawnEnv(): NodeJS.ProcessEnv {
    return {
      ...process.env,
      PATH: augmentPathForBinaryLookup(process.env.PATH),
    };
  }

  /**
   * Chạy yt-dlp qua `spawn` (không dùng thư viện ngoài). `captureStdout` cho metadata JSON.
   */
  private runYtDlpProcess(
    bin: string,
    argv: string[],
    record: JobRecord,
    detail: string[],
    captureStdout: boolean,
  ): Promise<{
    exitCode: number | null;
    signal: NodeJS.Signals | null;
    stdout: string;
    stderr: string;
  }> {
    return new Promise((resolve, reject) => {
      const child = spawn(bin, argv, {
        env: this.ytDlpSpawnEnv(),
        stdio: captureStdout
          ? (['ignore', 'pipe', 'pipe'] as const)
          : (['ignore', 'ignore', 'pipe'] as const),
      });
      record.activeOp = child;
      let stdout = '';
      let stderr = '';
      let stderrBuf = '';
      child.stdout?.on('data', (c: Buffer | string) => {
        stdout += c.toString();
      });
      child.stderr?.on('data', (c: Buffer | string) => {
        const s = c.toString();
        stderr += s;
        const acc = consumeYtDlpStderrChunk(stderrBuf, s);
        stderrBuf = acc.nextBuffer;
        for (const line of acc.lines) {
          this.emitYtDlpStderrLine(record, line, detail);
        }
      });
      child.on('error', (err) => {
        if (record.activeOp === child) {
          record.activeOp = null;
        }
        reject(err);
      });
      child.on('close', (code, signal) => {
        if (record.activeOp === child) {
          record.activeOp = null;
        }
        if (stderrBuf.trim()) {
          this.emitYtDlpStderrLine(record, stderrBuf, detail);
          stderrBuf = '';
        }
        resolve({
          exitCode: code,
          signal: signal ?? null,
          stdout,
          stderr,
        });
      });
    });
  }

  private async logYtDlpVersionLine(
    bin: string,
    record: JobRecord,
  ): Promise<void> {
    try {
      const { stdout } = await execFileAsync(bin, ['--version'], {
        maxBuffer: 64 * 1024,
        env: this.ytDlpSpawnEnv(),
      });
      const v = stdout.trim();
      this.pushLog(
        record,
        v ? `[reup-api] yt-dlp ${v}` : '[reup-api] yt-dlp --version (empty)',
      );
    } catch {
      this.pushLog(
        record,
        `[reup-api] yt-dlp --version failed for "${bin}". Check YT_DLP_PATH and install.`,
      );
    }
  }

  private youtubeCookieOpts(): {
    cookies?: string;
    cookiesFromBrowser?: string;
  } {
    const cookieFile = this.config.get<string>('YT_DLP_COOKIEFILE')?.trim();
    const fromBrowser = this.config
      .get<string>('YT_DLP_COOKIES_FROM_BROWSER')
      ?.trim();
    const o: { cookies?: string; cookiesFromBrowser?: string } = {};
    if (cookieFile) {
      o.cookies = isAbsolute(cookieFile)
        ? cookieFile
        : join(process.cwd(), cookieFile);
    }
    if (fromBrowser) {
      o.cookiesFromBrowser = fromBrowser;
    }
    return o;
  }

  /**
   * Passed as `--extractor-args` on every yt-dlp run (metadata, cookie refresh, download).
   * When unset: default `youtube:player_client=web,ios,mweb` — web/ios first avoids many
   * “The following content is not available on this app” blocks that mweb/android clients hit.
   * Set `YT_DLP_EXTRACTOR_ARGS=none` (or `default`, `-`, `off`) to omit and use yt-dlp built-in defaults.
   */
  private resolveExtractorArgs(): string | undefined {
    const raw = this.config.get<string>('YT_DLP_EXTRACTOR_ARGS');
    const trimmed = typeof raw === 'string' ? raw.trim() : '';
    if (trimmed === '') {
      return 'youtube:player_client=web,ios,mweb';
    }
    const lower = trimmed.toLowerCase();
    if (
      lower === 'none' ||
      lower === 'default' ||
      lower === '-' ||
      lower === 'off'
    ) {
      return undefined;
    }
    return trimmed;
  }

  /**
   * Container sau bước merge (`--merge-output-format`).
   * Linux/VPS: mặc định **mkv** — ffmpeg từ apt thường mux vp9/opus sang mp4 kém, dễ bị lỗi “format”/merge.
   * macOS/Windows: mặc định **mp4**. `YT_DLP_MERGE_OUTPUT_FORMAT=none` bỏ hẳn flag.
   */
  private resolveMergeOutputFormat(): string | undefined {
    // const raw = this.config.get<string>('YT_DLP_MERGE_OUTPUT_FORMAT')?.trim();
    // if (!raw) {
    //   return process.platform === 'linux' ? 'mp4' : 'mp4';
    // }
    // const lower = raw.toLowerCase();
    // if (
    //   lower === 'none' ||
    //   lower === 'off' ||
    //   lower === '-' ||
    //   lower === 'auto'
    // ) {
    //   return undefined;
    // }
    // return raw;
    return 'mp4';
  }

  /** Optional `--format-sort` (yt-dlp `-S`). `none` / `-` / `off` = omit. */
  private resolveFormatSort(): string | undefined {
    const raw = this.config.get<string>('YT_DLP_FORMAT_SORT')?.trim();
    if (!raw) {
      return undefined;
    }
    const lower = raw.toLowerCase();
    if (lower === 'none' || lower === '-' || lower === 'off') {
      return undefined;
    }
    return raw;
  }

  /** Optional `--js-runtime` for EJS extractors (node, deno, ...). */
  private resolveJsRuntime(): string | undefined {
    const raw =
      this.config.get<string>('YT_DLP_JS_RUNTIME')?.trim() ||
      this.config.get<string>('YT_DLP_JS_RUNTIMES')?.trim();
    if (!raw) {
      return undefined;
    }
    const lower = raw.toLowerCase();
    if (lower === 'none' || lower === '-' || lower === 'off') {
      return undefined;
    }
    return raw;
  }

  private forceIpv4Enabled(): boolean {
    const raw = this.config.get<string>('YT_DLP_FORCE_IPV4')?.trim();
    if (!raw) {
      return false;
    }
    return ['1', 'true', 'yes', 'on'].includes(raw.toLowerCase());
  }

  private buildDownloadArgsOptions(
    outputTemplate: string,
    formatStr: string,
    extra: Partial<YtDlpCliOptions> = {},
  ): YtDlpCliOptions {
    const mergeFmt = this.resolveMergeOutputFormat();
    const o: YtDlpCliOptions = {
      output: outputTemplate,
      restrictFilenames: true,
      noCheckCertificates: true,
      noWarnings: true,
      newline: true,
      format: formatStr,
      retries: DEFAULT_YT_DLP_RETRIES,
      fragmentRetries: DEFAULT_YT_DLP_FRAGMENT_RETRIES,
      sleepInterval: DEFAULT_YT_DLP_SLEEP_INTERVAL,
      socketTimeout: 120,
      noPlaylist: true,
      writeInfoJson: true,
      ...this.youtubeCookieOpts(),
      ...extra,
    };
    const fsort = this.resolveFormatSort();
    if (fsort) {
      o.formatSort = fsort
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
    }
    if (mergeFmt) {
      o.mergeOutputFormat = mergeFmt;
    }
    const ffmpeg =
      this.config.get<string>('YT_DLP_FFMPEG_LOCATION')?.trim() ||
      this.config.get<string>('YTB_DW_FFMPEG_LOCATION')?.trim();
    if (ffmpeg) {
      const p = isAbsolute(ffmpeg) ? ffmpeg : join(process.cwd(), ffmpeg);
      o.ffmpegLocation = dirname(p);
    }
    const ea = this.resolveExtractorArgs();
    if (ea) {
      o.extractorArgs = ea;
    }
    const jsRuntime = this.resolveJsRuntime();
    if (jsRuntime) {
      o.jsRuntime = jsRuntime;
    }
    return o;
  }

  private emitYtDlpStderrLine(
    record: JobRecord,
    line: string,
    detail?: string[],
  ): void {
    const t = line.trim();
    if (!t) {
      return;
    }
    detail?.push(t);
    if (detail && detail.length > 400) {
      detail.splice(0, detail.length - 400);
    }
    this.pushLog(record, t);
    const { percent, phase } = parseYtDlpDownloadProgressLine(record, t);
    if (percent !== null) {
      record.percent = percent;
    }
    if (phase) {
      record.phase = phase;
    }
  }

  private rejectFromExecResult(
    detail: string[],
    stderr: string,
    exitCode: number | null,
    signal: NodeJS.Signals | null,
  ): never {
    const tail = (stderr || detail.slice(-24).join('\n')).trim();
    throw new YtDlpFailureError(
      tail || `yt-dlp exited with code ${exitCode ?? '?'}`,
      detail.length ? detail : stderr.split(/\r?\n/).filter(Boolean),
      exitCode,
      signal,
    );
  }

  private async refreshCookieFileFromBrowser(
    bin: string,
    url: string,
    cookiePath: string,
    browser: string,
    record: JobRecord,
  ): Promise<void> {
    this.pushLog(
      record,
      `[reup-api] Refreshing cookie jar via yt-dlp (--cookies-from-browser)…`,
    );
    const opts: YtDlpCliOptions = {
      skipDownload: true,
      noWarnings: true,
      noCheckCertificates: true,
      noPlaylist: true,
      cookies: cookiePath,
      cookiesFromBrowser: browser,
      forceIpv4: this.forceIpv4Enabled(),
    };
    const ea = this.resolveExtractorArgs();
    if (ea) {
      opts.extractorArgs = ea;
    }
    const jsRuntime = this.resolveJsRuntime();
    if (jsRuntime) {
      opts.jsRuntime = jsRuntime;
    }
    const argv = buildYtDlpArgv(opts, url);
    const detail: string[] = [];
    try {
      const res = await this.runYtDlpProcess(bin, argv, record, detail, false);
      if ((res.exitCode !== 0 && res.exitCode != null) || res.signal) {
        this.rejectFromExecResult(
          detail.length ? detail : res.stderr.split(/\r?\n/).filter(Boolean),
          res.stderr,
          res.exitCode,
          res.signal,
        );
      }
    } catch (e: unknown) {
      if (e instanceof YtDlpFailureError) {
        throw e;
      }
      const msg = e instanceof Error ? e.message : String(e);
      throw new YtDlpFailureError(msg, [...detail, msg], null, null);
    }
  }

  private audioStreamCheckDisabled(): boolean {
    const v = this.config
      .get<string>('YT_DLP_SKIP_AUDIO_STREAM_CHECK')
      ?.trim()
      .toLowerCase();
    return ['1', 'true', 'yes', 'on'].includes(v || '');
  }

  private resolveFfprobePath(): string {
    const explicit = this.config.get<string>('YT_DLP_FFPROBE_PATH')?.trim();
    if (explicit) {
      return isAbsolute(explicit) ? explicit : join(process.cwd(), explicit);
    }
    const ff =
      this.config.get<string>('YT_DLP_FFMPEG_LOCATION')?.trim() ||
      this.config.get<string>('YTB_DW_FFMPEG_LOCATION')?.trim();
    if (ff) {
      const p = isAbsolute(ff) ? ff : join(process.cwd(), ff);
      return siblingFfprobePath(p);
    }
    return 'ffprobe';
  }

  private async ffprobeFileHasAudioStream(
    filePath: string,
  ): Promise<'yes' | 'no' | 'unknown'> {
    const probe = this.resolveFfprobePath();
    try {
      const { stdout } = await execFileAsync(
        probe,
        ['-v', 'error', '-print_format', 'json', '-show_streams', filePath],
        { timeout: 120_000, maxBuffer: 20 * 1024 * 1024 },
      );
      const j = JSON.parse(stdout) as { streams?: { codec_type?: string }[] };
      if (!Array.isArray(j.streams)) {
        return 'unknown';
      }
      const has = j.streams.some((s) => s.codec_type === 'audio');
      return has ? 'yes' : 'no';
    } catch (e: unknown) {
      const err = e as NodeJS.ErrnoException;
      if (err?.code === 'ENOENT') {
        return 'unknown';
      }
      this.logger.debug(
        `ffprobe audio check failed (${probe}): ${err instanceof Error ? err.message : String(e)}`,
      );
      return 'unknown';
    }
  }

  private async assertDownloadedFileHasAudio(filePath: string): Promise<void> {
    if (this.audioStreamCheckDisabled()) {
      return;
    }
    const r = await this.ffprobeFileHasAudioStream(filePath);
    if (r === 'yes') {
      return;
    }
    if (r === 'unknown') {
      this.logger.warn(
        'ffprobe missing or failed; could not verify audio. Install ffmpeg (includes ffprobe) or set YT_DLP_FFPROBE_PATH.',
      );
      return;
    }
    throw new BadRequestException(
      '[reup-api] File video không có track âm thanh. Thử nguồn khác hoặc tạm tắt kiểm tra: YT_DLP_SKIP_AUDIO_STREAM_CHECK=1 — xem INTEGRATION.txt.',
    );
  }

  private parseFormatList(): string[] | null {
    const raw = this.config.get<string>('YT_DLP_FORMAT')?.trim();
    if (!raw) {
      return null;
    }
    const parts = raw
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    return parts.length ? parts : null;
  }

  private isRequestedFormatUnavailableError(err: YtDlpFailureError): boolean {
    const blob = `${err.message}\n${err.detailLines.join('\n')}`;
    return isRequestedFormatUnavailableText(blob);
  }

  private parseBestFormatIdFromListFormats(stdout: string): string | undefined {
    const lines = stdout.split(/\r?\n/);
    let best:
      | {
          id: string;
          score: number;
        }
      | undefined;

    for (const raw of lines) {
      const line = raw.trim();
      if (!line) {
        continue;
      }
      const m = /^([A-Za-z0-9._-]+)\s+/.exec(line);
      if (!m) {
        continue;
      }
      const id = m[1];
      if (id === 'ID' || id === 'format' || id === '[info]') {
        continue;
      }
      if (/storyboard|images?/i.test(line)) {
        continue;
      }

      const hasVideo = !/audio only/i.test(line);
      const hasAudio = !/video only/i.test(line);
      if (!hasVideo) {
        continue;
      }

      let height = 0;
      const p = /(\d{3,4})p/.exec(line);
      if (p?.[1]) {
        height = Number.parseInt(p[1], 10);
      } else {
        const r = /(\d{3,5})x(\d{3,5})/.exec(line);
        if (r?.[2]) {
          height = Number.parseInt(r[2], 10);
        }
      }

      let score = height;
      if (hasAudio) {
        score += 10_000;
      }
      if (/mp4/i.test(line)) {
        score += 200;
      }
      if (/dash|hls/i.test(line)) {
        score -= 100;
      }

      if (!best || score > best.score) {
        best = { id, score };
      }
    }

    return best?.id;
  }

  private async listFormatsAndPickBest(
    bin: string,
    url: string,
    record: JobRecord,
  ): Promise<{ output: string; bestFormatId?: string }> {
    const opts: YtDlpCliOptions = {
      noWarnings: true,
      noCheckCertificates: true,
      noPlaylist: true,
      forceIpv4: this.forceIpv4Enabled(),
      ...this.youtubeCookieOpts(),
    };
    const ea = this.resolveExtractorArgs();
    if (ea) {
      opts.extractorArgs = ea;
    }
    const jsRuntime = this.resolveJsRuntime();
    if (jsRuntime) {
      opts.jsRuntime = jsRuntime;
    }
    const argv = buildYtDlpArgv(opts, url);
    argv.unshift('--list-formats');

    const detail: string[] = [];
    const res = await this.runYtDlpProcess(bin, argv, record, detail, true);
    const out = [res.stdout, res.stderr].filter(Boolean).join('\n').trim();
    if ((res.exitCode !== 0 && res.exitCode != null) || res.signal) {
      this.rejectFromExecResult(
        detail.length ? detail : out.split(/\r?\n/).filter(Boolean),
        out,
        res.exitCode,
        res.signal,
      );
    }
    return {
      output: out,
      bestFormatId: this.parseBestFormatIdFromListFormats(out),
    };
  }

  private logListFormatsOutput(record: JobRecord, output: string): void {
    const lines = output
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);
    if (!lines.length) {
      this.pushLog(record, '[yt-dlp] --list-formats returned empty output.');
      return;
    }
    const cap = FORMAT_LOG_TAIL_MAX;
    this.pushLog(record, `[yt-dlp] --list-formats (${lines.length} lines):`);
    for (let i = 0; i < Math.min(lines.length, cap); i++) {
      this.pushLog(record, lines[i]);
    }
    if (lines.length > cap) {
      this.pushLog(
        record,
        `[yt-dlp] … và ${lines.length - cap} dòng nữa (full: log server job ${record.jobId})`,
      );
    }
    this.logger.log(
      `[yt-dlp --list-formats job=${record.jobId} n=${lines.length}]\n${lines.join('\n')}`,
    );
  }

  private wrapYtDlpUnknownError(e: unknown, detail: string[]): Error {
    if (e instanceof YtDlpFailureError) {
      return e;
    }
    const msg = e instanceof Error ? e.message : String(e);
    return new YtDlpFailureError(msg, [...detail, msg], null, null);
  }

  private async runYtDlpOnce(
    bin: string,
    url: string,
    args: YtDlpCliOptions,
    record: JobRecord,
  ): Promise<void> {
    const outputTemplate = args.output;
    if (!outputTemplate || typeof outputTemplate !== 'string') {
      throw new InternalServerErrorException(
        '[reup-api] Missing output template for yt-dlp download',
      );
    }
    const argv = buildYtDlpArgv(args, url);
    const detail: string[] = [];
    try {
      const res = await this.runYtDlpProcess(bin, argv, record, detail, false);
      if ((res.exitCode !== 0 && res.exitCode != null) || res.signal) {
        this.rejectFromExecResult(
          detail.length ? detail : res.stderr.split(/\r?\n/).filter(Boolean),
          res.stderr,
          res.exitCode,
          res.signal,
        );
      }
    } catch (e: unknown) {
      throw this.wrapYtDlpUnknownError(e, detail);
    }
  }

  /**
   * Fallback nhẹ khi `--dump-single-json` lỗi hoặc không có field `title`:
   * nhiều máy vẫn tải được với cùng cookie nhưng JSON đầy đủ bị chặn/bot.
   */
  private async fetchVideoTitleViaPrint(
    bin: string,
    url: string,
    record: JobRecord,
  ): Promise<string | undefined> {
    const opts: YtDlpCliOptions = {
      skipDownload: true,
      noWarnings: true,
      noCheckCertificates: true,
      noPlaylist: true,
      forceIpv4: this.forceIpv4Enabled(),
      prints: ['%(title)s'],
      ...this.youtubeCookieOpts(),
    };
    const ea = this.resolveExtractorArgs();
    if (ea) {
      opts.extractorArgs = ea;
    }
    const jsRuntime = this.resolveJsRuntime();
    if (jsRuntime) {
      opts.jsRuntime = jsRuntime;
    }
    const argv = buildYtDlpArgv(opts, url);
    const detail: string[] = [];
    try {
      const res = await this.runYtDlpProcess(bin, argv, record, detail, true);
      if ((res.exitCode !== 0 && res.exitCode != null) || res.signal) {
        return undefined;
      }
      const line = res.stdout
        .trim()
        .split(/\r?\n/)
        .map((l) => l.trim())
        .find(Boolean);
      return line || undefined;
    } catch {
      return undefined;
    }
  }

  /** Ưu tiên JSON đầy đủ; nếu thiếu title hoặc JSON lỗi thì thử `--print "%(title)s"`. */
  private async resolveVideoMetadataForTitle(
    bin: string,
    url: string,
    record: JobRecord,
  ): Promise<{ title?: string; formats?: YtDlpFormatJson[] }> {
    try {
      const meta = await this.fetchVideoMetadataJson(bin, url, record);
      const t = meta.title?.trim();
      if (t) {
        return { title: t, formats: meta.formats };
      }
      this.pushLog(
        record,
        '[reup-api] JSON metadata không có title, thử yt-dlp --print "%(title)s"…',
      );
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : String(e);
      this.pushLog(
        record,
        `[reup-api] --dump-single-json lỗi, thử --print title… (${msg.slice(0, 240)})`,
      );
    }
    const viaPrint = await this.fetchVideoTitleViaPrint(bin, url, record);
    const tp = viaPrint?.trim();
    if (tp) {
      this.pushLog(
        record,
        '[reup-api] Lấy tiêu đề bằng yt-dlp --print (fallback).',
      );
      return { title: tp, formats: undefined };
    }
    return {};
  }

  private async readTitleFromYtDlpInfoJson(
    jobDir: string,
  ): Promise<string | undefined> {
    let files: string[];
    try {
      files = await readdir(jobDir);
    } catch {
      return undefined;
    }
    const candidates = files.filter((f) => f.endsWith('.info.json'));
    for (const name of candidates.sort()) {
      try {
        const raw = await readFile(join(jobDir, name), 'utf8');
        const j = JSON.parse(raw) as { title?: string };
        const t = j.title?.trim();
        if (t) {
          return t;
        }
      } catch {
        continue;
      }
    }
    return undefined;
  }

  private async fetchVideoMetadataJson(
    bin: string,
    url: string,
    record: JobRecord,
  ): Promise<{ title?: string; formats?: YtDlpFormatJson[] }> {
    const opts: YtDlpCliOptions = {
      dumpSingleJson: true,
      skipDownload: true,
      noWarnings: true,
      noCheckCertificates: true,
      noPlaylist: true,
      forceIpv4: this.forceIpv4Enabled(),
      ...this.youtubeCookieOpts(),
    };
    const ea = this.resolveExtractorArgs();
    if (ea) {
      opts.extractorArgs = ea;
    }
    const argv = buildYtDlpArgv(opts, url);
    const detail: string[] = [];
    try {
      const res = await this.runYtDlpProcess(bin, argv, record, detail, true);
      if ((res.exitCode !== 0 && res.exitCode != null) || res.signal) {
        this.rejectFromExecResult(
          detail.length ? detail : res.stderr.split(/\r?\n/).filter(Boolean),
          res.stderr,
          res.exitCode,
          res.signal,
        );
      }
      const jsonText = extractLeadingJsonObject(res.stdout);
      return JSON.parse(jsonText) as {
        title?: string;
        formats?: YtDlpFormatJson[];
      };
    } catch (e: unknown) {
      if (e instanceof YtDlpFailureError) {
        throw e;
      }
      const msg = e instanceof Error ? e.message : String(e);
      throw new YtDlpFailureError(msg, [...detail, msg], null, null);
    }
  }

  private async runDownloadPipeline(
    jobId: string,
    jobDir: string,
    url: string,
    record: JobRecord,
  ): Promise<void> {
    console.log('runDownloadPipeline start');
    const bin = this.resolveYtDlpBinary();
    await this.logYtDlpVersionLine(bin, record);
    const cookie = this.youtubeCookieOpts();
    const mergeFmt = this.resolveMergeOutputFormat();
    const ffmpegCfg =
      this.config.get<string>('YT_DLP_FFMPEG_LOCATION')?.trim() ||
      this.config.get<string>('YTB_DW_FFMPEG_LOCATION')?.trim();
    this.pushLog(
      record,
      `[reup-api] platform=${process.platform} merge_output_format=${mergeFmt ?? 'yt-dlp default'} ffmpeg=${ffmpegCfg ? (isAbsolute(ffmpegCfg) ? ffmpegCfg : join(process.cwd(), ffmpegCfg)) : 'PATH'}`,
    );
    const ea = this.resolveExtractorArgs();
    this.pushLog(
      record,
      `[reup-api] extractor-args=${ea ?? '(omitted — YT_DLP_EXTRACTOR_ARGS=none, yt-dlp built-in clients)'}`,
    );
    const jsRuntime = this.resolveJsRuntime();
    this.pushLog(
      record,
      `[reup-api] js-runtime=${jsRuntime ?? '(off — YT_DLP_JS_RUNTIME not set)'}`,
    );
    const fsort = this.resolveFormatSort();
    this.pushLog(
      record,
      `[reup-api] format-sort=${fsort ?? '(not set — see YT_DLP_FORMAT_SORT in .env.example)'}`,
    );
    this.pushLog(
      record,
      `[reup-api] force-ipv4=${this.forceIpv4Enabled() ? 'on (-4)' : 'off'}`,
    );

    if (cookie.cookies && !existsSync(cookie.cookies)) {
      this.pushLog(
        record,
        `[reup-api] YT_DLP_COOKIEFILE not found on disk: ${cookie.cookies} — export cookies or fix the path. ${YT_DLP_WIKI_EXPORT_YOUTUBE_COOKIES}`,
      );
    }

    try {
      if (cookie.cookies && cookie.cookiesFromBrowser) {
        try {
          await this.refreshCookieFileFromBrowser(
            bin,
            url,
            cookie.cookies,
            cookie.cookiesFromBrowser,
            record,
          );
          console.log('refreshCookieFileFromBrowser done');
        } catch (e: unknown) {
          const msg = e instanceof Error ? e.message : String(e);
          this.pushLog(
            record,
            `[reup-api] Cookie refresh failed (continuing): ${msg}`,
          );
        }
      }

      record.phase = 'info';
      console.log(record, '[reup-api] Fetching metadata…');
      /** Slug for `-o` template (filesystem-safe); `record.title` giữ tiêu đề gốc từ YouTube. */
      try {
        if (record.title?.trim()) {
          this.pushLog(
            record,
            '[reup-api] Đã có title từ bước submit (bỏ fetch metadata lần 2).',
          );
        } else {
          const meta = await this.resolveVideoMetadataForTitle(bin, url, record);
          let raw = meta.title?.trim();
          if (!raw) {
            const vid = extractYoutubeVideoId(url);
            if (vid) {
              raw = vid;
              this.pushLog(
                record,
                '[reup-api] JSON/--print không có title; dùng video ID cho template tải.',
              );
            }
          }
          if (!raw) {
            throw new BadRequestException(
              '[reup-api] Không lấy được tiêu đề (metadata, --print, video ID).',
            );
          }
          record.title = raw;
          this.pushLog(record, `[yt-dlp] ${raw}`);
          this.logVideoFormatsToJobAndServer(record, meta?.formats);
        }
      } catch (e: unknown) {
        if (e instanceof BadRequestException) {
          throw e;
        }
        const msg = e instanceof Error ? e.message : String(e);
        this.pushLog(record, `[reup-api] Metadata fetch failed: ${msg}`);
        throw new BadRequestException(
          `[reup-api] Không lấy được metadata/tiêu đề video: ${msg}`,
        );
      }
      const titleForSlug = record.title?.trim();
      if (!titleForSlug) {
        throw new BadRequestException(
          '[reup-api] Thiếu tiêu đề video — không dùng tên file mặc định "video".',
        );
      }
      const safeSlug = sanitizeFilename(titleForSlug);
      if (!safeSlug) {
        throw new BadRequestException(
          '[reup-api] Tiêu đề không tạo được tên file hợp lệ sau khi chuẩn hóa.',
        );
      }
      const useBrowserFmt = Boolean(
        this.config.get<string>('YT_DLP_COOKIES_FROM_BROWSER')?.trim(),
      );
      const primaryDefault = useBrowserFmt
        ? DEFAULT_YT_DLP_FORMAT_FROM_BROWSER
        : DEFAULT_YT_DLP_FORMAT;
      const configuredFormats = this.parseFormatList();
      const formatAttempts: string[] = [];
      const seen = new Set<string>();
      const pushFmt = (f: string) => {
        const t = f.trim();
        if (!t || seen.has(t)) {
          return;
        }
        seen.add(t);
        formatAttempts.push(t);
      };
      if (configuredFormats?.length) {
        for (const f of configuredFormats) {
          pushFmt(f);
        }
      } else {
        pushFmt(primaryDefault);
      }
      for (const f of YT_DLP_FORMAT_RELAX_FALLBACKS) {
        pushFmt(f);
      }
      const rawTemplate =
        this.config.get<string>('YT_DLP_OUTPUT_TEMPLATE')?.trim() ||
        `${safeSlug}`;
      const escTmpl = escForOutputTmpl(rawTemplate);
      /** `path.join(job, '/abs')` → ghi ra ngoài job; ép về trong job. */
      let outputTemplate: string;
      if (isAbsolute(escTmpl)) {
        this.pushLog(
          record,
          '[reup-api] YT_DLP_OUTPUT_TEMPLATE là đường dẫn tuyệt đối — yt-dlp sẽ ghi ra ngoài thư mục job; ép basename template vào thư mục job.',
        );
        outputTemplate = join(jobDir, basename(escTmpl));
      } else {
        outputTemplate = join(jobDir, escTmpl);
      }
      let lastErr: unknown;
      this.pushLog(
        record,
        `[reup-api] format attempts (${formatAttempts.length}): ${formatAttempts.join(' | ')}`,
      );
      console.log(
        `[reup-api] format attempts (${formatAttempts.length}): ${formatAttempts.join(' | ')}`,
      );
      for (let attempt = 0; attempt < formatAttempts.length; attempt++) {
        const fmt = formatAttempts[attempt] ?? formatAttempts[0];
        console.log('fmt', fmt);
        record.phase = 'downloading';
        this.pushLog(
          record,
          `[reup-api] Downloading (format try ${attempt + 1}/${formatAttempts.length})…`,
        );
        try {
          await this.runYtDlpOnce(
            bin,
            url,
            this.buildDownloadArgsOptions(outputTemplate, fmt),
            record,
          );
          lastErr = undefined;
          break;
        } catch (e: unknown) {
          lastErr = e;
          if (
            e instanceof YtDlpFailureError &&
            attempt < formatAttempts.length - 1
          ) {
            this.pushLog(
              record,
              `[reup-api] Format failed, retrying with next format…`,
            );
            await new Promise((r) => setTimeout(r, 1500));
            continue;
          }
          throw e;
        }
      }

      if (
        lastErr instanceof YtDlpFailureError &&
        this.isRequestedFormatUnavailableError(lastErr)
      ) {
        this.pushLog(
          record,
          '[reup-api] Requested format unavailable — running yt-dlp --list-formats for diagnostics…',
        );
        try {
          const { output, bestFormatId } = await this.listFormatsAndPickBest(
            bin,
            url,
            record,
          );

          this.logListFormatsOutput(record, output);
          if (bestFormatId && !seen.has(bestFormatId)) {
            this.pushLog(
              record,
              `[reup-api] Auto-picked best listed format id=${bestFormatId}; retrying download…`,
            );
            await this.runYtDlpOnce(
              bin,
              url,
              this.buildDownloadArgsOptions(outputTemplate, bestFormatId),
              record,
            );
            lastErr = undefined;
          } else if (bestFormatId) {
            this.pushLog(
              record,
              `[reup-api] Auto-picked id=${bestFormatId} already tried; keeping previous error.`,
            );
          } else {
            this.pushLog(
              record,
              '[reup-api] Could not infer a best format id from --list-formats output.',
            );
          }
        } catch (probeErr: unknown) {
          const msg =
            probeErr instanceof Error ? probeErr.message : String(probeErr);
          this.pushLog(record, `[reup-api] --list-formats probe failed: ${msg}`);
        }
      }
      if (lastErr !== undefined && lastErr !== null) {
        if (lastErr instanceof Error) {
          throw lastErr;
        }
        const msg =
          typeof lastErr === 'string'
            ? lastErr
            : (() => {
                try {
                  return JSON.stringify(lastErr);
                } catch {
                  return 'Unknown error';
                }
              })();
        throw new InternalServerErrorException(msg);
      }

      /** Quét đệ quy: file có thể nằm trong thư mục con (vd. template `dl/%(title)s`). */
      const mediaCandidates = collectMediaPathsSync(jobDir, (n) =>
        YTDLP_MEDIA_FILENAME_RE.test(n),
      );

      if (!mediaCandidates.length) {
        throw new InternalServerErrorException(
          `[reup-api] Download finished but no media file found in job directory.${buildJobDirListingHintSync(jobDir)}`,
        );
      }
      mediaCandidates.sort((a, b) => b.size - a.size);
      const chosen = mediaCandidates[0]!;
      const filePath = chosen.fullPath;
      const fileName = basename(filePath);

      const titleFromInfo = await this.readTitleFromYtDlpInfoJson(jobDir);
      if (titleFromInfo && record.title?.trim() !== titleFromInfo) {
        record.title = titleFromInfo;
        this.pushLog(
          record,
          `[reup-api] Tiêu đề lấy từ .info.json (sau tải): ${titleFromInfo}`,
        );
      }

      try {
        await this.assertDownloadedFileHasAudio(filePath);
      } catch (e) {
        // Không xóa jobDir: trên VPS ffprobe đôi khi báo sai “no audio” với mkv/opus;
        // giữ file để kiểm tra tay hoặc bật YT_DLP_SKIP_AUDIO_STREAM_CHECK=1.
        const msg = e instanceof Error ? e.message : String(e);
        this.pushLog(
          record,
          `[reup-api] Kiểm tra âm thanh thất bại — **giữ nguyên file** trong ${jobDir}: ${msg}`,
        );
        this.logger.warn(
          `Job ${jobId}: audio check failed, keeping job dir ${jobDir}: ${msg}`,
        );
        throw e;
      }

      record.fileName = fileName;
      record.filePath = filePath;
      record.status = 'completed';
      if (!record.title) {
        record.title = fileName.replace(/\.[^.]+$/, '') || undefined;
      }
      record.phase = 'done';
      record.percent = 100;
      this.logger.log(`Job ${jobId} completed: ${record.title ?? fileName}`);
    } catch (err: unknown) {
      record.activeOp = null;
      if (record.status === 'completed') {
        throw err;
      }
      record.status = 'failed';
      record.phase = 'error';
      if (err instanceof BadRequestException) {
        record.error = err.message;
        throw err;
      }
      if (err instanceof YtDlpFailureError) {
        record.error = formatYtDlpFailureMessage(err);
        try {
          if (existsSync(jobDir)) {
            console.log('remove jobDir 1', jobDir, record.error);
            await rm(jobDir, { recursive: true, force: true });
          }
        } catch {
          /* ignore */
        }
        throw new BadRequestException(record.error);
      }
      record.error = err instanceof Error ? err.message : String(err);
      try {
        if (existsSync(jobDir)) {
          console.log('remove jobDir 2', jobDir, record.error);
          // await rm(jobDir, { recursive: true, force: true });
        }
      } catch {
        /* ignore */
      }
      throw err instanceof Error
        ? err
        : new InternalServerErrorException(record.error);
    }
  }

  getJobForDownload(jobId: string): YoutubeJobMeta {
    const r = this.records.get(jobId);
    if (!r) {
      throw new NotFoundException('Job not found');
    }
    if (r.status === 'downloading') {
      throw new ConflictException(
        'Job is still in progress; poll GET /youtube/jobs/:jobId/status until status is completed.',
      );
    }
    if (r.status === 'failed') {
      throw new BadRequestException(r.error ?? 'Download failed');
    }
    return this.getJob(jobId);
  }

  async deleteJob(jobId: string): Promise<void> {
    const record = this.records.get(jobId);
    const storageRoot = this.config.get<string>('STORAGE_DIR', './storage');
    const jobDir = join(storageRoot, jobId);

    if (record?.activeOp) {
      try {
        record.activeOp.kill('SIGKILL');
      } catch {
        /* ignore */
      }
      record.activeOp = null;
    }

    if (record) {
      this.records.delete(jobId);
    }

    if (existsSync(jobDir)) {
      await rm(jobDir, { recursive: true, force: true });
      this.logger.log(`Removed job directory ${jobId}`);
    } else if (!record) {
      throw new NotFoundException('Job not found');
    }
  }

  private static readonly jobIdDirRe =
    /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

  private isLikelyJobDir(name: string): boolean {
    return YoutubeService.jobIdDirRe.test(name);
  }

  /** File video lớn nhất trong cây thư mục job (bỏ .part). */
  private findLargestVideoInJobDir(jobDir: string): string | null {
    const videoExts = new Set(['.mp4', '.mkv', '.webm', '.mov']);
    const candidates = collectMediaPathsSync(jobDir, (n) =>
      videoExts.has(extname(n).toLowerCase()),
    );
    if (!candidates.length) {
      return null;
    }
    candidates.sort((a, b) => b.size - a.size);
    return candidates[0]!.fullPath;
  }

  /**
   * Meta để publish: ưu tiên job `completed` trong RAM; sau restart vẫn publish được nếu còn file trên disk.
   */
  resolvePublishMeta(jobId: string): YoutubeJobMeta {
    const r = this.records.get(jobId);
    if (r?.status === 'downloading') {
      throw new ConflictException(
        'Job đang tải xuống; chờ completed hoặc chọn job khác.',
      );
    }
    if (r?.status === 'completed' && r.filePath && existsSync(r.filePath)) {
      return this.getJob(jobId);
    }
    return this.metaFromDisk(jobId, r);
  }

  private metaFromDisk(jobId: string, r: JobRecord | undefined): YoutubeJobMeta {
    const storageRoot = this.config.get<string>('STORAGE_DIR', './storage');
    const jobDir = join(storageRoot, jobId);
    if (!existsSync(jobDir)) {
      throw new NotFoundException('Không thấy thư mục job hoặc đã bị xóa.');
    }
    const filePath = this.findLargestVideoInJobDir(jobDir);
    if (!filePath) {
      throw new NotFoundException('Không thấy file video trong thư mục job.');
    }
    const fileName = basename(filePath);
    const baseTitle = basename(fileName, extname(fileName));
    return {
      jobId,
      taskId: jobId,
      fileName,
      filePath,
      url: r?.url ?? '',
      title: r?.title ?? baseTitle,
    };
  }

  /** Liệt kê thư mục job trong STORAGE_DIR (UI quản lý file). */
  listStorageFiles(): StorageFileRow[] {
    const storageRoot = this.config.get<string>('STORAGE_DIR', './storage');
    let names: string[] = [];
    try {
      names = readdirSync(storageRoot);
    } catch {
      return [];
    }
    const rows: StorageFileRow[] = [];
    for (const name of names) {
      if (!this.isLikelyJobDir(name)) {
        continue;
      }
      const jobDir = join(storageRoot, name);
      let statDir: ReturnType<typeof statSync> | null = null;
      try {
        statDir = statSync(jobDir);
      } catch {
        continue;
      }
      if (!statDir.isDirectory()) {
        continue;
      }
      const rec = this.records.get(name);
      const videoPath = this.findLargestVideoInJobDir(jobDir);
      let sizeBytes: number | null = null;
      let fileName: string | null = null;
      if (videoPath) {
        try {
          sizeBytes = statSync(videoPath).size;
          fileName = basename(videoPath);
        } catch {
          /* ignore */
        }
      }
      rows.push({
        jobId: name,
        fileName,
        sizeBytes,
        recordStatus: rec?.status ?? null,
        title: rec?.title,
        url: rec?.url,
        hasVideoOnDisk: videoPath != null,
      });
    }
    rows.sort((a, b) => (b.sizeBytes ?? 0) - (a.sizeBytes ?? 0));
    return rows;
  }
}
