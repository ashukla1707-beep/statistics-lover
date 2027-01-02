import { createServer } from 'node:http';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { GoogleAuth } from 'google-auth-library';
import {
  isValidDriveFileId,
  isValidSingleByteRange,
  parseAllowedOrigins,
} from './security.mjs';

const PORT = positiveInteger(process.env.PORT, 8080);
const SUPABASE_URL = requiredEnv('SUPABASE_URL').replace(/\/$/, '');
const SUPABASE_PUBLISHABLE_KEY = (
  process.env.SUPABASE_PUBLISHABLE_KEY || process.env.SUPABASE_ANON_KEY || ''
).trim();
const ORACLE_PROXY_SHARED_SECRET = requiredEnv('ORACLE_PROXY_SHARED_SECRET');
const GOOGLE_SERVICE_ACCOUNT_JSON_BASE64 = requiredEnv('GOOGLE_SERVICE_ACCOUNT_JSON_BASE64');
const ALLOWED_ORIGINS = parseAllowedOrigins(process.env.ALLOWED_ORIGINS);
const MAX_CONCURRENT_STREAMS = positiveInteger(process.env.MAX_CONCURRENT_STREAMS, 40);

if (!SUPABASE_PUBLISHABLE_KEY) {
  throw new Error('SUPABASE_PUBLISHABLE_KEY is required.');
}
if (ORACLE_PROXY_SHARED_SECRET.length < 32) {
  throw new Error('ORACLE_PROXY_SHARED_SECRET must contain at least 32 characters.');
}

let serviceAccount;
try {
  serviceAccount = JSON.parse(Buffer.from(GOOGLE_SERVICE_ACCOUNT_JSON_BASE64, 'base64').toString('utf8'));
} catch {
  throw new Error('GOOGLE_SERVICE_ACCOUNT_JSON_BASE64 must be a base64-encoded service-account JSON document.');
}
if (
  serviceAccount?.type !== 'service_account'
  || typeof serviceAccount.client_email !== 'string'
  || typeof serviceAccount.private_key !== 'string'
) {
  throw new Error('The Google service-account credential is incomplete.');
}

const googleAuth = new GoogleAuth({
  credentials: serviceAccount,
  scopes: ['https://www.googleapis.com/auth/drive.readonly'],
});
let googleAuthClientPromise;
let activeStreams = 0;

function requiredEnv(name) {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(name + ' is required.');
  return value;
}

function positiveInteger(value, fallback) {
  const parsed = Number.parseInt(value ?? '', 10);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

function sendJson(res, status, message, extraHeaders = {}) {
  if (res.headersSent) {
    res.destroy();
    return;
  }
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'private, no-store, max-age=0',
    'x-content-type-options': 'nosniff',
    ...extraHeaders,
  });
  res.end(JSON.stringify({ error: message }));
}

function applyCors(req, res) {
  const origin = req.headers.origin;
  if (origin && !ALLOWED_ORIGINS.has(origin)) return false;

  if (origin) {
    res.setHeader('access-control-allow-origin', origin);
    res.setHeader('vary', 'Origin');
  }
  res.setHeader('access-control-allow-methods', 'GET, HEAD, OPTIONS');
  res.setHeader('access-control-allow-headers', 'authorization, range, if-range');
  res.setHeader('access-control-expose-headers', 'Content-Length, Content-Range, Accept-Ranges, ETag, Last-Modified');
  res.setHeader('access-control-max-age', '600');
  return true;
}

function bearerToken(req) {
  const value = req.headers.authorization?.trim() ?? '';
  const match = value.match(/^Bearer\s+(\S+)$/i);
  return match?.[1] ?? null;
}

async function resolveAuthorizedDriveFile(lectureId, userToken, signal) {
  const response = await fetch(SUPABASE_URL + '/functions/v1/oracle-drive-authorize', {
    method: 'POST',
    headers: {
      apikey: SUPABASE_PUBLISHABLE_KEY,
      authorization: 'Bearer ' + userToken,
      'content-type': 'application/json',
      'x-oracle-proxy-secret': ORACLE_PROXY_SHARED_SECRET,
    },
    body: JSON.stringify({ lectureId }),
    cache: 'no-store',
    redirect: 'error',
    signal,
  });

  if (!response.ok) {
    await response.body?.cancel();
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
    throw Object.assign(new Error('No authorized Google Drive recording was found.'), { status: 404 });
  }
  return result.fileId;
}

async function getGoogleAccessToken() {
  googleAuthClientPromise ??= googleAuth.getClient();
  const client = await googleAuthClientPromise;
  const result = await client.getAccessToken();
  const token = typeof result === 'string' ? result : result?.token;
  if (!token) throw new Error('Google Drive authentication did not return an access token.');
  return token;
}


async function getGoogleDriveMetadata(fileId, accessToken, signal) {
  const metadataUrl = 'https://www.googleapis.com/drive/v3/files/'
    + encodeURIComponent(fileId)
    + '?fields=id,mimeType,size,trashed,modifiedTime';
  const response = await fetch(metadataUrl, {
    headers: { authorization: 'Bearer ' + accessToken, accept: 'application/json' },
    cache: 'no-store',
    redirect: 'follow',
    signal,
  });
  if (!response.ok) {
    await response.body?.cancel();
    if (response.status === 404) {
      throw Object.assign(new Error('The Google Drive recording could not be found.'), { status: 404 });
    }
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

function copyUpstreamHeaders(upstream, res, contentType) {
  res.setHeader('content-type', contentType);
  res.setHeader('content-disposition', 'inline; filename="statistics-lover-recording.mp4"');
  res.setHeader('accept-ranges', upstream.headers.get('accept-ranges') || 'bytes');
  res.setHeader('cache-control', 'private, no-store, max-age=0');
  res.setHeader('pragma', 'no-cache');
  res.setHeader('x-content-type-options', 'nosniff');
  res.setHeader('cross-origin-resource-policy', 'cross-origin');

  for (const name of ['content-length', 'content-range', 'etag', 'last-modified']) {
    const value = upstream.headers.get(name);
    if (value) res.setHeader(name, value);
  }
}

const server = createServer(async (req, res) => {
  let url;
  try {
    url = new URL(req.url || '/', 'http://oracle-drive-proxy.internal');
  } catch {
    sendJson(res, 400, 'Invalid request.');
    return;
  }

  if (url.pathname === '/healthz' && req.method === 'GET') {
    res.writeHead(200, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    });
    res.end(JSON.stringify({ status: 'ok' }));
    return;
  }

  if (!applyCors(req, res)) {
    sendJson(res, 403, 'Origin is not allowed.');
    return;
  }

  const lectureMatch = url.pathname.match(/^\/v1\/lectures\/([0-9a-f-]{36})$/i);
  if (!lectureMatch || url.search) {
    sendJson(res, 404, 'Route not found.');
    return;
  }

  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    sendJson(res, 405, 'Method not allowed.', { allow: 'GET, HEAD, OPTIONS' });
    return;
  }

  const range = req.headers.range;
  if (!isValidSingleByteRange(range)) {
    sendJson(res, 400, 'Only one valid byte range may be requested.');
    return;
  }
  if (activeStreams >= MAX_CONCURRENT_STREAMS) {
    sendJson(res, 503, 'The video service is busy. Please try again shortly.', { 'retry-after': '5' });
    return;
  }

  activeStreams += 1;
  const controller = new AbortController();
  const abortForDisconnect = () => controller.abort();
  req.once('aborted', abortForDisconnect);
  res.once('close', () => {
    if (!res.writableEnded) abortForDisconnect();
  });

  try {
    const userToken = bearerToken(req);
    if (!userToken) {
      sendJson(res, 401, 'Sign in again to watch this recording.');
      return;
    }

    const lectureId = lectureMatch[1];
    const fileId = await resolveAuthorizedDriveFile(lectureId, userToken, controller.signal);
    const googleToken = await getGoogleAccessToken();

    if (req.method === 'HEAD') {
      const metadata = await getGoogleDriveMetadata(fileId, googleToken, controller.signal);
      res.writeHead(200, {
        'content-type': metadata.contentType,
        ...(metadata.size !== null ? { 'content-length': String(metadata.size) } : {}),
        ...(metadata.lastModified ? { 'last-modified': new Date(metadata.lastModified).toUTCString() } : {}),
        'accept-ranges': 'bytes',
        'content-disposition': 'inline; filename="statistics-lover-recording.mp4"',
        'cache-control': 'private, no-store, max-age=0',
        'x-content-type-options': 'nosniff',
      });
      res.end();
      return;
    }

    const upstreamHeaders = new Headers({
      authorization: 'Bearer ' + googleToken,
      accept: 'video/mp4, application/octet-stream;q=0.9, */*;q=0.5',
      'accept-encoding': 'identity',
    });
    if (range) upstreamHeaders.set('range', range);

    const ifRange = req.headers['if-range'];
    if (range && typeof ifRange === 'string') upstreamHeaders.set('if-range', ifRange);

    const driveUrl = 'https://www.googleapis.com/drive/v3/files/'
      + encodeURIComponent(fileId) + '?alt=media';
    const upstream = await fetch(driveUrl, {
      method: 'GET',
      headers: upstreamHeaders,
      cache: 'no-store',
      redirect: 'follow',
      signal: controller.signal,
    });

    if (upstream.status === 416) {
      const contentRange = upstream.headers.get('content-range');
      await upstream.body?.cancel();
      res.writeHead(416, {
        ...(contentRange ? { 'content-range': contentRange } : {}),
        'accept-ranges': 'bytes',
        'cache-control': 'private, no-store, max-age=0',
        'x-content-type-options': 'nosniff',
      });
      res.end();
      return;
    }

    if (upstream.status !== 200 && upstream.status !== 206) {
      await upstream.body?.cancel();
      const status = upstream.status === 404 ? 404 : upstream.status === 429 ? 503 : 502;
      sendJson(
        res,
        status,
        status === 404
          ? 'The Google Drive recording could not be found.'
          : 'Google Drive could not provide this recording.',
      );
      return;
    }

    if (range && upstream.status === 200 && typeof ifRange !== 'string') {
      await upstream.body?.cancel();
      sendJson(res, 502, 'Google Drive did not honor the requested byte range.');
      return;
    }

    const upstreamType = (upstream.headers.get('content-type') || 'video/mp4')
      .split(';')[0].trim().toLowerCase();
    if (
      upstreamType.startsWith('text/')
      || upstreamType === 'application/json'
      || upstreamType === 'application/problem+json'
    ) {
      await upstream.body?.cancel();
      sendJson(res, 502, 'Google Drive did not return video data.');
      return;
    }

    const contentType = upstreamType === 'application/octet-stream' ? 'video/mp4' : upstreamType;
    if (!contentType.startsWith('video/')) {
      await upstream.body?.cancel();
      sendJson(res, 415, 'This recording format is not supported.');
      return;
    }

    copyUpstreamHeaders(upstream, res, contentType);
    res.writeHead(upstream.status);

    if (!upstream.body) {
      await upstream.body?.cancel();
      res.end();
      return;
    }

    await pipeline(Readable.fromWeb(upstream.body), res);
  } catch (error) {
    if (controller.signal.aborted) {
      if (!res.destroyed) res.destroy();
      return;
    }
    const status = Number.isInteger(error?.status) ? error.status : 502;
    if (!res.headersSent) {
      sendJson(res, status, status < 500 ? error.message : 'The protected video service is temporarily unavailable.');
    } else if (!res.destroyed) {
      res.destroy();
    }
    process.stderr.write('drive-proxy request failed status=' + status + '\n');
  } finally {
    req.removeListener('aborted', abortForDisconnect);
    activeStreams = Math.max(0, activeStreams - 1);
  }
});

server.requestTimeout = 0;
server.headersTimeout = 15_000;
server.keepAliveTimeout = 5_000;

server.listen(PORT, '127.0.0.1', () => {
  process.stdout.write('Statistics Lover Oracle Drive proxy listening on 127.0.0.1:' + PORT + '\n');
});
