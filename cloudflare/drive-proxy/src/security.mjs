const DRIVE_FILE_ID_PATTERN = /^[A-Za-z0-9_-]{10,200}$/;

export function isValidDriveFileId(value) {
  return typeof value === 'string' && DRIVE_FILE_ID_PATTERN.test(value);
}

export function parseGoogleDriveFileId(reference) {
  if (typeof reference !== 'string' || !reference.trim()) return null;

  try {
    const url = new URL(reference);
    if (url.protocol !== 'https:' || url.hostname.toLowerCase() !== 'drive.google.com') return null;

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
  const match = value.trim().match(/^bytes=(\d*)-(\d*)$/i);
  if (!match || (!match[1] && !match[2])) return false;
  if (!match[1]) return Number.isSafeInteger(Number(match[2])) && Number(match[2]) > 0;
  const start = Number(match[1]);
  if (!Number.isSafeInteger(start)) return false;
  if (!match[2]) return true;
  const end = Number(match[2]);
  return Number.isSafeInteger(end) && start <= end;
}

export function isAllowedOrigin(value, allowedOrigins) {
  if (typeof value !== 'string') return false;
  if (allowedOrigins.has(value)) return true;

  // Vercel creates a new immutable hostname for every Preview deployment.
  // Restrict the wildcard to this project's deployment naming convention;
  // never accept arbitrary *.vercel.app origins.
  try {
    const parsed = new URL(value);
    return parsed.protocol === 'https:'
      && parsed.origin === value
      && parsed.pathname === '/'
      && !parsed.search
      && !parsed.hash
      && !parsed.username
      && !parsed.password
      && /^statistics-lover-[a-z0-9-]+-statistics-lover\\.vercel\\.app$/i.test(parsed.hostname);
  } catch {
    return false;
  }
}

export function parseAllowedOrigins(value) {
  const origins = String(value ?? '').split(',').map((item) => item.trim()).filter(Boolean);
  if (origins.length === 0) throw new Error('ALLOWED_ORIGINS must contain at least one HTTPS origin.');

  return new Set(origins.map((origin) => {
    const parsed = new URL(origin);
    const local = ['localhost', '127.0.0.1'].includes(parsed.hostname);
    if (
      (parsed.protocol !== 'https:' && !(local && parsed.protocol === 'http:'))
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


/**
 * Reads only the expiry claim from a JWT. This value is used solely to cap a
 * cache entry created after Supabase has already verified the complete token.
 * It is never used as a substitute for signature or session verification.
 */
export function getJwtExpiration(token) {
  if (typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 3 || !parts[1]) return null;

  try {
    const normalized = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    const padded = normalized + '='.repeat((4 - normalized.length % 4) % 4);
    const binary = atob(padded);
    const bytes = Uint8Array.from(binary, (character) => character.charCodeAt(0));
    const payload = JSON.parse(new TextDecoder().decode(bytes));
    return Number.isSafeInteger(payload?.exp) && payload.exp > 0 ? payload.exp : null;
  } catch {
    return null;
  }
}
