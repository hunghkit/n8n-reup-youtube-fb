export function isYouTubeUrl(raw: string): boolean {
  try {
    const url = new URL(raw.trim());
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      return false;
    }
    const host = url.hostname.replace(/^www\./, '').toLowerCase();
    if (host === 'youtu.be') {
      const id = url.pathname.split('/').filter(Boolean)[0];
      return Boolean(id && /^[\w-]{6,}$/.test(id));
    }
    if (
      host === 'youtube.com' ||
      host === 'm.youtube.com' ||
      host === 'music.youtube.com'
    ) {
      if (url.pathname === '/watch' || url.pathname.startsWith('/watch')) {
        const v = url.searchParams.get('v');
        return Boolean(v && /^[\w-]{6,}$/.test(v));
      }
      if (url.pathname.startsWith('/shorts/')) {
        const id = url.pathname.split('/').filter(Boolean)[1];
        return Boolean(id && /^[\w-]{6,}$/.test(id));
      }
    }
    return false;
  } catch {
    return false;
  }
}

/** Returns the 11-character (or similar) video id for supported URLs, else null. */
export function extractYoutubeVideoId(raw: string): string | null {
  try {
    const url = new URL(raw.trim());
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      return null;
    }
    const host = url.hostname.replace(/^www\./, '').toLowerCase();
    if (host === 'youtu.be') {
      const id = url.pathname.split('/').filter(Boolean)[0];
      return id && /^[\w-]{6,}$/.test(id) ? id : null;
    }
    if (
      host === 'youtube.com' ||
      host === 'm.youtube.com' ||
      host === 'music.youtube.com'
    ) {
      if (url.pathname === '/watch' || url.pathname.startsWith('/watch')) {
        const v = url.searchParams.get('v');
        return v && /^[\w-]{6,}$/.test(v) ? v : null;
      }
      if (url.pathname.startsWith('/shorts/')) {
        const id = url.pathname.split('/').filter(Boolean)[1];
        return id && /^[\w-]{6,}$/.test(id) ? id : null;
      }
    }
    return null;
  } catch {
    return null;
  }
}
