// Authorization behaviour of the Worker, with Firebase's key server and Firestore stubbed out.
import test from 'node:test';
import assert from 'node:assert/strict';
import worker from '../src/index.js';

const pair = await crypto.subtle.generateKey(
  { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['sign', 'verify']);
const jwk = { ...(await crypto.subtle.exportKey('jwk', pair.publicKey)), kid: 'k1', alg: 'RS256', use: 'sig' };
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
const nowS = Math.floor(Date.now() / 1000);

async function tokenFor(uid, verified = false) {
  const head = b64({ alg: 'RS256', kid: 'k1', typ: 'JWT' });
  const body = b64({ aud: 'proj', iss: 'https://securetoken.google.com/proj', sub: uid, iat: nowS - 5, exp: nowS + 3000, email_verified: verified, firebase: { sign_in_provider: verified ? 'google.com' : 'password' } });
  const sig = Buffer.from(await crypto.subtle.sign('RSASSA-PKCS1-v1_5', pair.privateKey, new TextEncoder().encode(`${head}.${body}`))).toString('base64url');
  return `${head}.${body}.${sig}`;
}

const OWNER = 'ownerUid00000000001';
const SENDER = 'senderUid0000000001';
const STRANGER = 'strangerUid00000001';
const TID = 'Tid1234567890abcdef';

globalThis.fetch = async (url) => {
  const u = String(url);
  if (u.includes('/jwk/')) return new Response(JSON.stringify({ keys: [jwk] }));
  const tm = /documents\/boxes\/([^/?]+)\/transfers\/([^/?]+)/.exec(u);
  if (tm) {
    if (tm[2] === 'GoneTid1234567890ab') return new Response('{}', { status: 404 });
    if (tm[2] === 'ImpTid12345678901234') return new Response(JSON.stringify({ fields: { important: { booleanValue: true }, access: { stringValue: 'locked' } } }));
    if (tm[2] === 'OkTid123456789012345') return new Response(JSON.stringify({ fields: { important: { booleanValue: true }, access: { stringValue: 'allowed' } } }));
    return new Response(JSON.stringify({ fields: {} }));
  }
  const m = /documents\/boxes\/([^/?]+)/.exec(u);
  if (m) {
    const id = m[1];
    const fields = (exp) => ({ fields: { ownerUid: { stringValue: OWNER }, kind: { stringValue: 'temp' }, expireAt: { timestampValue: new Date(exp).toISOString() } } });
    if (id === 'BOXOK1') return new Response(JSON.stringify(fields(Date.now() + 3600_000)));
    if (id === 'SHOP23') return new Response(JSON.stringify({ fields: { ownerUid: { stringValue: OWNER }, kind: { stringValue: 'shop' } } }));
    if (id === 'BOXOLD') return new Response(JSON.stringify(fields(Date.now() - 3600_000)));
    return new Response('{}', { status: 404 });
  }
  throw new Error(`unexpected fetch ${u}`);
};

const deleted = [];
const env = {
  FIREBASE_PROJECT_ID: 'proj', ALLOWED_ORIGIN: 'https://site.test', R2_ACCOUNT_ID: 'acct', R2_BUCKET_NAME: 'bkt',
  R2_ACCESS_KEY_ID: 'k', R2_SECRET_ACCESS_KEY: 's', MAX_FILE_BYTES: '52428800', MAX_AGE_HOURS: '6',
  FILES: {
    async delete(keys) { deleted.push(...[].concat(keys)); },
    async head(key) { return key.endsWith('/9') ? { uploaded: new Date(Date.now() - 7 * 3600_000) } : key.endsWith('/8') ? null : { uploaded: new Date() }; },
  },
};

async function call(method, path, uid, body, verified = false) {
  const headers = { 'Content-Type': 'application/json', Origin: 'https://site.test' };
  if (uid) headers.Authorization = `Bearer ${await tokenFor(uid, verified)}`;
  const res = await worker.fetch(new Request(`https://w.test${path}`, { method, headers, body: body ? JSON.stringify(body) : undefined }), env);
  return { status: res.status, body: await res.json(), cors: res.headers.get('Access-Control-Allow-Origin') };
}

test('upload-url: happy path, auth, size, missing and expired boxes', async () => {
  const ok = await call('POST', '/upload-url', SENDER, { boxId: 'BOXOK1', tid: TID, index: 0, size: 1000 });
  assert.equal(ok.status, 200);
  assert.equal(ok.body.key, `BOXOK1/${SENDER}/${TID}/0`);
  assert.match(ok.body.uploadUrl, /^https:\/\/acct\.r2\.cloudflarestorage\.com\/bkt\/BOXOK1\//);
  assert.match(ok.body.uploadUrl, /content-length/);
  assert.equal(ok.cors, 'https://site.test');

  assert.equal((await call('POST', '/upload-url', null, { boxId: 'BOXOK1', tid: TID, index: 0, size: 1000 })).status, 401);
  assert.equal((await call('POST', '/upload-url', SENDER, { boxId: 'BOXOK1', tid: TID, index: 0, size: 52428801 })).status, 400);
  assert.equal((await call('POST', '/upload-url', SENDER, { boxId: 'BOXOK1', tid: TID, index: 0, size: 0 })).status, 400);
  assert.equal((await call('POST', '/upload-url', SENDER, { boxId: 'NOPE99', tid: TID, index: 0, size: 10 })).status, 404);
  assert.equal((await call('POST', '/upload-url', SENDER, { boxId: 'BOXOLD', tid: TID, index: 0, size: 10 })).status, 410);
  assert.equal((await call('POST', '/upload-url', SENDER, { boxId: '../x', tid: TID, index: 0, size: 10 })).status, 400);
});

const KEY = `BOXOK1/${SENDER}/${TID}/0`;

test('download-url: owner and uploader yes, stranger no', async () => {
  assert.equal((await call('POST', '/download-url', OWNER, { key: KEY })).status, 200);
  assert.equal((await call('POST', '/download-url', SENDER, { key: KEY })).status, 200);
  assert.equal((await call('POST', '/download-url', STRANGER, { key: KEY })).status, 403);
  assert.equal((await call('POST', '/download-url', OWNER, { key: '../../etc/passwd' })).status, 400);
});

test('delete: receiver can clean up after pickup, strangers cannot', async () => {
  deleted.length = 0;
  let r = await call('DELETE', '/file', OWNER, { keys: [KEY] });
  assert.deepEqual(r.body, { deleted: 1, skipped: 0 });
  r = await call('DELETE', '/file', STRANGER, { keys: [KEY] });
  assert.deepEqual(r.body, { deleted: 0, skipped: 1 });
  r = await call('DELETE', '/file', SENDER, { keys: [KEY] });
  assert.deepEqual(r.body, { deleted: 1, skipped: 0 });
  assert.deepEqual(deleted, [KEY, KEY]);
});

test('download-url: expired objects are refused (410) and deleted, missing ones 404', async () => {
  deleted.length = 0;
  const old = `BOXOK1/${SENDER}/${TID}/9`;
  assert.equal((await call('POST', '/download-url', OWNER, { key: old })).status, 410);
  assert.deepEqual(deleted, [old]);
  assert.equal((await call('POST', '/download-url', OWNER, { key: `BOXOK1/${SENDER}/${TID}/8` })).status, 404);
});

test('sweep removes only objects older than MAX_AGE_HOURS, and survives a failed delete', async () => {
  const gone = [];
  const hr = 3600_000;
  const files = {
    list: async () => ({ truncated: false, objects: [
      { key: 'old', uploaded: new Date(Date.now() - 8 * hr) },
      { key: 'fresh', uploaded: new Date(Date.now() - 1 * hr) },
      { key: 'edge', uploaded: new Date(Date.now() - 5.9 * hr) },
      { key: 'justpast', uploaded: new Date(Date.now() - 6.1 * hr) },
    ] }),
    delete: async (k) => { gone.push(...[].concat(k)); },
  };
  let pending;
  await worker.scheduled({}, { ...env, FILES: files }, { waitUntil: (p) => { pending = p; } });
  await pending;
  assert.deepEqual(gone, ['old', 'justpast']);
  // a failing delete must not throw out of the sweep
  await worker.scheduled({}, { ...env, FILES: { ...files, delete: async () => { throw new Error('r2 down'); } } }, { waitUntil: (p) => { pending = p; } });
  await pending;
});

const SHOPKEY = `SHOP23/${SENDER}/${TID}/0`;
test('print-shop files: the owner needs a verified email (token claim), the uploader does not', async () => {
  deleted.length = 0;
  // unverified email account that owns the shop: refused
  assert.equal((await call('POST', '/download-url', OWNER, { key: SHOPKEY }, false)).status, 403);
  assert.match((await call('POST', '/download-url', OWNER, { key: SHOPKEY }, false)).body.error, /Verify your email/);
  assert.deepEqual((await call('DELETE', '/file', OWNER, { keys: [SHOPKEY] }, false)).body, { deleted: 0, skipped: 1 });
  // verified owner: allowed
  assert.equal((await call('POST', '/download-url', OWNER, { key: SHOPKEY }, true)).status, 200);
  assert.deepEqual((await call('DELETE', '/file', OWNER, { keys: [SHOPKEY] }, true)).body, { deleted: 1, skipped: 0 });
  // the customer who uploaded it needs no verification at all
  assert.equal((await call('POST', '/download-url', SENDER, { key: SHOPKEY }, false)).status, 200);
  // and an anonymous customer can still upload into the shop
  assert.equal((await call('POST', '/upload-url', SENDER, { boxId: 'SHOP23', tid: TID, index: 0, size: 10 }, false)).status, 200);
});

test('important documents: the shop owner is refused until the sender allows; deleted transfers give 410', async () => {
  const keyFor = (tid) => `SHOP23/${SENDER}/${tid}/0`;
  const locked = await call('POST', '/download-url', OWNER, { key: keyFor('ImpTid12345678901234') }, true);
  assert.equal(locked.status, 403);
  assert.match(locked.body.error, /not allowed/);
  assert.equal((await call('POST', '/download-url', OWNER, { key: keyFor('OkTid123456789012345') }, true)).status, 200);
  assert.equal((await call('POST', '/download-url', OWNER, { key: keyFor('GoneTid1234567890ab') }, true)).status, 410);
  // the sender can still fetch their own upload
  assert.equal((await call('POST', '/download-url', SENDER, { key: keyFor('ImpTid12345678901234') }, false)).status, 200);
});
