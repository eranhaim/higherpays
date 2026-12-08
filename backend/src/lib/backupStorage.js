'use strict';
// Database dumps in the S3-compatible backup bucket (Vultr Object Storage),
// written there by deploy/backup-postgres.sh. Requests are signed with AWS
// Signature V4 in the query string, so the API needs no S3 SDK and a browser
// can download a dump straight from the bucket.
const crypto = require('crypto');
const config = require('../config');

const BACKUP_PREFIX = 'postgres/';
const BACKUP_NAME = /^higherpays-\d{8}T\d{6}Z\.dump$/;
const DOWNLOAD_URL_TTL_SECONDS = 10 * 60;
const REQUEST_TIMEOUT_MS = 15000;

const sha256Hex = (text) => crypto.createHash('sha256').update(text).digest('hex');
const hmac = (key, text) => crypto.createHmac('sha256', key).update(text).digest();
// RFC 3986 encoding, which SigV4 requires; encodeURIComponent leaves !'()* alone.
const uriEncode = (text) => encodeURIComponent(text)
  .replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

/** A presigned URL for one request, valid for expiresSeconds from now. */
function presignUrl({ endpoint, region, accessKeyId, secretAccessKey, method, path, query = {}, expiresSeconds, now = new Date() }) {
  const { origin, host } = new URL(endpoint);
  const amzDate = now.toISOString().replace(/[-:]|\.\d{3}/g, '');
  const day = amzDate.slice(0, 8);
  const scope = `${day}/${region}/s3/aws4_request`;
  const params = {
    ...query,
    'X-Amz-Algorithm': 'AWS4-HMAC-SHA256',
    'X-Amz-Credential': `${accessKeyId}/${scope}`,
    'X-Amz-Date': amzDate,
    'X-Amz-Expires': String(expiresSeconds),
    'X-Amz-SignedHeaders': 'host',
  };
  const canonicalQuery = Object.keys(params).sort()
    .map((name) => `${uriEncode(name)}=${uriEncode(params[name])}`).join('&');
  const canonicalPath = path.split('/').map(uriEncode).join('/');
  const canonicalRequest = [method, canonicalPath, canonicalQuery, `host:${host}\n`, 'host', 'UNSIGNED-PAYLOAD'].join('\n');
  const stringToSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256Hex(canonicalRequest)].join('\n');
  const signingKey = ['s3', 'aws4_request'].reduce(hmac, hmac(hmac(`AWS4${secretAccessKey}`, day), region));
  const signature = hmac(signingKey, stringToSign).toString('hex');
  return `${origin}${canonicalPath}?${canonicalQuery}&X-Amz-Signature=${signature}`;
}

function isBackupStorageConfigured() {
  return Boolean(config.backupS3Bucket && config.backupS3Endpoint
    && config.backupS3AccessKeyId && config.backupS3SecretAccessKey);
}

function presignBucketUrl({ method, key = '', query, expiresSeconds }) {
  return presignUrl({
    endpoint: config.backupS3Endpoint,
    region: config.backupS3Region,
    accessKeyId: config.backupS3AccessKeyId,
    secretAccessKey: config.backupS3SecretAccessKey,
    method,
    path: key ? `/${config.backupS3Bucket}/${key}` : `/${config.backupS3Bucket}`,
    query,
    expiresSeconds,
  });
}

const decodeXml = (text) => text
  .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
  .replace(/&apos;/g, "'").replace(/&amp;/g, '&');

function xmlTag(xml, tag) {
  const match = xml.match(new RegExp(`<${tag}>([^<]*)</${tag}>`));
  return match ? decodeXml(match[1]) : null;
}

/** Every database dump in the bucket, newest first. */
async function listBackups() {
  const backups = [];
  let continuationToken = null;
  do {
    const query = { 'list-type': '2', prefix: BACKUP_PREFIX };
    if (continuationToken) query['continuation-token'] = continuationToken;
    const res = await fetch(presignBucketUrl({ method: 'GET', query, expiresSeconds: 60 }), {
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    const xml = await res.text();
    if (!res.ok) throw new Error(`backup bucket listing failed with HTTP ${res.status}`);
    for (const [, entry] of xml.matchAll(/<Contents>([\s\S]*?)<\/Contents>/g)) {
      const name = xmlTag(entry, 'Key').slice(BACKUP_PREFIX.length);
      if (!BACKUP_NAME.test(name)) continue;
      backups.push({
        name,
        size: Number(xmlTag(entry, 'Size')),
        createdAt: new Date(xmlTag(entry, 'LastModified')).toISOString(),
      });
    }
    continuationToken = xmlTag(xml, 'IsTruncated') === 'true' ? xmlTag(xml, 'NextContinuationToken') : null;
  } while (continuationToken);
  return backups.sort((a, b) => b.name.localeCompare(a.name));
}

/** A short-lived link that downloads one dump straight from the bucket. */
function backupDownloadUrl(name) {
  return presignBucketUrl({
    method: 'GET',
    key: `${BACKUP_PREFIX}${name}`,
    query: { 'response-content-disposition': `attachment; filename="${name}"` },
    expiresSeconds: DOWNLOAD_URL_TTL_SECONDS,
  });
}

module.exports = { BACKUP_NAME, presignUrl, isBackupStorageConfigured, listBackups, backupDownloadUrl };
