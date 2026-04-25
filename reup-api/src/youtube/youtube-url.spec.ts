import { isYouTubeUrl } from './youtube-url';

describe('isYouTubeUrl', () => {
  it('accepts watch URLs', () => {
    expect(isYouTubeUrl('https://www.youtube.com/watch?v=dQw4w9WgXcQ')).toBe(
      true,
    );
    expect(
      isYouTubeUrl(
        'https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=1s&feature=share',
      ),
    ).toBe(true);
  });

  it('accepts shorts and youtu.be', () => {
    expect(isYouTubeUrl('https://youtu.be/dQw4w9WgXcQ')).toBe(true);
    expect(isYouTubeUrl('https://www.youtube.com/shorts/dQw4w9WgXcQ')).toBe(
      true,
    );
  });

  it('accepts m.youtube.com', () => {
    expect(isYouTubeUrl('https://m.youtube.com/watch?v=dQw4w9WgXcQ')).toBe(
      true,
    );
  });

  it('rejects non-youtube', () => {
    expect(isYouTubeUrl('https://example.com/watch?v=dQw4w9WgXcQ')).toBe(false);
    expect(isYouTubeUrl('not a url')).toBe(false);
  });
});
