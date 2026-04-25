import {
  consumeYtDlpStderrChunk,
  parseYtDlpDownloadProgressLine,
} from './youtube-ytdlp-progress';

describe('parseYtDlpDownloadProgressLine', () => {
  it('parses [download] X%', () => {
    expect(parseYtDlpDownloadProgressLine('[download]  45.2% of ~100MiB')).toEqual({
      percent: 45,
      phase: 'downloading',
    });
  });

  it('parses integer percent', () => {
    expect(parseYtDlpDownloadProgressLine('[download] 100% of 1.00MiB')).toEqual({
      percent: 100,
      phase: 'downloading',
    });
  });

  it('detects merger phase', () => {
    expect(parseYtDlpDownloadProgressLine('[Merger] Merging formats into "x.mp4"')).toEqual({
      percent: null,
      phase: 'merging',
    });
  });

  it('detects destination', () => {
    expect(parseYtDlpDownloadProgressLine('[download] Destination: /tmp/a.mp4')).toEqual({
      percent: 0,
      phase: 'downloading',
    });
  });
});

describe('consumeYtDlpStderrChunk', () => {
  it('buffers partial lines and splits CRLF', () => {
    let buf = '';
    let acc = consumeYtDlpStderrChunk(buf, '[download] 1');
    buf = acc.nextBuffer;
    expect(acc.lines).toEqual([]);

    acc = consumeYtDlpStderrChunk(buf, '0%\n');
    buf = acc.nextBuffer;
    expect(acc.lines).toEqual(['[download] 10%']);
  });

  it('emits carriage-return separated progress segments', () => {
    const { lines, nextBuffer } = consumeYtDlpStderrChunk(
      '',
      '[download]  1%\r[download]  2%\r',
    );
    expect(lines).toEqual(['[download]  1%', '[download]  2%']);
    expect(nextBuffer).toBe('');
  });
});
