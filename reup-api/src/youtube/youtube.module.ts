import { Module } from '@nestjs/common';
import { TunnelModule } from '../tunnel/tunnel.module';
import { YoutubeController } from './youtube.controller';
import { YoutubePublishService } from './youtube-publish.service';
import { YoutubeService } from './youtube.service';
import { ApiKeyGuard } from './guards/api-key.guard';

@Module({
  imports: [TunnelModule],
  controllers: [YoutubeController],
  providers: [YoutubeService, YoutubePublishService, ApiKeyGuard],
  exports: [
    TunnelModule,
    YoutubeService,
    YoutubePublishService,
    ApiKeyGuard,
  ],
})
export class YoutubeModule {}
