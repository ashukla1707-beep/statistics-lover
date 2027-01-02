const DRIVE_FILE_ID_PATTERN = /^[A-Za-z0-9_-]{10,200}$/;

export function isValidDriveFileId(value) {
  return typeof value === 'string' && DRIVE_FILE_ID_PATTERN.test(value);
}

export function parseGoogleDriveFileId(reference) {
  if (typeof reference !== 'string' || !reference.trim()) return null;

  try {
    const url = new URL(reference);
    if (url.protocol !== 'https:' || url.hostname.toLowerCase() !== 'drive.google.com') {
      return null;
    }

    const pathMatch = url.pathname.match(/^\/file\/d\/([^/?#]+)/);
    const candidate = pathMatch?.[1]
      ?? (url.pathname === '/open' || url.pathname === '/uc' ? url.searchParams.get('id') : null);

    return isValidDriveFileId(candidate) ? candidate : null;
  } catch {
    return null;
  }
}

export function isValidSingleByteRange(value) {
  if (value == null || value === '') return true;
  return /^bytes=(?:\d+-\d*|-\d+)$/i.test(value.trim());
}

export function parseAllowedOrigins(value) {
  const origins = String(value ?? '')
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);

  if (origins.length === 0) {
    throw new Error('ALLOWED_ORIGINS must contain at least one HTTPS origin.');
  }

  return new Set(origins.map((origin) => {
    const parsed = new URL(origin);
    const isLocalDevelopment = ['localhost', '127.0.0.1'].includes(parsed.hostname);
    if (
      (parsed.protocol !== 'https:' && !(isLocalDevelopment && parsed.protocol === 'http:'))
      || parsed.origin !== origin
      || parsed.username
      || parsed.password
      || parsed.pathname !== '/'
      || parsed.search
      || parsed.hash
    ) {
      throw new Error('ALLOWED_ORIGINS entries must be exact HTTPS origins without paths.');
    }
    return parsed.origin;
  }));
}
