/**
 * Parse yt-dlp stderr for job progress (`GET …/status` → `process.percent` / `process.phase`).
 * yt-dlp often cập nhật cùng một dòng bằng `\r`; khi không TTY vẫn có thể nhận chunk nửa dòng — cần buffer + tách `\r`.
 */

export type YtDlpProgressParse = {
  percent: number | null;
  phase: string | null;
};

export function parseYtDlpDownloadProgressLine(record: any, line: string): YtDlpProgressParse {
  const t = line.trim();
  if (!t) {
    return { percent: null, phase: null };
  }

  const dm = /\[download\]\s+([\d.]+)\s*%/i.exec(t);
  if (dm) {
    const n = Number.parseFloat(dm[1]);
    if (Number.isFinite(n)) {
      const percent = Math.min(100, Math.max(0, Math.round(n)));
      console.log(record.title, 'Downlidng progress: ', percent);
      record.percent = percent;
      
      return {
        percent,
        phase: 'downloading',
      };
    }
  }

  if (/\[Merger\]|Merging formats/i.test(t)) {
    return { percent: null, phase: 'merging' };
  }
  if (/\[ExtractAudio\]|\[VideoConvertor\]|Post-process|Post-processing/i.test(t)) {
    return { percent: null, phase: 'postprocess' };
  }
  if (/\[download\]\s*Destination:/i.test(t)) {
    return { percent: 0, phase: 'downloading' };
  }
  return { percent: null, phase: null };
}

/**
 * Gom `chunk` vào `buffer`, trả về các dòng hoàn chỉnh đã tách `\n` và `\r`.
 */
export function consumeYtDlpStderrChunk(
  buffer: string,
  chunk: string,
): { nextBuffer: string; lines: string[] } {
  let s = buffer + chunk;
  const lines: string[] = [];

  while (true) {
    const nl = s.indexOf('\n');
    if (nl < 0) {
      break;
    }
    const rawLine = s.slice(0, nl);
    s = s.slice(nl + 1);
    for (const part of rawLine.split('\r')) {
      const x = part.trim();
      if (x) {
        lines.push(x);
      }
    }
  }

  while (true) {
    const cr = s.indexOf('\r');
    if (cr < 0) {
      break;
    }
    const part = s.slice(0, cr).trim();
    s = s.slice(cr + 1);
    if (part) {
      lines.push(part);
    }
  }

  return { nextBuffer: s, lines };
}
