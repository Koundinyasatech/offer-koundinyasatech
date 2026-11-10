/*
 * Object storage through the S3 API. Built for Cloudflare R2, but it works with any
 * S3-compatible store (Backblaze B2, Supabase Storage, ...) by setting the variables below.
 *
 * Required env vars (see .env.example):
 *   R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, R2_BUCKET
 *   plus ONE of:  R2_ACCOUNT_ID (Cloudflare R2)   or   R2_ENDPOINT (any other S3-compatible store)
 * Optional:
 *   R2_REGION     region the provider expects (default "auto", which is what R2 uses)
 *
 * The client is created lazily, so the server still boots when R2 is not
 * configured yet (legacy files stored in MongoDB keep working until migrated).
 */
/* The AWS SDK is loaded only when object storage is actually used, so the server still starts
   (in MongoDB mode) even if `npm install` has not been run since the SDK was added. */
let sdk = null;
const aws = () => (sdk ??= require("@aws-sdk/client-s3"));

const isConfigured = () =>
  Boolean(
    process.env.R2_BUCKET &&
      process.env.R2_ACCESS_KEY_ID &&
      process.env.R2_SECRET_ACCESS_KEY &&
      (process.env.R2_ENDPOINT || process.env.R2_ACCOUNT_ID)
  );

let client = null;

const getClient = () => {
  if (!isConfigured()) {
    const err = new Error("File storage (R2) is not configured on the server");
    err.code = "STORAGE_NOT_CONFIGURED";
    throw err;
  }
  if (!client) {
    const endpoint =
      process.env.R2_ENDPOINT ||
      `https://${process.env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`;

    const { S3Client } = aws();
    client = new S3Client({
      region: process.env.R2_REGION || "auto",
      endpoint,
      // R2 works with the default addressing; path-style is only forced for a custom endpoint
      forcePathStyle: Boolean(process.env.R2_ENDPOINT),
      credentials: {
        accessKeyId: process.env.R2_ACCESS_KEY_ID,
        secretAccessKey: process.env.R2_SECRET_ACCESS_KEY,
      },
      // Recommended for R2: don't add the newer default checksum headers/trailers
      requestChecksumCalculation: "WHEN_REQUIRED",
      responseChecksumValidation: "WHEN_REQUIRED",
    });
  }
  return client;
};

const bucket = () => process.env.R2_BUCKET;

/* One key scheme everywhere (upload + migration): employees/<Empid>/<fileDocId>.pdf */
const buildKey = (empId, fileDocId) =>
  `employees/${empId ?? "unassigned"}/${String(fileDocId)}.pdf`;

const isNotFound = (err) =>
  err?.name === "NotFound" ||
  err?.name === "NoSuchKey" ||
  err?.$metadata?.httpStatusCode === 404;

/* Upload a Buffer */
const putObject = async ({ key, body, contentType = "application/pdf" }) => {
  const { PutObjectCommand } = aws();
  await getClient().send(
    new PutObjectCommand({
      Bucket: bucket(),
      Key: key,
      Body: body,
      ContentType: contentType,
      ContentLength: body.length,
    })
  );
};

/* Returns { body: Readable, contentLength, contentType } — body is a Node stream */
const getObject = async (key) => {
  const { GetObjectCommand } = aws();
  const out = await getClient().send(new GetObjectCommand({ Bucket: bucket(), Key: key }));
  return {
    body: out.Body,
    contentLength: out.ContentLength,
    contentType: out.ContentType,
  };
};

/* Download a whole object into memory (used by the migration's deep verify) */
const getObjectBuffer = async (key) => {
  const { body } = await getObject(key);
  const chunks = [];
  for await (const chunk of body) chunks.push(chunk);
  return Buffer.concat(chunks);
};

/* Returns { size } or null when the object does not exist */
const headObject = async (key) => {
  const { HeadObjectCommand } = aws();
  try {
    const out = await getClient().send(new HeadObjectCommand({ Bucket: bucket(), Key: key }));
    return { size: out.ContentLength };
  } catch (err) {
    if (isNotFound(err)) return null;
    throw err;
  }
};

/* Deleting a missing key is not an error in S3/R2 */
const deleteObject = async (key) => {
  const { DeleteObjectCommand } = aws();
  await getClient().send(new DeleteObjectCommand({ Bucket: bucket(), Key: key }));
};

/* Throws if the bucket/credentials are wrong. Looks up a key that doesn't exist: a 404 means
   "reachable and authorised" (works with an Object Read & Write token, unlike a bucket-level call). */
const checkBucket = async () => {
  await headObject("__connectivity-check__");
};

module.exports = {
  isConfigured,
  isNotFound,
  buildKey,
  putObject,
  getObject,
  getObjectBuffer,
  headObject,
  deleteObject,
  checkBucket,
};
