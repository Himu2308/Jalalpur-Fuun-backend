// Bill photos in Cloudflare R2 (S3-compatible). Switched on only when BOTH are true:
//   BILL_PHOTOS_ENABLED=true
//   R2_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY and R2_BUCKET are set.
// Otherwise the feature is off: the API reports it off and refuses uploads; everything else works.
// The bucket stays private; photos are shown through short-lived signed links (admin only).

let client = null;
let sdk = null;

function config() {
  return {
    enabled: String(process.env.BILL_PHOTOS_ENABLED || '').trim().toLowerCase() === 'true',
    accountId: process.env.R2_ACCOUNT_ID?.trim(),
    accessKeyId: process.env.R2_ACCESS_KEY_ID?.trim(),
    secretAccessKey: process.env.R2_SECRET_ACCESS_KEY?.trim(),
    bucket: process.env.R2_BUCKET?.trim(),
  };
}

function billPhotosEnabled() {
  const c = config();
  return Boolean(c.enabled && c.accountId && c.accessKeyId && c.secretAccessKey && c.bucket);
}

// Why it's off, for the admin screen (never includes secret values).
function billPhotosStatus() {
  const c = config();
  if (billPhotosEnabled()) return { enabled: true };
  const missing = ['R2_ACCOUNT_ID', 'R2_ACCESS_KEY_ID', 'R2_SECRET_ACCESS_KEY', 'R2_BUCKET'].filter(
    (k) => !process.env[k]?.trim()
  );
  return { enabled: false, switchedOn: c.enabled, missing };
}

function getClient() {
  if (!billPhotosEnabled()) {
    const err = new Error('Bill photos are switched off');
    err.code = 'BILL_PHOTOS_OFF';
    throw err;
  }
  if (!client) {
    sdk = {
      ...require('@aws-sdk/client-s3'),
      getSignedUrl: require('@aws-sdk/s3-request-presigner').getSignedUrl,
    };
    const c = config();
    client = new sdk.S3Client({
      region: 'auto',
      endpoint: `https://${c.accountId}.r2.cloudflarestorage.com`,
      credentials: { accessKeyId: c.accessKeyId, secretAccessKey: c.secretAccessKey },
    });
  }
  return client;
}

async function putObject(key, body, contentType) {
  const s3 = getClient();
  await s3.send(new sdk.PutObjectCommand({ Bucket: config().bucket, Key: key, Body: body, ContentType: contentType }));
}

async function signedGetUrl(key, seconds = 300) {
  const s3 = getClient();
  return sdk.getSignedUrl(s3, new sdk.GetObjectCommand({ Bucket: config().bucket, Key: key }), { expiresIn: seconds });
}

async function deleteObject(key) {
  const s3 = getClient();
  await s3.send(new sdk.DeleteObjectCommand({ Bucket: config().bucket, Key: key }));
}

module.exports = { billPhotosEnabled, billPhotosStatus, putObject, signedGetUrl, deleteObject };
