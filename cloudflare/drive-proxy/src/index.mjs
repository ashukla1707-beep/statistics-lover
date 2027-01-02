import {
  isAllowedOrigin,
  isValidDriveFileId,
  isValidSingleByteRange,
  parseAllowedOrigins,
} from './security.mjs';
import {
  deletePlaybackAuthorizationCache,
  lookupPlaybackAuthorizationCache,
  storePlaybackAuthorizationCache,
} from './authorization-cache.mjs';

const GOOGLE_DRIVE_DOWNLOAD_URLS = (fileId) => [
  'https://drive.usercontent.google.com/download?id=' + encodeURIComponent(fileId) + '&export=download&confirm=t',
  'https://drive.google.com/uc?export=download&id=' + encodeURIComponent(fileId) + '&confirm=t',
];

async function fetchPlayableDriveResponse(fileId, method, headers, signal) {
  for (const url of GOOGLE_DRIVE_DOWNLOAD_URLS(fileId)) {
    let response;
    try {
      response = await fetch(url, { method, headers, redirect: 'follow', cache: 'no-store', signal });
    } catch {
      continue;
    }
    const contentType = (response.headers.get('content-type') || '').toLowerCase();
    if ((response.ok || response.status === 416) && !contentType.includes('text/html')) return response;
    await response.body?.cancel();
  }
  return null;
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

async function resolveAuthorizedDriveFile(lectureId, userToken, env) {
  const rawSupabaseUrl = env.SUPABASE_URL?.trim();
  const supabaseUrl = rawSupabaseUrl?.endsWith('/') ? rawSupabaseUrl.slice(0, -1) : rawSupabaseUrl;
  const publishableKey = env.SUPABASE_PUBLISHABLE_KEY?.trim() || env.SUPABASE_ANON_KEY?.trim();
  const sharedSecret = env.CLOUDFLARE_PROXY_SHARED_SECRET?.trim();
  if (!supabaseUrl || !publishableKey || !sharedSecret || sharedSecret.length < 32) {
    throw Object.assign(new Error('The protected video service is not configured.'), {
      status: 503,
      playbackCode: 'worker_configuration',
    });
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

  let response;
  try {
    // Do not forward the incoming media request's AbortSignal to this short
    // authorization call. Browsers routinely cancel/recreate media requests
    // while probing metadata and byte ranges; coupling that signal here can
    // abort the authorization hop before Supabase receives it.
    response = await fetch(supabaseUrl + '/functions/v1/cloudflare-drive-authorize', {
      method: 'POST',
      headers: {
        apikey: publishableKey,
        authorization: 'Bearer ' + userToken,
        'content-type': 'application/json',
        'x-cloudflare-proxy-secret': sharedSecret,
      },
      body: JSON.stringify({ lectureId }),
      cache: 'no-store',
      redirect: 'follow',
    });
  } catch {
    throw Object.assign(new Error('The Supabase authorization service could not be reached.'), {
      status: 502,
      playbackCode: 'supabase_authorization_network',
    });
  }

  // The project endpoint is fixed above. Refuse any redirect that leaves the
  // configured Supabase origin, even though normal same-origin redirects are
  // followed to support gateway canonicalization.
  if (response.url && new URL(response.url).origin !== new URL(supabaseUrl).origin) {
    await response.body?.cancel();
    throw Object.assign(new Error('The Supabase authorization service returned an unexpected redirect.'), {
      status: 502,
      playbackCode: 'supabase_authorization_redirect',
    });
  }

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
  const fileId = await resolveAuthorizedDriveFile(lectureId, userToken, env);
  const upstreamHeaders = new Headers({
    accept: 'video/mp4, application/octet-stream;q=0.9, */*;q=0.5',
    'accept-encoding': 'identity',
  });
  if (range) upstreamHeaders.set('range', range);
  const ifRange = request.headers.get('if-range');
  if (range && ifRange) upstreamHeaders.set('if-range', ifRange);

  // Admin-entered Drive links must be shared as "Anyone with the link – Viewer".
  // The Worker fetches them server-side and never redirects the student to Drive.
  const upstream = await fetchPlayableDriveResponse(fileId, request.method, upstreamHeaders, request.signal);
  if (!upstream) return jsonError(502, 'Google Drive did not return a playable video. Check that the file is a direct video and link-sharing permits viewing.', origin);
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
    const status = upstream.status === 403 ? 403 : upstream.status === 404 ? 404 : 502;
    return jsonError(status, status === 403
      ? 'Google Drive denied access. Check that link-sharing permits viewing.'
      : status === 404 ? 'The Google Drive recording could not be found.' : 'Google Drive could not provide this recording.', origin);
  }
  if (range && upstream.status === 200 && !ifRange) {
    await upstream.body?.cancel();
    return jsonError(502, 'Google Drive did not honor the requested byte range.', origin);
  }
  const upstreamType = (upstream.headers.get('content-type') || 'video/mp4').split(';')[0].trim().toLowerCase();
  if (upstreamType.startsWith('text/') || upstreamType === 'application/json' || upstreamType === 'application/problem+json') {
    await upstream.body?.cancel();
    return jsonError(502, 'Google Drive returned a confirmation page instead of video data. Check link-sharing and file type.', origin);
  }
  const contentType = upstreamType === 'application/octet-stream' ? 'video/mp4' : upstreamType;
  if (!contentType.startsWith('video/')) {
    await upstream.body?.cancel();
    return jsonError(415, 'This recording format is not supported.', origin);
  }
  if (request.method === 'HEAD') {
    await upstream.body?.cancel();
    return new Response(null, { status: upstream.status, headers: mediaHeaders(upstream, origin, contentType) });
  }
  return new Response(upstream.body, { status: upstream.status, headers: mediaHeaders(upstream, origin, contentType) });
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
    if (!origin || !isAllowedOrigin(origin, allowedOrigins)) {
      return new Response('Origin is not allowed.', {
        status: 403,
        headers: { 'cache-control': 'no-store', 'x-playback-error-code': 'origin_not_allowed' },
      });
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
        error?.playbackCode ? { 'x-playback-error-code': error.playbackCode } : {},
      );
    }
  },
};
