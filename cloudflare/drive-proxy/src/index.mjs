import {
  isValidDriveFileId,
  isValidSingleByteRange,
  parseAllowedOrigins,
} from './security.mjs';
import {
  deletePlaybackAuthorizationCache,
  lookupPlaybackAuthorizationCache,
  storePlaybackAuthorizationCache,
} from './authorization-cache.mjs';

const GOOGLE_TOKEN_URL = 'https://oauth2.googleapis.com/token';
const GOOGLE_DRIVE_FILES_URL = 'https://www.googleapis.com/drive/v3/files';
const GOOGLE_DRIVE_SCOPE = 'https://www.googleapis.com/auth/drive.readonly';

let cachedGoogleToken = null;
let googleTokenPromise = null;
let googlePrivateKeyPromise = null;

function encodeBase64Url(value) {
  const bytes = typeof value === 'string' ? new TextEncoder().encode(value) : value;
  let binary = '';
  for (let index = 0; index < bytes.length; index += 1) binary += String.fromCharCode(bytes[index]);
  return btoa(binary).replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
}

function decodePem(pem) {
  const base64 = pem
    .replace(/-----BEGIN PRIVATE KEY-----/g, '')
    .replace(/-----END PRIVATE KEY-----/g, '')
    .replace(/\s/g, '');
  const binary = atob(base64);
  return Uint8Array.from(binary, (character) => character.charCodeAt(0));
}

async function getGooglePrivateKey(env) {
  googlePrivateKeyPromise ??= (async () => {
    const pem = env.GOOGLE_SERVICE_ACCOUNT_PRIVATE_KEY?.replace(/\\n/g, '\n').trim();
    if (!pem || !pem.includes('BEGIN PRIVATE KEY')) {
      throw new Error('Google Drive service identity is not configured.');
    }
    return crypto.subtle.importKey(
      'pkcs8',
      decodePem(pem),
      { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
      false,
      ['sign'],
    );
  })();
  return googlePrivateKeyPromise;
}

async function mintGoogleAccessToken(env) {
  const email = env.GOOGLE_SERVICE_ACCOUNT_EMAIL?.trim();
  if (!email || !email.endsWith('.iam.gserviceaccount.com')) {
    throw new Error('Google Drive service identity is not configured.');
  }

  const issuedAt = Math.floor(Date.now() / 1000);
  const header = encodeBase64Url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const claims = encodeBase64Url(JSON.stringify({
    iss: email,
    scope: GOOGLE_DRIVE_SCOPE,
    aud: GOOGLE_TOKEN_URL,
    iat: issuedAt,
    exp: issuedAt + 3600,
  }));
  const signingInput = header + '.' + claims;
  const key = await getGooglePrivateKey(env);
  const signature = await crypto.subtle.sign(
    { name: 'RSASSA-PKCS1-v1_5' },
    key,
    new TextEncoder().encode(signingInput),
  );
  const assertion = signingInput + '.' + encodeBase64Url(new Uint8Array(signature));

  const response = await fetch(GOOGLE_TOKEN_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion,
    }),
    cache: 'no-store',
    redirect: 'error',
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error('Google Drive authentication is temporarily unavailable.');
  }

  const result = await response.json();
  if (typeof result?.access_token !== 'string' || !Number.isFinite(result?.expires_in)) {
    throw new Error('Google Drive authentication returned an invalid response.');
  }

  cachedGoogleToken = {
    value: result.access_token,
    expiresAt: Date.now() + Math.max(60, result.expires_in - 90) * 1000,
  };
  return cachedGoogleToken.value;
}

async function getGoogleAccessToken(env) {
  if (cachedGoogleToken && cachedGoogleToken.expiresAt > Date.now()) return cachedGoogleToken.value;
  googleTokenPromise ??= mintGoogleAccessToken(env).finally(() => {
    googleTokenPromise = null;
  });
  return googleTokenPromise;
}

function corsHeaders(origin) {
  return {
    'access-control-allow-origin': origin,
    'access-control-allow-methods': 'GET, HEAD, OPTIONS',
    'access-control-allow-headers': 'authorization, range, if-range',
    'access-control-expose-headers': 'Content-Length, Content-Range, Accept-Ranges, ETag, Last-Modified',
    'access-control-max-age': '600',
    'vary': 'Origin',
  };
}

function jsonError(status, message, origin, extra = {}) {
  return new Response(JSON.stringify({ error: message }), {
    status,
    headers: {
      ...corsHeaders(origin),
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'private, no-store, max-age=0',
      'pragma': 'no-cache',
      'x-content-type-options': 'nosniff',
      ...extra,
    },
  });
}

function bearerToken(request) {
  const match = (request.headers.get('authorization') || '').trim().match(/^Bearer\s+(\S+)$/i);
  return match?.[1] ?? null;
}

async function resolveAuthorizedDriveFile(lectureId, userToken, env, signal) {
  const rawSupabaseUrl = env.SUPABASE_URL?.trim();
  const supabaseUrl = rawSupabaseUrl?.endsWith('/') ? rawSupabaseUrl.slice(0, -1) : rawSupabaseUrl;
  const publishableKey = env.SUPABASE_PUBLISHABLE_KEY?.trim();
  const sharedSecret = env.CLOUDFLARE_PROXY_SHARED_SECRET?.trim();
  if (!supabaseUrl || !publishableKey || !sharedSecret || sharedSecret.length < 32) {
    throw Object.assign(new Error('The protected video service is not configured.'), { status: 503 });
  }

  // Cache keys are HMACs of the exact bearer token and lecture ID. Raw tokens are
  // never written to D1. Cache hits are bounded by both token expiry and 30 seconds.
  const playbackCache = await lookupPlaybackAuthorizationCache({
    db: env.PLAYBACK_DB,
    token: userToken,
    lectureId,
    secret: env.PLAYBACK_AUTH_CACHE_HMAC_SECRET,
  });
  if (playbackCache.fileId) return playbackCache.fileId;

  const response = await fetch(supabaseUrl + '/functions/v1/cloudflare-drive-authorize', {
    method: 'POST',
    headers: {
      apikey: publishableKey,
      authorization: 'Bearer ' + userToken,
      'content-type': 'application/json',
      'x-cloudflare-proxy-secret': sharedSecret,
    },
    body: JSON.stringify({ lectureId }),
    cache: 'no-store',
    redirect: 'error',
    signal,
  });

  if (!response.ok) {
    await response.body?.cancel();
    if ([401, 403, 404].includes(response.status)) {
      await deletePlaybackAuthorizationCache(env.PLAYBACK_DB, playbackCache);
    }
    if (response.status === 401) throw Object.assign(new Error('Sign in again to watch this recording.'), { status: 401 });
    if (response.status === 403) throw Object.assign(new Error('This recording is not available for your account.'), { status: 403 });
    if (response.status === 404) throw Object.assign(new Error('Recording not found.'), { status: 404 });
    throw Object.assign(new Error('The recording access check is temporarily unavailable.'), { status: 503 });
  }

  let result;
  try {
    result = await response.json();
  } catch {
    throw Object.assign(new Error('The recording access check returned an invalid response.'), { status: 502 });
  }

  if (!isValidDriveFileId(result?.fileId)) {
    await deletePlaybackAuthorizationCache(env.PLAYBACK_DB, playbackCache);
    throw Object.assign(new Error('No authorized Google Drive recording was found.'), { status: 404 });
  }

  await storePlaybackAuthorizationCache({
    db: env.PLAYBACK_DB,
    cache: playbackCache,
    fileId: result.fileId,
  });
  return result.fileId;
}

async function getGoogleDriveMetadata(fileId, accessToken, signal) {
  const url = GOOGLE_DRIVE_FILES_URL + '/' + encodeURIComponent(fileId)
    + '?fields=id,mimeType,size,trashed,modifiedTime';
  const response = await fetch(url, {
    headers: { authorization: 'Bearer ' + accessToken, accept: 'application/json' },
    cache: 'no-store',
    redirect: 'follow',
    signal,
  });
  if (!response.ok) {
    await response.body?.cancel();
    if (response.status === 404) throw Object.assign(new Error('The Google Drive recording could not be found.'), { status: 404 });
    throw Object.assign(new Error('Google Drive could not verify the recording metadata.'), { status: 502 });
  }

  const metadata = await response.json();
  if (metadata?.trashed === true || typeof metadata?.mimeType !== 'string') {
    throw Object.assign(new Error('The Google Drive recording is unavailable.'), { status: 404 });
  }
  if (!metadata.mimeType.startsWith('video/') && metadata.mimeType !== 'application/octet-stream') {
    throw Object.assign(new Error('This file is not a supported video recording.'), { status: 415 });
  }

  const size = typeof metadata.size === 'string' ? Number(metadata.size) : metadata.size;
  return {
    contentType: metadata.mimeType === 'application/octet-stream' ? 'video/mp4' : metadata.mimeType,
    size: Number.isSafeInteger(size) && size >= 0 ? size : null,
    lastModified: typeof metadata.modifiedTime === 'string' ? metadata.modifiedTime : null,
  };
}

function mediaHeaders(upstream, origin, contentType) {
  const headers = new Headers({
    ...corsHeaders(origin),
    'content-type': contentType,
    'content-disposition': 'inline; filename="statistics-lover-recording.mp4"',
    'accept-ranges': upstream.headers.get('accept-ranges') || 'bytes',
    'cache-control': 'private, no-store, max-age=0',
    'pragma': 'no-cache',
    'x-content-type-options': 'nosniff',
    'cross-origin-resource-policy': 'cross-origin',
    'x-robots-tag': 'noindex',
  });

  for (const name of ['content-length', 'content-range', 'etag', 'last-modified']) {
    const value = upstream.headers.get(name);
    if (value) headers.set(name, value);
  }
  return headers;
}

async function handleLectureRequest(request, lectureId, env, origin) {
  const range = request.headers.get('range');
  if (!isValidSingleByteRange(range)) return jsonError(400, 'Only one valid byte range may be requested.', origin);

  const userToken = bearerToken(request);
  if (!userToken) return jsonError(401, 'Sign in again to watch this recording.', origin);

  const fileId = await resolveAuthorizedDriveFile(lectureId, userToken, env, request.signal);
  const googleToken = await getGoogleAccessToken(env);

  if (request.method === 'HEAD') {
    const metadata = await getGoogleDriveMetadata(fileId, googleToken, request.signal);
    return new Response(null, {
      status: 200,
      headers: {
        ...corsHeaders(origin),
        'content-type': metadata.contentType,
        ...(metadata.size !== null ? { 'content-length': String(metadata.size) } : {}),
        ...(metadata.lastModified ? { 'last-modified': new Date(metadata.lastModified).toUTCString() } : {}),
        'accept-ranges': 'bytes',
        'content-disposition': 'inline; filename="statistics-lover-recording.mp4"',
        'cache-control': 'private, no-store, max-age=0',
        'x-content-type-options': 'nosniff',
      },
    });
  }

  const upstreamHeaders = new Headers({
    authorization: 'Bearer ' + googleToken,
    accept: 'video/mp4, application/octet-stream;q=0.9, */*;q=0.5',
    'accept-encoding': 'identity',
  });
  if (range) upstreamHeaders.set('range', range);
  const ifRange = request.headers.get('if-range');
  if (range && ifRange) upstreamHeaders.set('if-range', ifRange);

  const upstream = await fetch(
    GOOGLE_DRIVE_FILES_URL + '/' + encodeURIComponent(fileId) + '?alt=media',
    {
      method: 'GET',
      headers: upstreamHeaders,
      cache: 'no-store',
      redirect: 'follow',
      signal: request.signal,
    },
  );

  if (upstream.status === 416) {
    const contentRange = upstream.headers.get('content-range');
    await upstream.body?.cancel();
    return new Response(null, {
      status: 416,
      headers: {
        ...corsHeaders(origin),
        ...(contentRange ? { 'content-range': contentRange } : {}),
        'accept-ranges': 'bytes',
        'cache-control': 'private, no-store, max-age=0',
        'x-content-type-options': 'nosniff',
      },
    });
  }

  if (upstream.status !== 200 && upstream.status !== 206) {
    await upstream.body?.cancel();
    const status = upstream.status === 404 ? 404 : upstream.status === 429 ? 503 : 502;
    return jsonError(
      status,
      status === 404 ? 'The Google Drive recording could not be found.' : 'Google Drive could not provide this recording.',
      origin,
      status === 503 ? { 'retry-after': '5' } : {},
    );
  }

  if (range && upstream.status === 200 && !ifRange) {
    await upstream.body?.cancel();
    return jsonError(502, 'Google Drive did not honor the requested byte range.', origin);
  }

  const upstreamType = (upstream.headers.get('content-type') || 'video/mp4').split(';')[0].trim().toLowerCase();
  if (upstreamType.startsWith('text/') || upstreamType === 'application/json' || upstreamType === 'application/problem+json') {
    await upstream.body?.cancel();
    return jsonError(502, 'Google Drive did not return video data.', origin);
  }
  const contentType = upstreamType === 'application/octet-stream' ? 'video/mp4' : upstreamType;
  if (!contentType.startsWith('video/')) {
    await upstream.body?.cancel();
    return jsonError(415, 'This recording format is not supported.', origin);
  }

  // Return the upstream stream directly. Cloudflare streams the body; it is not buffered in Worker memory.
  return new Response(upstream.body, {
    status: upstream.status,
    headers: mediaHeaders(upstream, origin, contentType),
  });
}

export default {
  async scheduled(_controller, env) {
    if (!env.PLAYBACK_DB) return;
    const now = Math.floor(Date.now() / 1000);
    try {
      await env.PLAYBACK_DB.prepare(
        'DELETE FROM playback_authorization_cache WHERE cache_key IN (SELECT cache_key FROM playback_authorization_cache WHERE expires_at <= ?1 ORDER BY expires_at LIMIT 10000)',
      ).bind(now).run();
    } catch {
      // Expired entries are never selected for playback; cleanup failure is non-fatal.
    }
  },

  async fetch(request, env) {
    let url;
    try {
      url = new URL(request.url);
    } catch {
      return new Response('Invalid request.', { status: 400 });
    }

    if (url.pathname === '/healthz' && request.method === 'GET') {
      return new Response(JSON.stringify({ status: 'ok' }), {
        headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
      });
    }

    let allowedOrigins;
    try {
      allowedOrigins = parseAllowedOrigins(env.ALLOWED_ORIGINS);
    } catch {
      return new Response('The protected video service is not configured.', { status: 503 });
    }

    const origin = request.headers.get('origin');
    if (!origin || !allowedOrigins.has(origin)) {
      return new Response('Origin is not allowed.', { status: 403 });
    }

    const lectureMatch = url.pathname.match(/^\/v1\/lectures\/([0-9a-f-]{36})$/i);
    if (!lectureMatch || url.search) return jsonError(404, 'Route not found.', origin);

    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: corsHeaders(origin) });
    }
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      return jsonError(405, 'Method not allowed.', origin, { allow: 'GET, HEAD, OPTIONS' });
    }

    try {
      return await handleLectureRequest(request, lectureMatch[1], env, origin);
    } catch (error) {
      if (request.signal.aborted) return new Response(null, { status: 499 });
      const status = Number.isInteger(error?.status) ? error.status : 502;
      return jsonError(
        status,
        status < 500 ? error.message : 'The protected video service is temporarily unavailable.',
        origin,
      );
    }
  },
};
