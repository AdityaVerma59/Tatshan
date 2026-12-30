// Firebase backend: Auth + Firestore (free Spark plan). The SDK loads from Google's CDN as ES modules.
// File bytes: when WORKER_URL is set in config.js they go straight to Cloudflare R2 through short-lived
// presigned URLs from the Worker (see /worker), and Firestore only holds the small transfer record.
// With WORKER_URL empty, or for older transfers, files are cut into ~700 KB Firestore "parts" instead.
//
// Files are stored byte-for-byte: no compression, no resizing, no re-encoding. A SHA-256 of every
// file is saved with it and checked again on arrival, so a damaged or altered file is never accepted.
import { FIREBASE_CONFIG, FIREBASE_VERSION, SETTINGS, WORKER_URL } from './config.js';
import { now, pool, withType, dayKey, sha256, typeBucket, withRetry, isTransient, putFile } from './util.js';

const CDN = `https://www.gstatic.com/firebasejs/${FIREBASE_VERSION}`;
const EXPIRY_MS = SETTINGS.EXPIRY_HOURS * 3600 * 1000;
const STATS_MS = SETTINGS.STATS_KEEP_DAYS * 86400 * 1000;
const CHUNK = 700 * 1000; // bytes per Firestore document (legacy path only)
const R2 = WORKER_URL ? WORKER_URL.replace(/\/$/, '') : null; // null = use legacy Firestore path

export async function createFirebaseBackend() {
  const [{ initializeApp }, A, F] = await Promise.all([
    import(`${CDN}/firebase-app.js`),
    import(`${CDN}/firebase-auth.js`),
    import(`${CDN}/firebase-firestore.js`),
  ]);

  const app = initializeApp(FIREBASE_CONFIG);
  const auth = A.getAuth(app);
  const db = F.getFirestore(app);

  await auth.authStateReady();
  if (!auth.currentUser) await A.signInAnonymously(auth);

  const ms = (ts) => (ts && ts.toMillis ? ts.toMillis() : null);
  const me = () => auth.currentUser;
  const boxDoc = (id) => F.doc(db, 'boxes', id);
  const tDoc = (boxId, tid) => F.doc(db, 'boxes', boxId, 'transfers', tid);
  const partDoc = (boxId, id) => F.doc(db, 'boxes', boxId, 'parts', id);
  const partIds = (files) => files.flatMap((f) => Array.from({ length: f.chunks || 0 }, (_, k) => `${f.ref}_${k}`));
  const ttl = () => F.Timestamp.fromMillis(now() + STATS_MS);

  // A freshly linked or signed-in account only counts as "registered" in security rules
  // once its token is refreshed.
  const refreshToken = () => me().getIdToken(true);

  // Talks to the Cloudflare Worker with the current Firebase sign-in. Only used for R2 transfers.
  async function worker(method, path, body) {
    const res = await fetch(`${R2}${path}`, {
      method,
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${await me().getIdToken()}` },
      body: JSON.stringify(body),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw Object.assign(new Error(data.error || `Worker error ${res.status}`), { status: res.status });
    return data;
  }

  // Owner-side: delete every piece of a transfer, then the transfer record itself.
  async function removeTransfer(boxId, transfer) {
    const files = transfer.files || [];

    // R2 files: ask the Worker to delete them (it checks that you own the inbox).
    const r2Keys = files.map((f) => f.r2Key).filter(Boolean);
    if (R2 && r2Keys.length) {
      try { await worker('DELETE', '/file', { keys: r2Keys }); } catch { /* best effort: the hourly sweep removes leftovers */ }
    }

    // Legacy Firestore parts
    const ids = partIds(files.filter((f) => !f.r2Key));
    for (let i = 0; i < ids.length; i += 400) {
      const batch = F.writeBatch(db);
      ids.slice(i, i + 400).forEach((id) => batch.delete(partDoc(boxId, id)));
      await batch.commit();
    }

    await F.deleteDoc(tDoc(boxId, transfer.id));
  }

  // Shop side, after the files are safely on the shop's device: wipe the cloud copies but KEEP the transfer
  // record, which now carries the status (picked up / printed / downloaded) the sender can watch.
  async function releaseFiles(boxId, transfer) {
    const files = transfer.files || [];
    const r2Keys = files.map((f) => f.r2Key).filter(Boolean);
    if (R2 && r2Keys.length) { try { await worker('DELETE', '/file', { keys: r2Keys }); } catch { /* the 15-minute sweep removes leftovers */ } }
    const ids = partIds(files.filter((f) => !f.r2Key));
    for (let i = 0; i < ids.length; i += 400) {
      const batch = F.writeBatch(db);
      ids.slice(i, i + 400).forEach((id) => batch.delete(partDoc(boxId, id)));
      await batch.commit();
    }
    await F.updateDoc(tDoc(boxId, transfer.id), { pickedAt: F.serverTimestamp() });
  }

  // ───────────── accounts ─────────────
  // `verified` is true for Google accounts (Google already checked the address) and for email accounts
  // once the person has clicked the link in the verification email. Anonymous senders are never "verified".
  const accountInfo = () => {
    const u = me();
    return { uid: u.uid, anonymous: u.isAnonymous, email: u.email || '', name: u.displayName || '', verified: !u.isAnonymous && !!u.emailVerified };
  };
  // Where the link in the verification email sends people afterwards (this domain must be listed under
  // Firebase → Authentication → Settings → Authorized domains).
  const verifyLink = () => ({ url: `${location.origin}/verified`, handleCodeInApp: false });

  const accounts = {
    current: accountInfo,

    // Keeps the same uid when the person is currently anonymous, so anything they already
    // own (like a shop made before sign-in existed) stays theirs.
    async google() {
      const provider = new A.GoogleAuthProvider();
      try {
        if (me().isAnonymous) await A.linkWithPopup(me(), provider);
        else await A.signInWithPopup(auth, provider);
      } catch (e) {
        if (e.code === 'auth/credential-already-in-use' || e.code === 'auth/email-already-in-use') {
          const cred = A.GoogleAuthProvider.credentialFromError(e);
          if (!cred) throw e;
          await A.signInWithCredential(auth, cred); // returning user on a new device
        } else throw e;
      }
      await refreshToken();
      return accountInfo();
    },

    // Creates the account and emails a verification link. The account can't use print-shop features until
    // the link is clicked. If the email can't be sent right now, `mailSent` is false and the screen offers "Resend".
    async signUpEmail(email, password) {
      const cred = A.EmailAuthProvider.credential(email, password);
      if (me().isAnonymous) await A.linkWithCredential(me(), cred);
      else await A.createUserWithEmailAndPassword(auth, email, password);
      let mailSent = true;
      try { await A.sendEmailVerification(me(), verifyLink()); } catch (e) { console.warn('Verification email not sent', e); mailSent = false; }
      await refreshToken();
      return { ...accountInfo(), mailSent };
    },

    async signInEmail(email, password) {
      await A.signInWithEmailAndPassword(auth, email, password);
      await refreshToken();
      return accountInfo();
    },

    resendVerification: () => A.sendEmailVerification(me(), verifyLink()),

    // Asks Firebase for the latest state of this account (works when the link was clicked on another device)
    // and, once verified, refreshes the sign-in token so the new "verified" status is accepted everywhere.
    async checkVerified() {
      const u = me();
      if (!u || u.isAnonymous) return false;
      try { await u.reload(); } catch (e) { console.warn('reload failed', e); return false; }
      if (!u.emailVerified) return false;
      await u.getIdToken(true);
      return true;
    },

    resetPassword: (email) => A.sendPasswordResetEmail(auth, email),

    async signOut() {
      await A.signOut(auth);
      await A.signInAnonymously(auth); // keep the app usable for sending
    },
  };

  // ───────────── print-shop profile + synced history ─────────────
  const profileDoc = () => F.doc(db, 'users', me().uid);
  const histCol = () => F.collection(db, 'users', me().uid, 'history');
  const histDoc = (id) => F.doc(db, 'users', me().uid, 'history', id);
  const metaFiles = (files) => (files || []).map((f) => ({ name: f.name, size: f.size, type: f.type || '' }));

  const profile = {
    async get() {
      const snap = await F.getDoc(profileDoc());
      return snap.exists() ? snap.data() : null;
    },
    save: (data) => F.setDoc(profileDoc(), { ...data, updatedAt: F.serverTimestamp() }, { merge: true }),
  };

  // Only the log lives in the cloud (who sent what, when, and whether it was seen).
  // The files themselves stay on the shop's device, as before.
  const history = {
    async list() {
      const snap = await F.getDocs(F.query(histCol(), F.orderBy('createdAt', 'desc')));
      return snap.docs.map((d) => {
        const v = d.data();
        return { id: d.id, senderName: v.senderName, createdAt: ms(v.createdAt) || now(), files: v.files || [], seen: !!v.seen };
      });
    },
    put: (rec) => F.setDoc(histDoc(rec.id), {
      senderName: rec.senderName, createdAt: F.Timestamp.fromMillis(rec.createdAt),
      files: metaFiles(rec.files), seen: !!rec.seen,
    }),
    markSeen: (id) => F.setDoc(histDoc(id), { seen: true }, { merge: true }),
    remove: (id) => F.deleteDoc(histDoc(id)),
    async clear() {
      const snap = await F.getDocs(histCol());
      for (let i = 0; i < snap.docs.length; i += 400) {
        const b = F.writeBatch(db);
        snap.docs.slice(i, i + 400).forEach((d) => b.delete(d.ref));
        await b.commit();
      }
    },
    async purgeOlderThan(msAgo) {
      const snap = await F.getDocs(F.query(histCol(), F.where('createdAt', '<', F.Timestamp.fromMillis(now() - msAgo))));
      for (let i = 0; i < snap.docs.length; i += 400) {
        const b = F.writeBatch(db);
        snap.docs.slice(i, i + 400).forEach((d) => b.delete(d.ref));
        await b.commit();
      }
    },
  };

  // ───────────── stats (traffic + usage) ─────────────
  const stats = {
    // One tiny doc per visitor per day. The id makes duplicates impossible; the rules reject a second write.
    async logVisit() {
      const u = me();
      const day = dayKey();
      const marker = `${day}_${u.uid}`;
      try { if (localStorage.getItem('tatshan.visit') === marker) return; } catch { /* ignore */ }
      try {
        await F.setDoc(F.doc(db, 'visits', marker), {
          uid: u.uid, day, kind: u.isAnonymous ? 'anon' : 'registered', at: F.serverTimestamp(), expireAt: ttl(),
        });
      } catch { /* already counted today, or stats are off: never bother the visitor */ }
      try { localStorage.setItem('tatshan.visit', marker); } catch { /* ignore */ }
    },
  };

  return {
    mode: 'firebase',
    uid: async () => me().uid,
    accounts, profile, history, stats,
    raw: { F, A, db, auth }, // for the admin dashboard (js/admin-api.js)

    async getBox(id) {
      const snap = await F.getDoc(boxDoc(id));
      if (!snap.exists()) return null;
      const d = snap.data();
      const expireAt = ms(d.expireAt);
      if (d.kind === 'temp' && expireAt && expireAt < now()) return null;
      return { id, kind: d.kind, name: d.name, ownerUid: d.ownerUid, expireAt };
    },

    async createBox({ id, kind, name }) {
      const data = { ownerUid: me().uid, kind, name, createdAt: F.serverTimestamp() };
      if (kind === 'temp') data.expireAt = F.Timestamp.fromMillis(now() + EXPIRY_MS);
      try {
        await F.setDoc(boxDoc(id), data);
      } catch (e) {
        if (e.code === 'permission-denied') {
          // Either the id is taken, or (for shops) the person isn't signed in with a real account.
          if (kind === 'shop' && me().isAnonymous) { const err = new Error('sign-in required'); err.code = 'sign-in-required'; throw err; }
          const err = new Error('exists'); err.code = 'exists'; throw err;
        }
        throw e;
      }
      return { id, kind, name, ownerUid: me().uid, expireAt: data.expireAt ? data.expireAt.toMillis() : null };
    },

    async closeBox(id) {
      try { await F.deleteDoc(boxDoc(id)); } catch { /* already gone */ }
    },

    // Live list of everything waiting in a box, newest first.
    watchTransfers(boxId, onList, onError) {
      const q = F.query(F.collection(db, 'boxes', boxId, 'transfers'), F.orderBy('createdAt', 'desc'));
      return F.onSnapshot(q, (snap) => {
        const list = [];
        snap.forEach((d) => {
          const v = d.data();
          const createdAt = ms(v.createdAt) ?? now();
          if (createdAt < now() - EXPIRY_MS) { removeTransfer(boxId, { id: d.id, files: v.files || [] }).catch(() => {}); return; } // expired: tidy up
          list.push({ id: d.id, senderName: v.senderName, createdAt, files: v.files || [], important: !!v.important, access: v.access || '', pickedAt: ms(v.pickedAt), fs: v.fs || {} });
        });
        onList(list, { fromCache: snap.metadata.fromCache });
      }, (err) => onError && onError(err));
    },

    // Sender side: fires once when the receiver has downloaded (and so deleted) the message.
    watchDelivery(boxId, tid, onDelivered) {
      let seen = false; let fired = false;
      const fire = () => { if (!fired) { fired = true; onDelivered(); } };
      return F.onSnapshot(tDoc(boxId, tid), (snap) => {
        if (snap.exists()) seen = true; else if (seen) fire();
      }, (err) => { if (err.code === 'permission-denied') fire(); });
    },

    async send({ boxId, boxKind = 'temp', senderName, files, onProgress, important = false }) {
      const tid = F.doc(F.collection(db, 'boxes', boxId, 'transfers')).id;
      const expireAt = F.Timestamp.fromMillis(now() + EXPIRY_MS);
      const total = files.reduce((n, f) => n + f.size, 0) || 1;

      // ── R2 path (fast) ──────────────────────────────────────────────────
      if (R2) {
        const uid = me().uid;
        const uploadedKeys = [];

        // r2Key (filled in below, issued by the Worker) marks a file as living in R2; there is no `chunks`.
        // sha256 is filled in while the file uploads, so hashing never delays the start of the upload.
        const meta = files.map((f) => ({
          name: f.name.slice(0, 200), size: f.size, type: (f.type || '').slice(0, 100), sha256: '', box: boxId, r2Key: '',
        }));

        try {
          const progress = new Array(files.length).fill(0);
          const report = () => onProgress && onProgress(Math.min(1, progress.reduce((a, b) => a + b, 0) / total));
          // 3 files at a time: fast on desktop, and gentle on an iPhone's memory (each hash holds one file in RAM).
          await pool(meta, 3, async (m, i) => {
            const file = files[i];
            const hashing = sha256(file).catch(() => '');
            // Each attempt asks the Worker for a fresh short-lived presigned URL, then uploads straight to R2:
            // one PUT, no chunking, no Firestore.
            await withRetry(async () => {
              const { uploadUrl, key } = await worker('POST', '/upload-url', { boxId, tid, index: i, size: file.size });
              m.r2Key = key;
              await putFile(uploadUrl, file, (loaded) => { progress[i] = loaded; report(); });
            }, { shouldRetry: isTransient });
            uploadedKeys.push(m.r2Key);
            progress[i] = file.size; report();
            m.sha256 = await hashing;
          });

          // 3. Write transfer metadata to Firestore (no parts docs — just one write)
          await F.setDoc(tDoc(boxId, tid), {
            senderUid: uid, senderName, files: meta,
            createdAt: F.serverTimestamp(), expireAt,
            ...(important && boxKind === 'shop' ? { important: true, access: 'locked' } : {}),
          });
        } catch (e) {
          // Clean up any R2 objects we already uploaded
          if (uploadedKeys.length) await worker('DELETE', '/file', { keys: uploadedKeys }).catch(() => {});
          throw e;
        }

        // Usage stats (best effort)
        try {
          const types = {};
          files.forEach((f) => { const b = typeBucket(f.name); types[b] = (types[b] || 0) + 1; });
          await F.setDoc(F.doc(db, 'events', tid), {
            senderUid: me().uid, day: dayKey(), at: F.serverTimestamp(), dest: boxKind === 'shop' ? 'shop' : 'temp',
            senderType: me().isAnonymous ? 'anon' : 'registered', files: files.length, bytes: total,
            types, expireAt: ttl(),
          });
        } catch { /* analytics only */ }
        return tid;
      }

      // ── Legacy Firestore path (no Worker configured) ────────────────────
      let sent = 0;
      const written = [];
      const hashes = await Promise.all(files.map((f) => sha256(f).catch(() => '')));
      const meta = files.map((f, i) => ({
        name: f.name.slice(0, 200), size: f.size, type: (f.type || '').slice(0, 100), sha256: hashes[i],
        box: boxId, ref: `${tid}_${i}`, chunks: Math.max(1, Math.ceil(f.size / CHUNK)),
      }));
      const jobs = meta.flatMap((m, i) => Array.from({ length: m.chunks }, (_, k) => ({ file: files[i], ref: m.ref, k })));

      try {
        await pool(jobs, 4, async ({ file, ref, k }) => {
          const bytes = new Uint8Array(await file.slice(k * CHUNK, (k + 1) * CHUNK).arrayBuffer());
          const id = `${ref}_${k}`;
          await F.setDoc(partDoc(boxId, id), {
            tid, senderUid: me().uid, data: F.Bytes.fromUint8Array(bytes),
            createdAt: F.serverTimestamp(), expireAt,
          });
          written.push(id);
          sent += bytes.length;
          onProgress && onProgress(Math.min(1, sent / total));
        });
        await F.setDoc(tDoc(boxId, tid), {
          senderUid: me().uid, senderName, files: meta,
          createdAt: F.serverTimestamp(), expireAt,
        });
      } catch (e) {
        await Promise.all(written.map((id) => F.deleteDoc(partDoc(boxId, id)).catch(() => {})));
        throw e;
      }

      try {
        const types = {};
        files.forEach((f) => { const b = typeBucket(f.name); types[b] = (types[b] || 0) + 1; });
        await F.setDoc(F.doc(db, 'events', tid), {
          senderUid: me().uid, day: dayKey(), at: F.serverTimestamp(), dest: boxKind === 'shop' ? 'shop' : 'temp',
          senderType: me().isAnonymous ? 'anon' : 'registered', files: files.length, bytes: files.reduce((n, f) => n + f.size, 0),
          types, expireAt: ttl(),
        });
      } catch { /* analytics only */ }
      return tid;
    },

    async fetchFile(file) {
      // ── R2 path: file has an r2Key set by the sender ────────────────────
      if (R2 && file.r2Key) {
        const raw = await withRetry(async () => {
          const { downloadUrl } = await worker('POST', '/download-url', { key: file.r2Key });
          const res = await fetch(downloadUrl);
          if (!res.ok) throw Object.assign(new Error('File is no longer available'), { status: res.status });
          return res.blob();
        }, { shouldRetry: isTransient });
        const blob = withType(raw, file);
        if (file.size && blob.size !== file.size) throw new Error('File arrived incomplete');
        if (file.sha256) {
          const got = await sha256(blob);
          if (got && got !== file.sha256) throw new Error('File was damaged in transit');
        }
        return blob;
      }

      // ── Legacy Firestore path (old transfers, or no Worker) ─────────────
      const ids = Array.from({ length: file.chunks }, (_, k) => `${file.ref}_${k}`);
      const pieces = new Array(ids.length);
      await pool(ids, 4, async (id, i) => {
        const snap = await F.getDoc(partDoc(file.box, id));
        if (!snap.exists()) throw new Error('File is no longer available');
        pieces[i] = snap.data().data.toUint8Array();
      });
      const blob = withType(new Blob(pieces), file);
      if (file.size && blob.size !== file.size) throw new Error('File arrived incomplete');
      if (file.sha256) {
        const got = await sha256(blob);
        if (got && got !== file.sha256) throw new Error('File was damaged in transit');
      }
      return blob;
    },

    // Called once the receiver has the files safely: wipe them from the cloud.
    removeTransfer,
    releaseFiles,

    // ── shop → sender status, and the sender's say over important documents ──
    requestAccess: (boxId, tid) => F.updateDoc(tDoc(boxId, tid), { access: 'requested' }),
    reportFile: (boxId, tid, index, kind) => F.updateDoc(tDoc(boxId, tid), { [`fs.${index}.${kind}At`]: F.serverTimestamp() }),
    respondAccess: (boxId, tid, allow) => F.updateDoc(tDoc(boxId, tid), { access: allow ? 'allowed' : 'denied' }),

    // Sender: live status of one transfer (also fires with exists:false when it's gone).
    watchStatus(boxId, tid, onStatus) {
      return F.onSnapshot(tDoc(boxId, tid), (snap) => {
        if (!snap.exists()) { onStatus({ exists: false }); return; }
        const v = snap.data();
        onStatus({ exists: true, important: !!v.important, access: v.access || '', pickedAt: ms(v.pickedAt), fs: v.fs || {}, createdAt: ms(v.createdAt) });
      }, (err) => { if (err.code === 'permission-denied') onStatus({ exists: false }); });
    },

    // Sender: take the files back out. Cloud copies go first, then the record, which tells the shop to drop its copy too.
    async senderDelete(boxId, tid, files) {
      const keys = (files || []).map((f) => f.r2Key).filter(Boolean);
      if (R2 && keys.length) { try { await worker('DELETE', '/file', { keys }); } catch { /* sweep covers it */ } }
      await F.deleteDoc(tDoc(boxId, tid));
    },
  };
}
