// Run with:  node --test worker/test
import test from 'node:test';
import assert from 'node:assert/strict';
import { presign, verifyFirebaseJwt, parseKey, buildKey } from '../src/lib.js';

test('SigV4 presign matches the AWS documentation example', async () => {
  // https://docs.aws.amazon.com/AmazonS3/latest/API/sigv4-query-string-auth.html
  const url = await presign({
    method: 'GET',
    host: 'examplebucket.s3.amazonaws.com',
    path: '/test.txt',
    accessKey: 'AKIAIOSFODNN7EXAMPLE',
    secretKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
    region: 'us-east-1',
    expires: 86400,
    now: new Date('2013-05-24T00:00:00Z'),
  });
  assert.match(url, /X-Amz-Signature=aeeed9bbccd4d02ee5c0109b86d86835f995330da4c265957d157751f604d404$/);
});

test('presign pins content-length when asked', async () => {
  const url = await presign({
    method: 'PUT', host: 'acct.r2.cloudflarestorage.com', path: '/bucket/a/b/c/0',
    accessKey: 'k', secretKey: 's', expires: 900, signedHeaders: { 'Content-Length': 1234 },
  });
  assert.match(url, /X-Amz-SignedHeaders=content-length%3Bhost/);
});

// helpers to mint Firebase-shaped tokens with a throwaway key
async function mint(claims, { kid = 'k1', tamper = false } = {}) {
  const pair = await crypto.subtle.generateKey(
    { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['sign', 'verify']);
  const jwk = { ...(await crypto.subtle.exportKey('jwk', pair.publicKey)), kid, alg: 'RS256', use: 'sig' };
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const head = b64({ alg: 'RS256', kid, typ: 'JWT' });
  const body = b64(claims);
  const sig = Buffer.from(await crypto.subtle.sign('RSASSA-PKCS1-v1_5', pair.privateKey, new TextEncoder().encode(`${head}.${body}`))).toString('base64url');
  const token = tamper ? `${head}.${b64({ ...claims, sub: 'attacker' })}.${sig}` : `${head}.${body}.${sig}`;
  return { token, jwks: { keys: [jwk] } };
}
const now = Math.floor(Date.now() / 1000);
const good = { aud: 'proj', iss: 'https://securetoken.google.com/proj', sub: 'user12345678', iat: now - 10, exp: now + 3000, firebase: { sign_in_provider: 'anonymous' } };

test('accepts a valid Firebase token', async () => {
  const { token, jwks } = await mint(good);
  const u = await verifyFirebaseJwt(token, 'proj', jwks);
  assert.equal(u.uid, 'user12345678');
  assert.equal(u.anonymous, true);
  assert.equal(u.emailVerified, false);
  const v = await mint({ ...good, email: 'a@b.co', email_verified: true, firebase: { sign_in_provider: 'google.com' } });
  assert.equal((await verifyFirebaseJwt(v.token, 'proj', v.jwks)).emailVerified, true);
});
test('rejects expired, wrong project, tampered, unknown key', async () => {
  let m = await mint({ ...good, exp: now - 5 });
  await assert.rejects(verifyFirebaseJwt(m.token, 'proj', m.jwks), /expired/);
  m = await mint(good);
  await assert.rejects(verifyFirebaseJwt(m.token, 'other', m.jwks), /audience/);
  m = await mint(good, { tamper: true });
  await assert.rejects(verifyFirebaseJwt(m.token, 'proj', m.jwks), /bad signature/);
  m = await mint(good);
  await assert.rejects(verifyFirebaseJwt(m.token, 'proj', { keys: [] }), /unknown signing key/);
});

test('object keys round-trip and reject traversal', () => {
  const k = buildKey('ABC234', 'Uid_abcdef123456', 'Tid1234567890abcdef', 3);
  assert.deepEqual(parseKey(k), { boxId: 'ABC234', uid: 'Uid_abcdef123456', tid: 'Tid1234567890abcdef', index: 3 });
  assert.equal(parseKey('../etc/passwd'), null);
  assert.equal(parseKey('ABC234/uid/../x/0'), null);
  assert.equal(parseKey('ABC234/Uid_abcdef123456/Tid1234567890abcdef/3/extra'), null);
});
