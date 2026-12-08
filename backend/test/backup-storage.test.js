'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { presignUrl, BACKUP_NAME } = require('../src/lib/backupStorage');

// The worked example in AWS's "Authenticating Requests: Using Query
// Parameters" (Signature Version 4) documentation.
test('a presigned URL matches the AWS documented example', () => {
  const url = new URL(presignUrl({
    endpoint: 'https://examplebucket.s3.amazonaws.com',
    region: 'us-east-1',
    accessKeyId: 'AKIAIOSFODNN7EXAMPLE',
    secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
    method: 'GET',
    path: '/test.txt',
    expiresSeconds: 86400,
    now: new Date('2013-05-24T00:00:00Z'),
  }));
  assert.equal(url.pathname, '/test.txt');
  assert.equal(url.searchParams.get('X-Amz-Credential'), 'AKIAIOSFODNN7EXAMPLE/20130524/us-east-1/s3/aws4_request');
  assert.equal(url.searchParams.get('X-Amz-Signature'), 'aeeed9bbccd4d02ee5c0109b86d86835f995330da4c265957d157751f604d404');
});

test('only dump names written by the backup script are accepted', () => {
  assert.ok(BACKUP_NAME.test('higherpays-20261208T031501Z.dump'));
  assert.ok(!BACKUP_NAME.test('../higherpays-20261208T031501Z.dump'));
  assert.ok(!BACKUP_NAME.test('higherpays-20261208T031501Z.dump.sha256'));
});
