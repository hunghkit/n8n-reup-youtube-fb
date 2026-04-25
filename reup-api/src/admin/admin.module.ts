import { Module } from '@nestjs/common';
import { YoutubeModule } from '../youtube/youtube.module';
import { AdminFilesController } from './admin-files.controller';

@Module({
  imports: [YoutubeModule],
  controllers: [AdminFilesController],
})
export class AdminModule {}
