// Pure helpers for the Tatshan Worker: AWS SigV4 presigning (what R2 speaks) and Firebase ID-token
// verification. Kept free of Worker-only APIs so they can be unit-tested in plain Node
// (see ../test/lib.test.mjs).

const enc = new TextEncoder();

export const hex = (buf) => Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, '0')).join('');

async function hmac(key, msg) {
  const raw = typeof key === 'string' ? enc.encode(key) : key;
  const k = await crypto.subtle.importKey('raw', raw, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return new Uint8Array(await crypto.subtle.sign('HMAC', k, enc.encode(msg)));
}
const sha256Hex = async (s) => hex(await crypto.subtle.digest('SHA-256', enc.encode(s)));

// RFC 3986 percent-encoding, which is what SigV4 requires (encodeURIComponent leaves !'()* alone).
const rfc3986 = (s) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
const encodePath = (p) => p.split('/').map(rfc3986).join('/');

/**
 * Build a SigV4 presigned URL (query-string auth, unsigned payload).
 * `signedHeaders` are extra headers the uploader MUST send with exactly these values
 * (we use it to pin Content-Length so a URL issued for 1 MB can't be used to upload 5 GB).
 */
export async function presign({
  method, host, path, accessKey, secretKey, expires,
  region = 'auto', service = 's3', signedHeaders = {}, now = new Date(),
}) {
  const amzDate = now.toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
  const day = amzDate.slice(0, 8);
  const scope = `${day}/${region}/${service}/aws4_request`;

  const headers = {};
  for (const [k, v] of Object.entries({ host, ...signedHeaders })) headers[k.toLowerCase()] = String(v).trim();
  const names = Object.keys(headers).sort();

  const query = {
    'X-Amz-Algorithm': 'AWS4-HMAC-SHA256',
    'X-Amz-Credential': `${accessKey}/${scope}`,
    'X-Amz-Date': amzDate,
    'X-Amz-Expires': String(expires),
    'X-Amz-SignedHeaders': names.join(';'),
  };
  const canonicalQuery = Object.keys(query).sort().map((k) => `${rfc3986(k)}=${rfc3986(query[k])}`).join('&');
  const canonicalPath = encodePath(path);
  const canonicalRequest = [
    method,
    canonicalPath,
    canonicalQuery,
    names.map((n) => `${n}:${headers[n]}\n`).join(''),
    names.join(';'),
    'UNSIGNED-PAYLOAD',
  ].join('\n');

  const stringToSign = ['AWS4-HMAC-SHA256', amzDate, scope, await sha256Hex(canonicalRequest)].join('\n');
  const kDate = await hmac(`AWS4${secretKey}`, day);
  const kRegion = await hmac(kDate, region);
  const kService = await hmac(kRegion, service);
  const kSigning = await hmac(kService, 'aws4_request');
  const signature = hex(await hmac(kSigning, stringToSign));

  return `https://${host}${canonicalPath}?${canonicalQuery}&X-Amz-Signature=${signature}`;
}

// ───────────── Firebase ID token verification ─────────────
const b64u = (s) => {
  const b = s.replace(/-/g, '+').replace(/_/g, '/');
  return Uint8Array.from(atob(b + '='.repeat((4 - (b.length % 4)) % 4)), (c) => c.charCodeAt(0));
};
const parseJson = (s) => JSON.parse(new TextDecoder().decode(b64u(s)));

/** Verifies signature + claims of a Firebase ID token against Google's JWK set. */
export async function verifyFirebaseJwt(token, projectId, jwks, nowSec = Math.floor(Date.now() / 1000)) {
  const parts = String(token || '').split('.');
  if (parts.length !== 3) throw new Error('malformed token');
  const header = parseJson(parts[0]);
  const payload = parseJson(parts[1]);
  if (header.alg !== 'RS256') throw new Error('unsupported algorithm');

  const jwk = ((jwks && jwks.keys) || []).find((k) => k.kid === header.kid);
  if (!jwk) { const e = new Error('unknown signing key'); e.code = 'unknown-kid'; throw e; }
  const key = await crypto.subtle.importKey('jwk', jwk, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']);
  const ok = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, b64u(parts[2]), enc.encode(`${parts[0]}.${parts[1]}`));
  if (!ok) throw new Error('bad signature');

  if (!(payload.exp > nowSec)) throw new Error('token expired');
  if (payload.iat > nowSec + 60) throw new Error('token issued in the future');
  if (payload.aud !== projectId) throw new Error('wrong audience');
  if (payload.iss !== `https://securetoken.google.com/${projectId}`) throw new Error('wrong issuer');
  if (typeof payload.sub !== 'string' || !payload.sub) throw new Error('missing subject');

  return {
    uid: payload.sub,
    email: payload.email || '',
    emailVerified: payload.email_verified === true,
    anonymous: !!(payload.firebase && payload.firebase.sign_in_provider === 'anonymous'),
  };
}

// ───────────── object keys ─────────────
// Layout: {boxId}/{senderUid}/{transferId}/{fileIndex}. Built by the Worker, never by the browser,
// so nobody can write outside the folder of a box that exists, under their own uid.
const KEY_RE = /^([A-Za-z0-9]{4,32})\/([A-Za-z0-9_-]{6,128})\/([A-Za-z0-9]{10,40})\/(\d{1,3})$/;

export function parseKey(key) {
  const m = KEY_RE.exec(String(key || ''));
  return m ? { boxId: m[1], uid: m[2], tid: m[3], index: Number(m[4]) } : null;
}
export const buildKey = (boxId, uid, tid, index) => `${boxId}/${uid}/${tid}/${index}`;
