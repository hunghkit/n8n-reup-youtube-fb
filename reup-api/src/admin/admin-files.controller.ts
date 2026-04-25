import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  UseGuards,
} from '@nestjs/common';
import { PublishYoutubeJobDto } from '../youtube/dto/publish-youtube-job.dto';
import { ApiKeyGuard } from '../youtube/guards/api-key.guard';
import { YoutubePublishService } from '../youtube/youtube-publish.service';
import { YoutubeService } from '../youtube/youtube.service';

/** API cho UI quản lý file trên disk (list / xóa / publish lại Drive + Facebook). */
@Controller('admin/api/files')
@UseGuards(ApiKeyGuard)
export class AdminFilesController {
  constructor(
    private readonly youtube: YoutubeService,
    private readonly publish: YoutubePublishService,
  ) {}

  @Get()
  list() {
    return { files: this.youtube.listStorageFiles() };
  }

  @Delete(':jobId')
  @HttpCode(HttpStatus.OK)
  async remove(@Param('jobId', new ParseUUIDPipe()) jobId: string) {
    await this.youtube.deleteJob(jobId);
    return { ok: true, jobId };
  }

  @Post(':jobId/publish')
  @HttpCode(HttpStatus.OK)
  async republish(
    @Param('jobId', new ParseUUIDPipe()) jobId: string,
    @Body() dto: PublishYoutubeJobDto,
  ) {
    return this.publish.publishJob(jobId, dto);
  }
}
