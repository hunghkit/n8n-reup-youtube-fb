import {
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { ChildProcess } from 'node:child_process';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join } from 'node:path';
import type { TunnelMode, TunnelStateFile } from './tunnel-state';

const TRY_CLOUDFLARE_RE = /https:\/\/[a-z0-9-]+\.trycloudflare\.com\/?/i;

@Injectable()
export class TunnelService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(TunnelService.name);
  private child: ChildProcess | null = null;
  /** URL discovered this process (quick tunnel) or loaded once from disk/env */
  private resolvedPublicUrl: string | null = null;
  /** Set after HTTP server binds; cloudflared quick/named use this port */
  private applicationListenPort: number | null = null;
  private tunnelProcessStarted = false;

  constructor(private readonly config: ConfigService) {}

  private getStatePath(): string {
    const explicit = this.config.get<string>('TUNNEL_STATE_FILE');
    if (explicit) {
      return isAbsolute(explicit)
        ? explicit
        : join(process.cwd(), explicit.replace(/^\.\//, ''));
    }
    const storage = this.config.get<string>('STORAGE_DIR', './storage');
    const root = isAbsolute(storage)
      ? storage
      : join(process.cwd(), storage.replace(/^\.\//, ''));
    return join(root, 'cloudflare-tunnel.json');
  }

  private async readState(): Promise<TunnelStateFile | null> {
    const path = this.getStatePath();
    if (!existsSync(path)) {
      return null;
    }
    try {
      const raw = await readFile(path, 'utf8');
      return JSON.parse(raw) as TunnelStateFile;
    } catch {
      return null;
    }
  }

  private async writeState(partial: TunnelStateFile): Promise<void> {
    const path = this.getStatePath();
    await mkdir(dirname(path), { recursive: true });
    const prev = (await this.readState()) ?? {};
    const next: TunnelStateFile = {
      ...prev,
      ...partial,
      updatedAt: new Date().toISOString(),
    };
    await writeFile(path, `${JSON.stringify(next, null, 2)}\n`, 'utf8');
    this.logger.log(`Tunnel state saved: ${path}`);
  }

  getMode(): TunnelMode {
    const raw = (this.config.get<string>('TUNNEL_MODE') ?? 'off')
      .toLowerCase()
      .trim();
    if (raw === 'quick' || raw === 'named' || raw === 'static') {
      return raw;
    }
    if (raw === 'on' || raw === 'yes' || raw === 'true' || raw === '1') {
      return 'quick';
    }
    return 'off';
  }

  /** Dotenv does not expand ${PORT}; normalize so fileUrl is valid. */
  private expandPublicBaseUrlTemplate(
    raw: string | undefined,
  ): string | undefined {
    if (!raw?.trim()) {
      return undefined;
    }
    const port =
      this.applicationListenPort ??
      Number(this.config.get<string>('PORT') ?? process.env.PORT ?? 3000);
    return raw
      .trim()
      .replace(/\$\{PORT\}/gi, String(port))
      .replace(/\$PORT\b/g, String(port));
  }

  private isLoopbackHttpHost(hostWithOptionalPort: string): boolean {
    const raw = hostWithOptionalPort.split(':')[0].toLowerCase();
    const host = raw.replace(/^\[/, '').replace(/\]$/, '');
    return (
      host === 'localhost' ||
      host === '127.0.0.1' ||
      host === '0.0.0.0' ||
      host === '::1'
    );
  }

  private isLoopbackBaseUrl(url: string): boolean {
    try {
      return this.isLoopbackHttpHost(new URL(url).hostname);
    } catch {
      return false;
    }
  }

  /**
   * Base URL for absolute links (fileUrl, deleteUrl, n8n).
   * Priority: in-memory tunnel URL → request Host (same origin as caller) →
   * PUBLIC_BASE_URL (with ${PORT} expanded) → localhost + listen port.
   * For TUNNEL_MODE=quick, loopback PUBLIC_BASE_URL is skipped so n8n/cloud
   * does not receive fileUrl pointing at their own machine.
   */
  getPublicBaseUrl(fallback?: {
    protocol: string;
    host: string | undefined;
  }): string {
    if (this.resolvedPublicUrl) {
      return this.resolvedPublicUrl.replace(/\/$/, '');
    }
    const mode = this.getMode();
    const host = fallback?.host?.trim();
    if (host && fallback && !host.includes('${')) {
      if (mode !== 'quick' || !this.isLoopbackHttpHost(host)) {
        return `${fallback.protocol}://${host}`.replace(/\/$/, '');
      }
    }
    const fromEnv = this.expandPublicBaseUrlTemplate(
      this.config.get<string>('PUBLIC_BASE_URL'),
    )?.replace(/\/$/, '');
    if (fromEnv && !fromEnv.includes('${')) {
      if (mode !== 'quick' || !this.isLoopbackBaseUrl(fromEnv)) {
        return fromEnv;
      }
    }
    const port =
      this.applicationListenPort ??
      Number(this.config.get<string>('PORT') ?? process.env.PORT ?? 3000);
    return `http://127.0.0.1:${port}`;
  }

  /**
   * Load public URL from disk/env for static; resolve URL for named.
   * cloudflared (quick / named) starts in {@link afterListen} so the upstream
   * port matches the bound HTTP server.
   */
  async onModuleInit(): Promise<void> {
    const mode = this.getMode();
    if (mode === 'off') {
      return;
    }

    const fromEnv = this.expandPublicBaseUrlTemplate(
      this.config.get<string>('PUBLIC_BASE_URL'),
    )?.replace(/\/$/, '');
    const existing = await this.readState();

    if (mode === 'static') {
      const persisted = existing?.publicUrl?.replace(/\/$/, '');
      if (persisted) {
        this.resolvedPublicUrl = persisted;
        this.logger.log(`Tunnel static: using saved publicUrl (${persisted})`);
        return;
      }
      if (fromEnv) {
        this.resolvedPublicUrl = fromEnv;
        await this.writeState({ publicUrl: fromEnv, mode: 'static' });
        this.logger.log(
          `Tunnel static: persisted PUBLIC_BASE_URL to state file (${fromEnv})`,
        );
        return;
      }
      this.logger.warn(
        'TUNNEL_MODE=static but no publicUrl in state file and no PUBLIC_BASE_URL — set one of them.',
      );
      return;
    }

    if (mode === 'named') {
      const persisted = existing?.publicUrl?.replace(/\/$/, '');
      const url = persisted ?? fromEnv;
      if (!url) {
        this.logger.warn(
          'TUNNEL_MODE=named requires publicUrl in tunnel state file or PUBLIC_BASE_URL.',
        );
        return;
      }
      this.resolvedPublicUrl = url;
      if (!persisted && fromEnv) {
        await this.writeState({ publicUrl: url, mode: 'named' });
      }
      return;
    }
  }

  /**
   * Call from `main.ts` after `app.listen()` succeeds so quick tunnel targets
   * the real listening port (env PORT vs actual bind, e.g. ephemeral port).
   */
  async afterListen(boundPort: number): Promise<void> {
    this.applicationListenPort = boundPort;
    const mode = this.getMode();
    if (mode === 'off' || mode === 'static') {
      return;
    }
    if (this.tunnelProcessStarted) {
      return;
    }
    this.tunnelProcessStarted = true;

    if (mode === 'named') {
      this.spawnNamedTunnel();
      this.logger.log(
        `Tunnel (named) bound to app listen port ${boundPort} (ingress should target http://127.0.0.1:${boundPort})`,
      );
      return;
    }

    if (mode === 'quick') {
      this.spawnQuickTunnel(boundPort);
      const maxMs = Number(
        this.config.get<string>('TUNNEL_QUICK_URL_WAIT_MS') ?? '45000',
      );
      await this.waitForQuickPublicUrl(Number.isFinite(maxMs) ? maxMs : 45_000);
    }
  }

  /** Wait until cloudflared prints trycloudflare URL so getPublicBaseUrl is stable for external clients. */
  private async waitForQuickPublicUrl(maxMs: number): Promise<void> {
    const step = 150;
    const deadline = Date.now() + maxMs;
    while (Date.now() < deadline) {
      if (this.resolvedPublicUrl) {
        this.logger.log(
          `Quick tunnel public URL ready: ${this.resolvedPublicUrl.replace(/\/$/, '')}`,
        );
        return;
      }
      await new Promise<void>((r) => setTimeout(r, step));
    }
    this.logger.warn(
      `Quick tunnel URL not detected within ${maxMs}ms. ` +
        'Call the API using your trycloudflare Host (or set PUBLIC_BASE_URL to a non-loopback URL). ' +
        'You may increase TUNNEL_QUICK_URL_WAIT_MS.',
    );
  }

  /** Port the HTTP server is listening on, after {@link afterListen}; null before listen. */
  getApplicationListenPort(): number | null {
    return this.applicationListenPort;
  }

  onModuleDestroy(): void {
    if (this.child?.pid) {
      this.child.kill('SIGTERM');
      this.child = null;
    }
  }

  isCloudflaredRunning(): boolean {
    return this.child !== null && !this.child.killed;
  }

  private spawnNamedTunnel(): void {
    const configPath = this.config.get<string>('CLOUDFLARED_CONFIG');
    if (!configPath) {
      this.logger.warn(
        'TUNNEL_MODE=named requires CLOUDFLARED_CONFIG (path to cloudflared config.yml).',
      );
      return;
    }
    const absConfig = isAbsolute(configPath)
      ? configPath
      : join(process.cwd(), configPath.replace(/^\.\//, ''));
    if (!existsSync(absConfig)) {
      this.logger.warn(`CLOUDFLARED_CONFIG not found: ${absConfig}`);
      return;
    }
    const bin = this.config.get<string>('CLOUDFLARED_PATH', 'cloudflared');
    this.child = spawn(
      bin,
      ['tunnel', '--no-autoupdate', '--config', absConfig, 'run'],
      { stdio: ['ignore', 'pipe', 'pipe'] },
    );
    this.pipeCloudflaredLogs('named');
    this.child.on('error', (err: NodeJS.ErrnoException) => {
      if (err.code === 'ENOENT') {
        this.logger.error(
          `"${bin}" not found. Install cloudflared or set CLOUDFLARED_PATH.`,
        );
      } else {
        this.logger.error(err.message);
      }
    });
    this.child.on('exit', (code, signal) => {
      this.logger.warn(
        `cloudflared (named) exited code=${code} signal=${signal}`,
      );
      this.child = null;
    });
    this.logger.log(`cloudflared named tunnel started (config: ${absConfig})`);
  }

  private spawnQuickTunnel(boundPort: number): void {
    const localUrl = `http://127.0.0.1:${boundPort}`;
    const bin = this.config.get<string>('CLOUDFLARED_PATH', 'cloudflared');
    this.child = spawn(bin, ['tunnel', '--no-autoupdate', '--url', localUrl], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let buf = '';
    const onChunk = (chunk: Buffer) => {
      buf += chunk.toString();
      const m = buf.match(TRY_CLOUDFLARE_RE);
      if (m && !this.resolvedPublicUrl) {
        const url = m[0].replace(/\/$/, '');
        this.resolvedPublicUrl = url;
        void this.writeState({ publicUrl: url, mode: 'quick' });
        this.logger.log(`Quick tunnel URL: ${url}`);
      }
    };
    this.child.stdout?.on('data', onChunk);
    this.child.stderr?.on('data', onChunk);

    this.child.on('error', (err: NodeJS.ErrnoException) => {
      if (err.code === 'ENOENT') {
        this.logger.error(
          `"${bin}" not found. Install cloudflared or set CLOUDFLARED_PATH.`,
        );
      } else {
        this.logger.error(err.message);
      }
    });
    this.child.on('exit', (code, signal) => {
      this.logger.warn(
        `cloudflared (quick) exited code=${code} signal=${signal}`,
      );
      this.child = null;
      // Ephemeral hostname stops resolving; drop stale URL so clients fall back to Host / PUBLIC_BASE_URL.
      this.resolvedPublicUrl = null;
      void this.writeState({
        mode: 'quick',
        publicUrl: undefined,
      });
      this.logger.warn(
        'Quick tunnel URL is no longer valid. Restart the API (or wait for a new tunnel) and read GET /tunnel/public-url again.',
      );
    });
    this.logger.log(`cloudflared quick tunnel starting → ${localUrl}`);
  }

  private pipeCloudflaredLogs(label: string): void {
    const log = (
      stream: NodeJS.ReadableStream | null,
      level: 'log' | 'warn',
    ) => {
      stream?.on('data', (chunk: Buffer) => {
        const text = chunk.toString().trim();
        if (text) {
          this.logger[level](`[cloudflared:${label}] ${text}`);
        }
      });
    };
    log(this.child?.stdout ?? null, 'log');
    log(this.child?.stderr ?? null, 'warn');
  }
}
