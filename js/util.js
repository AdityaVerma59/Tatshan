// Small helpers shared by the whole app. No dependencies.
import { SETTINGS } from './config.js';

// ---- clock (server-time offset, so a wrong phone clock can't break expiry checks) ----
let offset = 0;
export const now = () => Date.now() + offset;
export async function syncClock() {
  try {
    const res = await fetch('/', { method: 'HEAD', cache: 'no-store' });
    const d = Date.parse(res.headers.get('date') || '');
    if (!Number.isNaN(d)) offset = d - Date.now();
  } catch { /* offline or file:// — fall back to local time */ }
}

// ---- codes ----
const ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'; // no 0/O/1/I/L: easy to read out loud
export function randomCode(len) {
  let out = '';
  while (out.length < len) {
    const buf = crypto.getRandomValues(new Uint8Array(len * 2));
    for (const b of buf) {
      if (b < 248 && out.length < len) out += ALPHABET[b % ALPHABET.length];
    }
  }
  return out;
}
export const normalizeCode = (s) => String(s || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
export const isValidCode = (s) => /^[A-Z2-9]{6,8}$/.test(s) && [...s].every((c) => ALPHABET.includes(c));
export function groupCode(c) {
  const mid = Math.ceil(c.length / 2);
  return `${c.slice(0, mid)} ${c.slice(mid)}`;
}
// Clean links: https://tatshan.in/ABC234 (same alphabet as isValidCode, so a code can never collide with
// /send, /shop, /receive...). Needs the host to serve index.html for unknown paths (render.yaml does).
export const CODE_PATH = /^\/(?:send\/)?([A-HJKMNP-Z2-9]{6,8})\/?$/i;

// The link inside every QR code and the one people copy and share. Old QR codes and links
// ("/#/send/CODE") still work: app.js rewrites them to the clean form when they are opened.
export function sendUrl(code) {
  return `${location.origin}/${code}`;
}
export const shareUrl = sendUrl;
// Pull a code out of whatever a scanner returned: a full link in any of our forms, or a raw code.
export function codeFromScan(text) {
  const s = String(text).trim();
  const m = s.match(/#\/(?:send\/)?([A-Za-z0-9]+)\/?$/) || s.match(/^https?:\/\/[^/]+\/(?:send\/)?([A-Za-z0-9]{6,8})\/?(?:[?#].*)?$/);
  const code = normalizeCode(m ? m[1] : s);
  return isValidCode(code) ? code : null;
}

// Scroll `el` into view only if it isn't already fully visible. Smooth, and never when nothing needs to move,
// so new files and progress can appear without yanking the page around.
export function ensureVisible(el, margin = 12) {
  if (!el || !el.isConnected) return;
  const r = el.getBoundingClientRect();
  const vh = window.innerHeight || document.documentElement.clientHeight;
  if (r.top >= margin && r.bottom <= vh - margin) return;
  const calm = window.matchMedia && matchMedia('(prefers-reduced-motion: reduce)').matches;
  el.scrollIntoView({ behavior: calm ? 'auto' : 'smooth', block: r.height > vh - margin * 2 ? 'start' : 'nearest' });
}

// ---- formatting ----
const DATE = new Intl.DateTimeFormat('en-IN', { day: 'numeric', month: 'short', year: 'numeric' });
const TIME = new Intl.DateTimeFormat('en-IN', { hour: 'numeric', minute: '2-digit', hour12: true });
export const dateStr = (ms) => DATE.format(ms);
export const timeStr = (ms) => TIME.format(ms).toUpperCase();
export function relative(ms) {
  const s = Math.max(0, Math.round((now() - ms) / 1000));
  if (s < 45) return 'just now';
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min ago`;
  const hr = Math.round(m / 60);
  if (hr < 24) return `${hr} h ago`;
  const d = Math.round(hr / 24);
  return `${d} day${d > 1 ? 's' : ''} ago`;
}
export function fmtSize(n) {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(n < 10240 ? 1 : 0)} KB`;
  return `${(n / 1024 / 1024).toFixed(n < 10485760 ? 1 : 0)} MB`;
}
export function fmtDuration(ms) {
  const mins = Math.max(0, Math.floor(ms / 60000));
  const h = Math.floor(mins / 60);
  return h ? `${h}h ${String(mins % 60).padStart(2, '0')}m` : `${mins}m`;
}
export const extOf = (name) => (String(name).includes('.') ? String(name).split('.').pop().toLowerCase() : '');
export const extLabel = (name) => (extOf(name) || 'file').slice(0, 5).toUpperCase();
export function initials(name) {
  const parts = String(name).trim().split(/\s+/).filter(Boolean);
  if (!parts.length) return '?';
  return (parts[0][0] + (parts.length > 1 ? parts[parts.length - 1][0] : '')).toUpperCase();
}
export function hueFor(name) {
  let h = 0;
  for (const ch of String(name)) h = (h * 31 + ch.charCodeAt(0)) % 360;
  return h;
}
export const safeName = (name) => String(name).replace(/[^\w.\-]+/g, '_').slice(-80) || 'file';

// ---- files ----
const MIME = {
  pdf: 'application/pdf', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif',
  webp: 'image/webp', svg: 'image/svg+xml', bmp: 'image/bmp', avif: 'image/avif',
  txt: 'text/plain', csv: 'text/csv', md: 'text/plain', json: 'application/json',
  mp4: 'video/mp4', webm: 'video/webm', mp3: 'audio/mpeg', wav: 'audio/wav',
};
export function withType(blob, file) {
  const type = blob.type && blob.type !== 'application/octet-stream' ? blob.type : (file.type || MIME[extOf(file.name)] || blob.type || '');
  return type === blob.type ? blob : new Blob([blob], { type });
}
// iPhone and iPad (including iPads that pretend to be Macs). Safari there can't reliably "download"
// a generated file from script, so files are handed over through the share sheet instead.
export const isIOS = () => /iP(hone|ad|od)/.test(navigator.userAgent)
  || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);

export const canShareFiles = (blob, name) => {
  try {
    return !!(navigator.share && navigator.canShare && navigator.canShare({ files: [new File([blob], name, { type: blob.type })] }));
  } catch { return false; }
};
// Opens the share sheet with the file in it ("Save to Files", AirDrop, WhatsApp...).
// Call it straight from a tap: browsers refuse it otherwise. Resolves false if the person cancelled.
export async function shareFile(blob, name) {
  try {
    await navigator.share({ files: [new File([blob], name, { type: blob.type })] });
    return true;
  } catch (e) {
    if (e && e.name === 'AbortError') return false;
    throw e;
  }
}
// Opens a file in a new tab; on iPhone the viewer there has its own Share → Save to Files button.
export function openBlob(blob) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url; a.target = '_blank'; a.rel = 'noopener';
  document.body.append(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5 * 60 * 1000);
}
export function saveBlob(blob, name) {
  if (isIOS()) { if (canShareFiles(blob, name)) shareFile(blob, name).catch(() => openBlob(blob)); else openBlob(blob); return; }
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url; a.download = name; a.rel = 'noopener';
  document.body.append(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
}
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Retries a flaky step (mobile networks drop) with a growing pause. `shouldRetry(error)` can veto.
export async function withRetry(fn, { tries = 3, base = 700, shouldRetry = () => true } = {}) {
  let last;
  for (let i = 0; i < tries; i++) {
    try { return await fn(i); } catch (e) {
      last = e;
      if (i === tries - 1 || !shouldRetry(e)) break;
      await sleep(base * 2 ** i);
    }
  }
  throw last;
}
// Worth retrying: network trouble, throttling, server errors. Not: expired links, missing files, refusals.
export const isTransient = (e) => !e || !e.status || e.status === 429 || e.status >= 500 || e.status === 408;

// PUT a file with real byte-level progress (fetch can't report upload progress; XHR can, in every browser).
export function putFile(url, file, onProgress) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('PUT', url);
    xhr.setRequestHeader('Content-Type', file.type || 'application/octet-stream');
    xhr.timeout = 15 * 60 * 1000;
    if (xhr.upload && onProgress) xhr.upload.onprogress = (e) => { if (e.lengthComputable) onProgress(e.loaded); };
    xhr.onload = () => (xhr.status >= 200 && xhr.status < 300
      ? resolve()
      : reject(Object.assign(new Error(`Upload failed (${xhr.status})`), { status: xhr.status })));
    xhr.onerror = () => reject(new Error('Network error during upload'));
    xhr.ontimeout = () => reject(Object.assign(new Error('Upload timed out'), { status: 408 }));
    xhr.send(file);
  });
}

// Keeps the screen awake while something important runs (phones pause uploads when the screen locks).
export async function keepAwake() {
  try {
    const lock = navigator.wakeLock && await navigator.wakeLock.request('screen');
    return () => { try { lock && lock.release(); } catch { /* ignore */ } };
  } catch { return () => {}; }
}
export async function pool(items, limit, worker) {
  let next = 0;
  const run = async () => { while (next < items.length) { const i = next++; await worker(items[i], i); } };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, run));
}

// ---- stats helpers ----

// "2026-11-04" in the configured timezone (India by default), so a day's numbers match the shop's day.
export function dayKey(ms = now()) {
  return new Date(ms + SETTINGS.STATS_TZ_OFFSET_MIN * 60000).toISOString().slice(0, 10);
}
export const dayStartMs = (key) => Date.parse(`${key}T00:00:00Z`) - SETTINGS.STATS_TZ_OFFSET_MIN * 60000;
export function addDays(key, n) {
  const d = new Date(`${key}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}
export function daysBetween(from, to) {
  const out = [];
  for (let k = from; k <= to && out.length < 400; k = addDays(k, 1)) out.push(k);
  return out;
}

// Broad type bucket used by the admin dashboard ("pdf", "image", "word"…).
export function typeBucket(name) {
  const e = extOf(name);
  if (e === 'pdf') return 'pdf';
  if (/^(png|jpe?g|gif|webp|bmp|svg|avif|heic|heif|tiff?)$/.test(e)) return 'image';
  if (/^(docx?|odt|rtf)$/.test(e)) return 'word';
  if (/^(xlsx?|csv|ods|tsv)$/.test(e)) return 'sheet';
  if (/^(pptx?|odp|key)$/.test(e)) return 'slides';
  if (/^(txt|md|log)$/.test(e)) return 'text';
  if (/^(zip|rar|7z|tar|gz)$/.test(e)) return 'archive';
  if (/^(mp4|mov|webm|mkv|avi|mp3|wav|m4a)$/.test(e)) return 'media';
  return 'other';
}

// SHA-256 of a blob, as hex. Used to prove a file arrives byte-for-byte as it was sent.
// Blob.arrayBuffer() is missing on older iPhones (iOS 13), so fall back to FileReader.
export function readBuffer(blob) {
  if (blob.arrayBuffer) return blob.arrayBuffer();
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(r.result);
    r.onerror = () => reject(r.error);
    r.readAsArrayBuffer(blob);
  });
}
export async function sha256(blob) {
  if (!(crypto.subtle && crypto.subtle.digest)) return '';
  const buf = await crypto.subtle.digest('SHA-256', await readBuffer(blob));
  return Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, '0')).join('');
}
