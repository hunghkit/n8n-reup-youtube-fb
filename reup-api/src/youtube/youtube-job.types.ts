export type YoutubeJobStatusValue = 'downloading' | 'completed' | 'failed';

export interface YoutubeJobProgress {
  status: YoutubeJobStatusValue;
  phase: string;
  percent: number | null;
  /** Last log lines from the downloader (trimmed, capped) */
  logTail: string[];
  error?: string;
}

export interface YoutubeJobMeta {
  /** Same as jobId; stable id for tasks / n8n */
  taskId: string;
  jobId: string;
  fileName: string;
  filePath: string;
  url: string;
  title?: string;
}

/** Một job / thư mục trong STORAGE_DIR (UI quản lý file). */
export interface StorageFileRow {
  jobId: string;
  fileName: string | null;
  sizeBytes: number | null;
  /** Trạng thái record trong RAM (null = restart server, chỉ còn disk). */
  recordStatus: YoutubeJobStatusValue | null;
  title?: string;
  url?: string;
  /** Có file video trên disk (có thể thử publish; MP4 mới hợp lệ Facebook). */
  hasVideoOnDisk: boolean;
}
