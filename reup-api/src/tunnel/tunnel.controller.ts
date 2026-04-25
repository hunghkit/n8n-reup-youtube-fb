import { Controller, Get } from '@nestjs/common';
import { TunnelService } from './tunnel.service';

@Controller('tunnel')
export class TunnelController {
  constructor(private readonly tunnel: TunnelService) {}

  @Get('public-url')
  getPublicUrl() {
    return {
      publicUrl: this.tunnel.getPublicBaseUrl(),
      mode: this.tunnel.getMode(),
      cloudflaredRunning: this.tunnel.isCloudflaredRunning(),
      listenPort: this.tunnel.getApplicationListenPort(),
    };
  }
}
