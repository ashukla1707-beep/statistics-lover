import test from 'node:test';
import assert from 'node:assert/strict';
import {
  getJwtExpiration,
  isValidDriveFileId,
  isValidSingleByteRange,
  parseAllowedOrigins,
  parseGoogleDriveFileId,
} from '../src/security.mjs';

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


test('reads JWT expiry only as a cache lifetime bound', () => {
  const payload = Buffer.from(JSON.stringify({ exp: 1900000000 })).toString('base64url');
  assert.equal(getJwtExpiration('header.' + payload + '.signature'), 1900000000);
  assert.equal(getJwtExpiration('header.' + Buffer.from('{}').toString('base64url') + '.signature'), null);
  assert.equal(getJwtExpiration('not-a-jwt'), null);
});
