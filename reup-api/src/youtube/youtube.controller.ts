import {
  Body,
  Controller,
  Delete,
  Get,
  Header,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  Req,
  Res,
  StreamableFile,
  UseGuards,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import { TunnelService } from '../tunnel/tunnel.service';
import { CreateYoutubeJobDto } from './dto/create-youtube-job.dto';
import { PublishYoutubeJobDto } from './dto/publish-youtube-job.dto';
import { ApiKeyGuard } from './guards/api-key.guard';
import { YoutubePublishService } from './youtube-publish.service';
import { YoutubeService } from './youtube.service';

@Controller('youtube')
@UseGuards(ApiKeyGuard)
export class YoutubeController {
  constructor(
    private readonly youtube: YoutubeService,
    private readonly tunnel: TunnelService,
    private readonly publish: YoutubePublishService,
  ) {}

  private jobLinks(base: string, id: string) {
    return {
      statusUrl: `${base}/youtube/jobs/${id}/status`,
      fileUrl: `${base}/youtube/jobs/${id}/file`,
      publishUrl: `${base}/youtube/jobs/${id}/publish`,
      deleteUrl: `${base}/youtube/jobs/${id}`,
      publishStatusUrl: `${base}/youtube/jobs/${id}/publish/status`,
    };
  }

  /**
   * Accepts a download job and returns immediately with `taskId` and URLs.
   * Poll `statusUrl` until `process.status === "completed"` (then `fileName` is set), then GET `fileUrl`.
   */
  @Post('jobs')
  @HttpCode(HttpStatus.ACCEPTED)
  async createJob(@Body() dto: CreateYoutubeJobDto, @Req() req: Request) {
    console.log('createJob start');
    const { taskId, jobId, title } = await this.youtube.startDownloadJob(
      dto.url,
    );
    console.log('createJob end');
    const base = this.tunnel.getPublicBaseUrl({
      protocol: req.protocol,
      host: req.get('host') ?? undefined,
    });
    return {
      taskId,
      jobId,
      title,
      ...this.jobLinks(base, taskId),
    };
  }

  @Get('jobs/:jobId/status')
  getStatus(@Param('jobId', new ParseUUIDPipe()) jobId: string) {
    const process = this.youtube.getJobProgress(jobId);
    const { title, fileName } = this.youtube.getJobDisplayMeta(jobId);
    const out: {
      taskId: string;
      jobId: string;
      title?: string;
      process: typeof process;
      fileName?: string;
    } = {
      taskId: jobId,
      jobId,
      title,
      process,
    };
    if (process.status === 'completed' && fileName) {
      out.fileName = fileName;
    }
    return out;
  }

  /**
   * Sau khi job `completed` và file còn trên disk: upload Facebook trên server.
   * Body `asyncPublish: true` → 202 + poll `GET .../publish/status` (tránh timeout client).
   */
  @Post('jobs/:jobId/publish')
  async publishJob(
    @Param('jobId', new ParseUUIDPipe()) jobId: string,
    @Body() dto: PublishYoutubeJobDto,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    if (dto.asyncPublish) {
      const base = this.tunnel.getPublicBaseUrl({
        protocol: req.protocol,
        host: req.get('host') ?? undefined,
      });
      this.publish.startPublishJobAsync(jobId, dto);
      res.status(HttpStatus.ACCEPTED);
      return {
        accepted: true,
        asyncPublish: true,
        jobId,
        ...this.jobLinks(base, jobId),
      };
    }
    const result = await this.publish.publishJob(jobId, dto);
    return { ...result, id: result.facebookVideoId };
  }

  @Get('jobs/:jobId/publish/status')
  getPublishStatus(@Param('jobId', new ParseUUIDPipe()) jobId: string) {
    return this.publish.getPublishStatus(jobId);
  }

  @Get('jobs/:jobId/file')
  @Header('Content-Type', 'application/octet-stream')
  getFile(@Param('jobId', new ParseUUIDPipe()) jobId: string) {
    const meta = this.youtube.getJobForDownload(jobId);
    const stream = this.youtube.createReadStream(jobId);
    return new StreamableFile(stream, {
      type: 'application/octet-stream',
      disposition: `attachment; filename="${encodeURIComponent(meta.fileName)}"`,
    });
  }

  @Delete('jobs/:jobId')
  async deleteJob(@Param('jobId', new ParseUUIDPipe()) jobId: string) {
    await this.youtube.deleteJob(jobId);
    return { ok: true, jobId };
  }
}
