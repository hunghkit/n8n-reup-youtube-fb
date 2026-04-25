import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { AppController } from './app.controller';
import { AppService } from './app.service';
import { AdminModule } from './admin/admin.module';
import { YoutubeModule } from './youtube/youtube.module';
import { TunnelModule } from './tunnel/tunnel.module';

@Module({
  imports: [
    ConfigModule.forRoot({ isGlobal: true }),
    YoutubeModule,
    AdminModule,
    TunnelModule,
  ],
  controllers: [AppController],
  providers: [AppService],
})
export class AppModule {}
