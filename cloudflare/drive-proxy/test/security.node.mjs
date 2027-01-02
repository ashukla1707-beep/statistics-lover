import test from 'node:test';
import assert from 'node:assert/strict';
import {
  getJwtExpiration,
  isAllowedOrigin,\n  isValidDriveFileId,
  isValidSingleByteRange,
  parseAllowedOrigins,
  parseGoogleDriveFileId,
} from '../src/security.mjs';
import {
  derivePlaybackAuthorizationCacheKey,
  lookupPlaybackAuthorizationCache,
  storePlaybackAuthorizationCache,
} from '../src/authorization-cache.mjs';
import { webcrypto } from 'node:crypto';

globalThis.crypto ??= webcrypto;

test('extracts Google Drive file IDs from supported link forms', () => {
  const id = '1AbCdEfGhIjKlMnOpQrStUvWxYz_12345';
  assert.equal(parseGoogleDriveFileId('https://drive.google.com/file/d/' + id + '/view'), id);
  assert.equal(parseGoogleDriveFileId('https://drive.google.com/open?id=' + id), id);
  assert.equal(parseGoogleDriveFileId('https://drive.google.com/uc?id=' + id), id);
});

test('rejects non-Drive links and malformed IDs', () => {
  assert.equal(parseGoogleDriveFileId('https://evil.example/file/d/1AbCdEfGhIjKlMnOpQrStUvWxYz_12345'), null);
  assert.equal(parseGoogleDriveFileId('http://drive.google.com/file/d/1AbCdEfGhIjKlMnOpQrStUvWxYz_12345'), null);
  assert.equal(parseGoogleDriveFileId('https://drive.google.com/file/d/../../etc/passwd'), null);
  assert.equal(isValidDriveFileId('https://drive.google.com/file/d/123'), false);
});

test('accepts a single valid HTTP byte range and rejects malformed/multiple ranges', () => {
  for (const value of [null, '', 'bytes=0-0', 'bytes=1024-', 'bytes=-500']) {
    assert.equal(isValidSingleByteRange(value), true, String(value));
  }
  for (const value of ['bytes=0-1,4-5', 'items=0-1', 'bytes=abc-def', 'bytes=1-0']) {
    assert.equal(isValidSingleByteRange(value), false, value);
  }
});

test('allows only exact HTTPS origins', () => {
  assert.deepEqual(
    [...parseAllowedOrigins('https://statisticslover.com,https://app.statisticslover.com')],
    ['https://statisticslover.com', 'https://app.statisticslover.com'],
  );
  assert.throws(() => parseAllowedOrigins('https://statisticslover.com/path'));
  assert.throws(() => parseAllowedOrigins('https://user:pass@statisticslover.com'));
  assert.throws(() => parseAllowedOrigins('http://statisticslover.com'));
});


test('allows this project’s immutable Vercel Preview deployment origins without allowing arbitrary Vercel apps', () => {
  const allowed = parseAllowedOrigins('https://statisticslover.in');
  assert.equal(isAllowedOrigin(
    'https://statistics-lover-7r7ni0f9v-statistics-lover.vercel.app',
    allowed,
  ), true);
  assert.equal(isAllowedOrigin(
    'https://statistics-lover-git-feature-cloudflare-98ab91-statistics-lover.vercel.app',
    allowed,
  ), true);
  assert.equal(isAllowedOrigin('https://some-other-app.vercel.app', allowed), false);
  assert.equal(isAllowedOrigin('https://statistics-lover-preview.vercel.app.evil.example', allowed), false);
  assert.equal(isAllowedOrigin('http://statistics-lover-7r7ni0f9v-statistics-lover.vercel.app', allowed), false);
});

test('reads JWT expiry only as a cache lifetime bound', () => {
  const payload = Buffer.from(JSON.stringify({ exp: 1900000000 })).toString('base64url');
  assert.equal(getJwtExpiration('header.' + payload + '.signature'), 1900000000);
  assert.equal(getJwtExpiration('header.' + Buffer.from('{}').toString('base64url') + '.signature'), null);
  assert.equal(getJwtExpiration('not-a-jwt'), null);
});


test('D1 cache keys are opaque and scoped to the exact token and lecture', async () => {
  const secret = 'a'.repeat(32);
  const token = 'header.' + Buffer.from(JSON.stringify({ exp: 1900000000 })).toString('base64url') + '.signature';
  const first = await derivePlaybackAuthorizationCacheKey(token, 'lecture-a', secret);
  const repeat = await derivePlaybackAuthorizationCacheKey(token, 'lecture-a', secret);
  const otherLecture = await derivePlaybackAuthorizationCacheKey(token, 'lecture-b', secret);
  const otherToken = await derivePlaybackAuthorizationCacheKey(token + 'x', 'lecture-a', secret);
  assert.equal(first, repeat);
  assert.notEqual(first, otherLecture);
  assert.notEqual(first, otherToken);
  assert.equal(first.length, 43);
  assert.equal(await derivePlaybackAuthorizationCacheKey(token, 'lecture-a', 'short'), null);
});

test('D1 cache lookup returns only unexpired, valid Drive IDs and fails open to live authorization on database errors', async () => {
  const now = 1800000000;
  const token = 'header.' + Buffer.from(JSON.stringify({ exp: now + 120 })).toString('base64url') + '.signature';
  const secret = 'b'.repeat(32);
  let query;
  const db = {
    prepare(sql) {
      return {
        bind(...args) {
          query = { sql, args };
          return { first: async () => ({ drive_file_id: '1AbCdEfGhIjKlMnOpQrStUvWxYz_12345' }) };
        },
      };
    },
  };
  const hit = await lookupPlaybackAuthorizationCache({ db, token, lectureId: 'lecture-id', secret, nowSeconds: now });
  assert.equal(hit.fileId, '1AbCdEfGhIjKlMnOpQrStUvWxYz_12345');
  assert.equal(query.args[1], now);

  const brokenDb = { prepare() { throw new Error('D1 unavailable'); } };
  const miss = await lookupPlaybackAuthorizationCache({ db: brokenDb, token, lectureId: 'lecture-id', secret, nowSeconds: now });
  assert.equal(miss.fileId, null);
  assert.ok(miss.cacheKey);
});

test('D1 grant lifetime is at most 30 seconds and never exceeds JWT expiry', async () => {
  const now = 1800000000;
  const db = {
    prepare(sql) {
      return {
        bind(...args) {
          return { run: async () => { db.saved = { sql, args }; } };
        },
      };
    },
  };
  const cache = { cacheKey: 'opaque-key', tokenExpiresAt: now + 10 };
  await storePlaybackAuthorizationCache({
    db,
    cache,
    fileId: '1AbCdEfGhIjKlMnOpQrStUvWxYz_12345',
    nowSeconds: now,
  });
  assert.equal(db.saved.args[2], now + 10);
  assert.equal(db.saved.args[2] - now <= 30, true);
});
