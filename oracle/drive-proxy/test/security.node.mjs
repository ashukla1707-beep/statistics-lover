import test from 'node:test';
import assert from 'node:assert/strict';
import {
  isValidDriveFileId,
  isValidSingleByteRange,
  parseAllowedOrigins,
  parseGoogleDriveFileId,
} from '../src/security.mjs';

test('extracts Drive file IDs from supported private link formats', () => {
  const fileId = '1AbCdEfGhIjKlMnOpQrStUvWxYz_12345';
  assert.equal(parseGoogleDriveFileId('https://drive.google.com/file/d/' + fileId + '/view'), fileId);
  assert.equal(parseGoogleDriveFileId('https://drive.google.com/open?id=' + fileId), fileId);
  assert.equal(parseGoogleDriveFileId('https://drive.google.com/uc?id=' + fileId), fileId);
});

test('rejects non-Drive URLs and malformed file IDs', () => {
  assert.equal(parseGoogleDriveFileId('https://evil.example/file/d/1AbCdEfGhIjKlMnOpQrStUvWxYz_12345'), null);
  assert.equal(parseGoogleDriveFileId('http://drive.google.com/file/d/1AbCdEfGhIjKlMnOpQrStUvWxYz_12345'), null);
  assert.equal(parseGoogleDriveFileId('https://drive.google.com/file/d/../../etc/passwd'), null);
  assert.equal(isValidDriveFileId('https://drive.google.com/file/d/123'), false);
});

test('accepts only a single valid HTTP byte range', () => {
  for (const value of [null, '', 'bytes=0-0', 'bytes=1024-', 'bytes=-500']) {
    assert.equal(isValidSingleByteRange(value), true, String(value));
  }
  for (const value of ['bytes=0-1,4-5', 'items=0-1', 'bytes=abc-def', 'bytes=1-0']) {
    assert.equal(isValidSingleByteRange(value), false, value);
  }
});

test('requires exact HTTPS origins and rejects paths or credentials', () => {
  assert.deepEqual(
    [...parseAllowedOrigins('https://statisticslover.com,https://app.statisticslover.com')],
    ['https://statisticslover.com', 'https://app.statisticslover.com'],
  );
  assert.throws(() => parseAllowedOrigins('https://statisticslover.com/path'));
  assert.throws(() => parseAllowedOrigins('https://user:pass@statisticslover.com'));
  assert.throws(() => parseAllowedOrigins('http://statisticslover.com'));
});
