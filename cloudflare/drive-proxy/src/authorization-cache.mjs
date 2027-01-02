import { getJwtExpiration, isValidDriveFileId } from './security.mjs';

export const PLAYBACK_AUTH_CACHE_TTL_SECONDS = 30;

function encodeBase64Url(bytes) {
  let binary = '';
  for (let index = 0; index < bytes.length; index += 1) binary += String.fromCharCode(bytes[index]);
  return btoa(binary).replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
}

export async function derivePlaybackAuthorizationCacheKey(token, lectureId, secret) {
  if (
    typeof token !== 'string'
    || typeof lectureId !== 'string'
    || typeof secret !== 'string'
    || new TextEncoder().encode(secret).byteLength < 32
    || !globalThis.crypto?.subtle
  ) return null;

  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const message = new TextEncoder().encode('statistics-lover-drive-playback-v1\\0' + lectureId + '\\n' + token);
  const signature = await crypto.subtle.sign('HMAC', key, message);
  return encodeBase64Url(new Uint8Array(signature));
}

/**
 * D1 contains only short-lived, previously authorized grants. A cache miss or D1
 * failure must fall through to the live Supabase authorization check.
 */
export async function lookupPlaybackAuthorizationCache({
  db,
  token,
  lectureId,
  secret,
  nowSeconds = Math.floor(Date.now() / 1000),
}) {
  if (!db || typeof secret !== 'string' || new TextEncoder().encode(secret).byteLength < 32) {
    return { cacheKey: null, fileId: null, tokenExpiresAt: null };
  }

  const tokenExpiresAt = getJwtExpiration(token);
  if (!Number.isSafeInteger(tokenExpiresAt) || tokenExpiresAt <= nowSeconds) {
    return { cacheKey: null, fileId: null, tokenExpiresAt: null };
  }

  let cacheKey;
  try {
    cacheKey = await derivePlaybackAuthorizationCacheKey(token, lectureId, secret);
  } catch {
    return { cacheKey: null, fileId: null, tokenExpiresAt };
  }
  if (!cacheKey) return { cacheKey: null, fileId: null, tokenExpiresAt };

  try {
    const row = await db.prepare(
      'SELECT drive_file_id FROM playback_authorization_cache WHERE cache_key = ?1 AND expires_at > ?2 LIMIT 1',
    ).bind(cacheKey, nowSeconds).first();
    return {
      cacheKey,
      fileId: isValidDriveFileId(row?.drive_file_id) ? row.drive_file_id : null,
      tokenExpiresAt,
    };
  } catch {
    // D1 must never become a single point of failure for authorization.
    return { cacheKey, fileId: null, tokenExpiresAt };
  }
}

export async function storePlaybackAuthorizationCache({
  db,
  cache,
  fileId,
  nowSeconds = Math.floor(Date.now() / 1000),
}) {
  if (!db || !cache?.cacheKey || !isValidDriveFileId(fileId)) return;
  const expiresAt = Math.min(
    nowSeconds + PLAYBACK_AUTH_CACHE_TTL_SECONDS,
    cache.tokenExpiresAt ?? 0,
  );
  if (expiresAt <= nowSeconds) return;

  try {
    await db.prepare(
      'INSERT INTO playback_authorization_cache (cache_key, drive_file_id, expires_at, created_at) VALUES (?1, ?2, ?3, ?4) ON CONFLICT(cache_key) DO UPDATE SET drive_file_id = excluded.drive_file_id, expires_at = excluded.expires_at, created_at = excluded.created_at',
    ).bind(cache.cacheKey, fileId, expiresAt, nowSeconds).run();
  } catch {
    // A successful live Supabase check remains valid for this request even if caching fails.
  }
}

export async function deletePlaybackAuthorizationCache(db, cache) {
  if (!db || !cache?.cacheKey) return;
  try {
    await db.prepare(
      'DELETE FROM playback_authorization_cache WHERE cache_key = ?1',
    ).bind(cache.cacheKey).run();
  } catch {
    // Cleanup is best-effort. Expiry still bounds the lifetime of each grant.
  }
}
