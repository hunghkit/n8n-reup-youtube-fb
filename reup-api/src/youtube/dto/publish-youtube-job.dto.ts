import { Transform } from 'class-transformer';
import { IsBoolean, IsOptional, IsString, MaxLength } from 'class-validator';

/** Body tùy chọn cho POST /youtube/jobs/:jobId/publish (Drive + Facebook chạy trên server). */
export class PublishYoutubeJobDto {
  @IsOptional()
  @IsString()
  @MaxLength(8000)
  /** Caption / mô tả video khi đăng lên Page (mặc định: title job hoặc env). */
  facebookMessage?: string;

  /**
   * Khi `true`: API trả 202 ngay, upload Facebook chạy nền — n8n poll `GET .../publish/status`
   * đến khi `phase === "completed"` hoặc `"failed"` (tránh timeout HTTP khi file lớn).
   */
  @IsOptional()
  @Transform(({ value }) => value === true || value === 'true' || value === 1)
  @IsBoolean()
  asyncPublish?: boolean;
}
