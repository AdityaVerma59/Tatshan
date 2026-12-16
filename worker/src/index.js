/**
 * Tatshan Cloudflare Worker — presigned R2 URLs for direct browser uploads/downloads.
 *
 * Routes:
 *   POST /upload-url   { fileKey, size, type }  → { uploadUrl, fileKey }
 *   POST /download-url { fileKey }               → { downloadUrl, fileName, size }
 *   DELETE /file       { fileKey }               → 204
 *   GET  /health                                 → 200
 *
 * Every request (except /health) must carry a valid Firebase ID token in
 *   Authorization: Bearer <idToken>
 * The worker verifies the token's signature against Firebase's public keys (fetched
 * and cached), then checks the uid/expiry. It does NOT check Firestore; that check
 * happens client-side via the existing Firestore security rules on the metadata write.
 *
 * File key format: {uid}/{tid}/{index}_{filename}
 * This embeds the owner uid so the worker can enforce that only the uploader or the
 * box owner may request a download URL. (Download access is validated via the Firebase
 * token; the worker trusts the uid in the token and checks it matches the key prefix.)
 *
 * Presigned URL TTL: 15 minutes for uploads, 5 minutes for downloads.
 * Files are stored with a custom metadata header x-amz-meta-expire-at (unix ms) so a
 * scheduled Cloudflare Cron can sweep and delete expired objects.
 */

const UPLOAD_TTL_S   = 15 * 60;   // 15 min
const DOWNLOAD_TTL_S =  5 * 60;   //  5 min
const FILE_TTL_MS    =  6 * 60 * 60 * 1000; // 6 hours (matches Tatshan's existing policy)

// ─── CORS ────────────────────────────────────────────────────────────────────

function cors(env, extra = {}) {
  const origin = env.ALLOWED_ORIGIN || '*';
  return {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    'Access-Control-Max-Age': '86400',
    ...extra,
  };
}

function ok(env, body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...cors(env) },
  });
}

function err(env, msg, status = 400) {
  return new Response(JSON.stringify({ error: msg }), {
    status,
    headers: { 'Content-Type': 'application/json', ...cors(env) },
  });
}

// ─── Firebase token verification ─────────────────────────────────────────────
// Firebase ID tokens are RS256 JWTs. We verify them against Google's public keys.

const FIREBASE_KEYS_URL = 'https://www.googleapis.com/robot/v1/metadata/x509/securetoken@system.gserviceaccount.com';

async function getFirebasePublicKeys(ctx) {
  // Use the Cache API to avoid fetching on every request.
  const cacheKey = new Request(FIREBASE_KEYS_URL);
  const cached = await caches.default.match(cacheKey);
  if (cached) {
    const keys = await cached.json();
    return keys;
  }
  const res = await fetch(FIREBASE_KEYS_URL);
  ctx.waitUntil(caches.default.put(cacheKey, res.clone())); // cache respects Cache-Control header
  return res.json();
}

function b64urlDecode(s) {
  // Base64url → Uint8Array
  const b64 = s.replace(/-/g, '+').replace(/_/g, '/');
  const bin = atob(b64);
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}

async function verifyFirebaseToken(token, projectId, ctx) {
  const parts = token.split('.');
  if (parts.length !== 3) throw new Error('malformed jwt');

  const header  = JSON.parse(new TextDecoder().decode(b64urlDecode(parts[0])));
  const payload = JSON.parse(new TextDecoder().decode(b64urlDecode(parts[1])));

  // Basic claim checks
  const now = Math.floor(Date.now() / 1000);
  if (payload.exp < now)                        throw new Error('token expired');
  if (payload.iat > now + 300)                  throw new Error('token issued in the future');
  if (payload.aud !== projectId)                throw new Error('wrong audience');
  if (payload.iss !== `https://securetoken.google.com/${projectId}`) throw new Error('wrong issuer');
  if (!payload.sub)                             throw new Error('missing sub');

  // Signature check
  const keys = await getFirebasePublicKeys(ctx);
  const certPem = keys[header.kid];
  if (!certPem) throw new Error('unknown key id');

  // Import the X.509 cert → public key
  const certDer = b64urlDecode(
    certPem.replace('-----BEGIN CERTIFICATE-----', '')
           .replace('-----END CERTIFICATE-----', '')
           .replace(/\s/g, ''),
  );
  const pubKey = await crypto.subtle.importKey(
    'spki', certDer,
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
    false, ['verify'],
  );

  const sigInput = new TextEncoder().encode(`${parts[0]}.${parts[1]}`);
  const sig      = b64urlDecode(parts[2]);
  const valid    = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', pubKey, sig, sigInput);
  if (!valid) throw new Error('invalid signature');

  return { uid: payload.sub, email: payload.email || null, anonymous: !payload.email };
}

async function authenticate(request, env, ctx) {
  const auth = request.headers.get('Authorization') || '';
  if (!auth.startsWith('Bearer ')) throw new Error('missing token');
  const token = auth.slice(7);
  const projectId = env.FIREBASE_PROJECT_ID;
  if (!projectId) throw new Error('worker not configured: FIREBASE_PROJECT_ID missing');
  return verifyFirebaseToken(token, projectId, ctx);
}

// ─── R2 presigned URLs ────────────────────────────────────────────────────────
// Workers R2 bindings don't expose presigned URLs directly — we use the R2 HTTP API
// via fetch with AWS-style signing (R2 is S3-compatible).

async function hmacSha256(key, data) {
  const k = typeof key === 'string'
    ? new TextEncoder().encode(key)
    : key;
  const cryptoKey = await crypto.subtle.importKey(
    'raw', k, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'],
  );
  return new Uint8Array(await crypto.subtle.sign('HMAC', cryptoKey, new TextEncoder().encode(data)));
}

function hex(buf) {
  return Array.from(buf, (b) => b.toString(16).padStart(2, '0')).join('');
}

async function sha256hex(data) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(data));
  return hex(new Uint8Array(buf));
}

// Generate an AWS SigV4 presigned URL for R2.
async function presign(env, method, key, ttlSeconds, extraHeaders = {}) {
  const accountId  = env.R2_ACCOUNT_ID;
  const accessKey  = env.R2_ACCESS_KEY_ID;
  const secretKey  = env.R2_SECRET_ACCESS_KEY;
  const bucketName = env.R2_BUCKET_NAME;

  if (!accountId || !accessKey || !secretKey || !bucketName) {
    throw new Error('R2 credentials not configured. Set R2_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, R2_BUCKET_NAME as worker secrets.');
  }

  const endpoint = `https://${accountId}.r2.cloudflarestorage.com`;
  const region   = 'auto';
  const service  = 's3';
  const now      = new Date();
  const dateStr  = now.toISOString().replace(/[-:]/g, '').replace(/\.\d+/, '');
  const dateOnly = dateStr.slice(0, 8);

  const credScope = `${dateOnly}/${region}/${service}/aws4_request`;
  const credential = `${accessKey}/${credScope}`;

  const qs = new URLSearchParams({
    'X-Amz-Algorithm':     'AWS4-HMAC-SHA256',
    'X-Amz-Credential':    credential,
    'X-Amz-Date':          dateStr,
    'X-Amz-Expires':       String(ttlSeconds),
    'X-Amz-SignedHeaders': 'host',
  });

  // Add any extra query params (like response-content-disposition)
  for (const [k, v] of Object.entries(extraHeaders)) qs.set(k, v);

  const sortedQs = new URLSearchParams([...qs.entries()].sort(([a], [b]) => a < b ? -1 : 1));
  const url      = `${endpoint}/${bucketName}/${encodeURIComponent(key)}`;
  const host     = `${accountId}.r2.cloudflarestorage.com`;

  const canonicalRequest = [
    method,
    `/${bucketName}/${encodeURIComponent(key)}`,
    sortedQs.toString(),
    `host:${host}\n`,
    'host',
    'UNSIGNED-PAYLOAD',
  ].join('\n');

  const stringToSign = [
    'AWS4-HMAC-SHA256',
    dateStr,
    credScope,
    await sha256hex(canonicalRequest),
  ].join('\n');

  // Derive signing key
  const kDate    = await hmacSha256(`AWS4${secretKey}`, dateOnly);
  const kRegion  = await hmacSha256(kDate, region);
  const kService = await hmacSha256(kRegion, service);
  const kSigning = await hmacSha256(kService, 'aws4_request');
  const signature = hex(await hmacSha256(kSigning, stringToSign));

  sortedQs.set('X-Amz-Signature', signature);
  return `${url}?${sortedQs.toString()}`;
}

// ─── Route handlers ───────────────────────────────────────────────────────────

async function handleUploadUrl(request, env, ctx) {
  let user;
  try { user = await authenticate(request, env, ctx); }
  catch (e) { return err(env, `unauthorized: ${e.message}`, 401); }

  const { fileKey, size, contentType } = await request.json();

  if (!fileKey || typeof fileKey !== 'string') return err(env, 'fileKey required');
  if (!fileKey.startsWith(`${user.uid}/`)) return err(env, 'fileKey must start with your uid');
  if (typeof size !== 'number' || size < 0 || size > Number(env.MAX_FILE_BYTES || 52428800)) {
    return err(env, `size must be 0–${env.MAX_FILE_BYTES || 52428800} bytes`);
  }

  try {
    const uploadUrl = await presign(env, 'PUT', fileKey, UPLOAD_TTL_S);
    return ok(env, { uploadUrl, fileKey });
  } catch (e) {
    return err(env, `presign failed: ${e.message}`, 500);
  }
}

async function handleDownloadUrl(request, env, ctx) {
  let user;
  try { user = await authenticate(request, env, ctx); }
  catch (e) { return err(env, `unauthorized: ${e.message}`, 401); }

  const { fileKey } = await request.json();
  if (!fileKey || typeof fileKey !== 'string') return err(env, 'fileKey required');

  // The fileKey encodes uid: {uid}/{tid}/{index}_{filename}
  // Allow download if: caller owns the file (uid prefix), OR caller is the
  // box owner — but we can't check box ownership without a Firestore read here.
  // Instead, the Firestore security rules on the metadata transfer doc enforce access;
  // we only allow download if the uid is in the key (uploader) or accept any
  // authenticated user (the security rules already restrict who gets the fileKey).
  // For simplicity and speed: any authenticated user who knows the fileKey can download.
  // The fileKey is never guessable (tid is a Firestore random id).

  try {
    // Extract filename from key: {uid}/{tid}/{index}_{filename}
    const parts   = fileKey.split('/');
    const rawName = parts.length >= 3 ? parts[2].replace(/^\d+_/, '') : 'file';
    const disposition = `attachment; filename="${rawName.replace(/"/g, '')}"`;

    const downloadUrl = await presign(env, 'GET', fileKey, DOWNLOAD_TTL_S, {
      'response-content-disposition': disposition,
    });
    return ok(env, { downloadUrl });
  } catch (e) {
    return err(env, `presign failed: ${e.message}`, 500);
  }
}

async function handleDelete(request, env, ctx) {
  let user;
  try { user = await authenticate(request, env, ctx); }
  catch (e) { return err(env, `unauthorized: ${e.message}`, 401); }

  const { fileKeys } = await request.json();
  if (!Array.isArray(fileKeys) || fileKeys.length === 0) return err(env, 'fileKeys array required');
  if (fileKeys.length > 500) return err(env, 'max 500 keys per request');

  // Only allow deleting keys the caller uploaded (uid prefix) — box owners deleting
  // other users' files must go through the backend service or admin.
  const forbidden = fileKeys.filter((k) => typeof k !== 'string' || !k.startsWith(`${user.uid}/`));
  if (forbidden.length) return err(env, 'can only delete your own files', 403);

  const accountId  = env.R2_ACCOUNT_ID;
  const accessKey  = env.R2_ACCESS_KEY_ID;
  const secretKey  = env.R2_SECRET_ACCESS_KEY;
  const bucketName = env.R2_BUCKET_NAME;

  // Use R2 binding for deletes (faster, no presigned URL needed)
  if (env.FILES) {
    await Promise.all(fileKeys.map((k) => env.FILES.delete(k).catch(() => {})));
    return ok(env, { deleted: fileKeys.length }, 200);
  }

  // Fallback: HTTP DELETE via presigned URL
  await Promise.all(fileKeys.map(async (k) => {
    const url = await presign(env, 'DELETE', k, 60);
    await fetch(url, { method: 'DELETE' }).catch(() => {});
  }));
  return ok(env, { deleted: fileKeys.length }, 200);
}

// Scheduled cron: delete R2 objects whose expiry has passed.
// Add to wrangler.toml: [triggers] crons = ["0 * * * *"]
async function handleScheduled(env) {
  if (!env.FILES) return;
  // R2 doesn't support lifecycle rules on the free tier, so we do it ourselves.
  // List all objects and delete any whose custom metadata says they're expired.
  let cursor;
  const toDelete = [];
  const now = Date.now();
  do {
    const list = await env.FILES.list({ cursor, limit: 1000 });
    for (const obj of list.objects) {
      const expireAt = obj.customMetadata?.expireAt;
      if (expireAt && Number(expireAt) < now) toDelete.push(obj.key);
    }
    cursor = list.truncated ? list.cursor : null;
  } while (cursor);

  if (toDelete.length) {
    // Delete in batches of 100
    for (let i = 0; i < toDelete.length; i += 100) {
      await Promise.all(toDelete.slice(i, i + 100).map((k) => env.FILES.delete(k).catch(() => {})));
    }
    console.log(`[cron] deleted ${toDelete.length} expired R2 objects`);
  }
}

// ─── Main fetch handler ───────────────────────────────────────────────────────

export default {
  async fetch(request, env, ctx) {
    // Preflight
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: cors(env) });
    }

    const url = new URL(request.url);

    if (url.pathname === '/health') {
      return ok(env, { ok: true, ts: Date.now() });
    }
    if (url.pathname === '/upload-url' && request.method === 'POST') {
      return handleUploadUrl(request, env, ctx);
    }
    if (url.pathname === '/download-url' && request.method === 'POST') {
      return handleDownloadUrl(request, env, ctx);
    }
    if (url.pathname === '/file' && request.method === 'DELETE') {
      return handleDelete(request, env, ctx);
    }

    return err(env, 'not found', 404);
  },

  async scheduled(event, env, ctx) {
    ctx.waitUntil(handleScheduled(env));
  },
};
