/**
 * Tatshan Worker: hands out short-lived presigned R2 URLs so browsers move file bytes straight to
 * and from Cloudflare R2. File contents never pass through this Worker or through Firestore.
 *
 *   POST   /upload-url    { boxId, tid, index, size } -> { uploadUrl, key }
 *   POST   /download-url  { key }                     -> { downloadUrl }
 *   DELETE /file          { keys: [...] }             -> { deleted, skipped }
 *   GET    /health
 *
 * Every call except /health needs `Authorization: Bearer <Firebase ID token>`.
 *
 * Who may do what (checked with the caller's own token against Firestore, so your existing
 * security rules stay the single source of truth for who owns a box):
 *   upload    any signed-in user, only into a box that exists (and, for temp inboxes, hasn't expired),
 *             only under their own uid, only up to MAX_FILE_BYTES.
 *   download  the box owner, or the uploader.
 *   delete    the box owner (after pickup), or the uploader (cleaning up a failed send).
 *   Owners of print-shop inboxes must also have a verified email (the token's email_verified claim).
 *
 * Secrets (wrangler secret put): R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY.
 * Everything else is a plain var in wrangler.toml.
 */
import { presign, verifyFirebaseJwt, parseKey, buildKey } from './lib.js';

const maxAgeMs = (env) => Number(env.MAX_AGE_HOURS || 6) * 3600_000;
const isExpired = (uploadedMs, env) => Date.now() - uploadedMs >= maxAgeMs(env);
const UPLOAD_TTL_S = 15 * 60;
const DOWNLOAD_TTL_S = 5 * 60;
const JWKS_URL = 'https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com';

// ───────────── plumbing ─────────────
function corsHeaders(request, env) {
  const allowed = String(env.ALLOWED_ORIGIN || '').split(',').map((s) => s.trim()).filter(Boolean);
  const origin = request.headers.get('Origin') || '';
  return {
    'Access-Control-Allow-Origin': allowed.includes(origin) ? origin : (allowed[0] || ''),
    'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    'Access-Control-Max-Age': '86400',
    Vary: 'Origin',
  };
}
const json = (request, env, body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...corsHeaders(request, env) } });

class HttpError extends Error { constructor(status, message) { super(message); this.status = status; } }

let jwksCache = { at: 0, data: null };
async function getJwks(force = false) {
  if (!force && jwksCache.data && Date.now() - jwksCache.at < 3600_000) return jwksCache.data;
  const res = await fetch(JWKS_URL, { cf: { cacheTtl: 3600, cacheEverything: true } });
  if (!res.ok) throw new HttpError(502, 'could not load Firebase signing keys');
  jwksCache = { at: Date.now(), data: await res.json() };
  return jwksCache.data;
}

async function authenticate(request, env) {
  const h = request.headers.get('Authorization') || '';
  if (!h.startsWith('Bearer ')) throw new HttpError(401, 'sign-in required');
  const token = h.slice(7);
  if (!env.FIREBASE_PROJECT_ID) throw new HttpError(500, 'FIREBASE_PROJECT_ID is not set');
  try {
    let user;
    try { user = await verifyFirebaseJwt(token, env.FIREBASE_PROJECT_ID, await getJwks()); }
    catch (e) {
      if (e.code !== 'unknown-kid') throw e;
      user = await verifyFirebaseJwt(token, env.FIREBASE_PROJECT_ID, await getJwks(true)); // keys rotated
    }
    return { ...user, token };
  } catch (e) {
    if (e instanceof HttpError) throw e;
    throw new HttpError(401, `invalid sign-in (${e.message})`);
  }
}

// Reads boxes/{id} with the caller's own token, so Firestore security rules apply to this lookup too.
async function getBox(env, token, boxId) {
  const url = `https://firestore.googleapis.com/v1/projects/${env.FIREBASE_PROJECT_ID}/databases/(default)/documents/boxes/${boxId}`;
  const res = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
  if (res.status === 404) return null;
  if (!res.ok) throw new HttpError(502, `could not check the inbox (${res.status})`);
  const f = (await res.json()).fields || {};
  return {
    ownerUid: f.ownerUid && f.ownerUid.stringValue,
    kind: f.kind && f.kind.stringValue,
    expireAt: f.expireAt && f.expireAt.timestampValue ? Date.parse(f.expireAt.timestampValue) : null,
  };
}

// Reads boxes/{id}/transfers/{tid} (again with the caller's token). Used to enforce "important" documents.
async function getTransfer(env, token, boxId, tid) {
  const url = `https://firestore.googleapis.com/v1/projects/${env.FIREBASE_PROJECT_ID}/databases/(default)/documents/boxes/${boxId}/transfers/${tid}`;
  const res = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
  if (res.status === 404) return null;
  if (!res.ok) throw new HttpError(502, `could not check the transfer (${res.status})`);
  const f = (await res.json()).fields || {};
  return { important: !!(f.important && f.important.booleanValue), access: f.access && f.access.stringValue };
}

function r2Url(env, method, key, ttl, signedHeaders) {
  if (!env.R2_ACCOUNT_ID || !env.R2_BUCKET_NAME || !env.R2_ACCESS_KEY_ID || !env.R2_SECRET_ACCESS_KEY) {
    throw new HttpError(500, 'R2 is not configured on the Worker');
  }
  return presign({
    method, host: `${env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`, path: `/${env.R2_BUCKET_NAME}/${key}`,
    accessKey: env.R2_ACCESS_KEY_ID, secretKey: env.R2_SECRET_ACCESS_KEY, expires: ttl, signedHeaders,
  });
}

// Print-shop inboxes belong to registered accounts, and those must have a verified email.
function requireVerifiedOwner(user, box) {
  if (box.kind === 'shop' && !user.emailVerified) throw new HttpError(403, 'Verify your email to use a print shop');
}

const readBody = async (request) => { try { return await request.json(); } catch { throw new HttpError(400, 'expected a JSON body'); } };

// ───────────── routes ─────────────
async function uploadUrl(request, env) {
  const user = await authenticate(request, env);
  const { boxId, tid, index, size } = await readBody(request);
  const max = Number(env.MAX_FILE_BYTES || 52428800);
  if (!/^[A-Za-z0-9]{4,32}$/.test(String(boxId))) throw new HttpError(400, 'bad boxId');
  if (!/^[A-Za-z0-9]{10,40}$/.test(String(tid))) throw new HttpError(400, 'bad tid');
  if (!Number.isInteger(index) || index < 0 || index > 99) throw new HttpError(400, 'bad index');
  if (!Number.isInteger(size) || size < 1 || size > max) throw new HttpError(400, `size must be 1 to ${max} bytes`);

  const box = await getBox(env, user.token, boxId);
  if (!box) throw new HttpError(404, 'that inbox does not exist');
  if (box.kind === 'temp' && box.expireAt && box.expireAt < Date.now()) throw new HttpError(410, 'that inbox has expired');

  const key = buildKey(boxId, user.uid, tid, index);
  // Pinning Content-Length means the URL only accepts a body of exactly `size` bytes.
  const pinned = env.ENFORCE_SIZE === 'false' ? {} : { 'content-length': size };
  return { uploadUrl: await r2Url(env, 'PUT', key, UPLOAD_TTL_S, pinned), key };
}

async function downloadUrl(request, env) {
  const user = await authenticate(request, env);
  const { key } = await readBody(request);
  const k = parseKey(key);
  if (!k) throw new HttpError(400, 'bad key');
  if (k.uid !== user.uid) {
    const box = await getBox(env, user.token, k.boxId);
    if (!box || box.ownerUid !== user.uid) throw new HttpError(403, 'not your file');
    requireVerifiedOwner(user, box);
    if (box.kind === 'shop') {
      // The sender may have deleted the files, and an "important" document opens only after the sender taps Allow.
      const t = await getTransfer(env, user.token, k.boxId, k.tid);
      if (!t) throw new HttpError(410, 'the sender deleted these files');
      if (t.important && t.access !== 'allowed') throw new HttpError(403, 'the sender has not allowed this document yet');
    }
  }
  // Expiry is enforced here, not just by the hourly sweep: an object older than the limit is never
  // handed out (and is deleted on the spot), even if the sweep hasn't reached it yet.
  const head = await env.FILES.head(key);
  if (!head) throw new HttpError(404, 'that file is gone (already picked up, or expired)');
  if (isExpired(head.uploaded.getTime(), env)) {
    try { await env.FILES.delete(key); } catch (e) { console.error('[expire] delete failed', key, e); }
    throw new HttpError(410, 'that file has expired');
  }
  return { downloadUrl: await r2Url(env, 'GET', key, DOWNLOAD_TTL_S) };
}

async function deleteFiles(request, env) {
  const user = await authenticate(request, env);
  const { keys } = await readBody(request);
  if (!Array.isArray(keys) || !keys.length || keys.length > 100) throw new HttpError(400, 'keys must be 1 to 100 items');

  const owned = new Map(); // boxId -> does this caller own the box?
  const allowed = [];
  for (const key of keys) {
    const k = parseKey(key);
    if (!k) continue;
    if (k.uid === user.uid) { allowed.push(key); continue; }
    if (!owned.has(k.boxId)) {
      const box = await getBox(env, user.token, k.boxId);
      owned.set(k.boxId, !!box && box.ownerUid === user.uid && (box.kind !== 'shop' || user.emailVerified));
    }
    if (owned.get(k.boxId)) allowed.push(key);
  }
  if (allowed.length) await env.FILES.delete(allowed);
  return { deleted: allowed.length, skipped: keys.length - allowed.length };
}

// Sweep (every 15 minutes): anything older than MAX_AGE_HOURS goes, picked up or not. Only objects
// whose own upload time is past the limit are touched, so nothing is deleted early. A failed batch is
// logged and simply retried on the next run (and expired files are refused at download time anyway).
async function sweep(env) {
  let cursor; let removed = 0; let failed = 0;
  do {
    const page = await env.FILES.list({ cursor, limit: 1000 });
    const old = page.objects.filter((o) => isExpired(o.uploaded.getTime(), env)).map((o) => o.key);
    for (let i = 0; i < old.length; i += 500) {
      const batch = old.slice(i, i + 500);
      try { await env.FILES.delete(batch); removed += batch.length; } catch (e) { failed += batch.length; console.error('[sweep] delete failed', e); }
    }
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
  console.log(`[sweep] removed ${removed} expired object(s), ${failed} failed (will retry)`);
}

const routes = {
  'POST /upload-url': uploadUrl,
  'POST /download-url': downloadUrl,
  'DELETE /file': deleteFiles,
};

export default {
  async fetch(request, env) {
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: corsHeaders(request, env) });
    const { pathname } = new URL(request.url);
    if (pathname === '/health') return json(request, env, { ok: true });
    const route = routes[`${request.method} ${pathname}`];
    if (!route) return json(request, env, { error: 'not found' }, 404);
    try {
      return json(request, env, await route(request, env));
    } catch (e) {
      if (e instanceof HttpError) return json(request, env, { error: e.message }, e.status);
      console.error(e);
      return json(request, env, { error: 'internal error' }, 500);
    }
  },

  async scheduled(_event, env, ctx) { ctx.waitUntil(sweep(env)); },
};
