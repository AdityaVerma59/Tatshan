// Small haptic + sound cues. No audio files: tones are synthesised (Web Audio), so nothing extra to download.
//  · Android / most Chromium: navigator.vibrate.  · iPhone: Safari has no vibrate(), but iOS 17.4+ gives a tick when
//    a hidden <input type=checkbox switch> is toggled, which works only inside a real tap (so taps yes, background arrivals no).
//  · Sounds need one tap on the page first (browser rule) and respect a Sounds on/off switch, remembered on the device.
const KEY = 'tatshan.feedback';
const read = () => { try { return localStorage.getItem(KEY) !== 'off'; } catch { return true; } };
let enabled = read();
let ctx = null;
let sw = null;

export const feedbackOn = () => enabled;
export function setFeedback(on) {
  enabled = !!on;
  try { localStorage.setItem(KEY, enabled ? 'on' : 'off'); } catch { /* private mode */ }
  if (enabled) feedback('tap');
}

const PATTERNS = { tap: 8, success: [18, 40, 28], received: [30, 60, 30, 60, 50], error: [60, 50, 60] };

function haptic(kind) {
  const p = PATTERNS[kind] || PATTERNS.tap;
  if (navigator.vibrate) { try { navigator.vibrate(p); } catch { /* ignore */ } return; }
  if (kind !== 'tap' && kind !== 'success') return;
  try { // iOS: tick via the switch checkbox label
    if (!sw) {
      sw = document.createElement('label');
      sw.setAttribute('aria-hidden', 'true');
      sw.style.cssText = 'position:fixed;left:-99px;top:-99px;opacity:0;pointer-events:none';
      const i = document.createElement('input'); i.type = 'checkbox'; i.setAttribute('switch', ''); i.tabIndex = -1;
      sw.append(i); document.body.append(sw);
    }
    sw.click();
  } catch { /* ignore */ }
}

function audio() {
  if (!ctx) { const C = window.AudioContext || window.webkitAudioContext; if (C) ctx = new C(); }
  if (ctx && ctx.state === 'suspended') ctx.resume().catch(() => {});
  return ctx;
}
// notes: [frequency Hz, start s, length s]
function tones(notes, vol = 0.12) {
  const a = audio();
  if (!a || a.state !== 'running') return;
  const t0 = a.currentTime;
  for (const [f, at, len] of notes) {
    const o = a.createOscillator(); const g = a.createGain();
    o.type = 'sine'; o.frequency.value = f;
    g.gain.setValueAtTime(0.0001, t0 + at);
    g.gain.exponentialRampToValueAtTime(vol, t0 + at + 0.015);
    g.gain.exponentialRampToValueAtTime(0.0001, t0 + at + len);
    o.connect(g).connect(a.destination);
    o.start(t0 + at); o.stop(t0 + at + len + 0.03);
  }
}
const SOUNDS = {
  sent: () => tones([[659, 0, 0.14], [988, 0.1, 0.24]]),                 // quick rising "whoosh-ping"
  received: () => tones([[784, 0, 0.16], [1047, 0.14, 0.16], [1319, 0.28, 0.3]], 0.14), // bright three-note chime
  error: () => tones([[330, 0, 0.16], [247, 0.15, 0.26]], 0.1),
};

// kind: 'tap' | 'success' (sent) | 'received' | 'error'
export function feedback(kind) {
  if (!enabled) return;
  haptic(kind);
  if (kind === 'success') SOUNDS.sent();
  else if (SOUNDS[kind]) SOUNDS[kind]();
}

// Light tick on every tap of a button, link or tab; also unlocks audio on the first touch.
export function initFeedback() {
  document.addEventListener('pointerdown', (e) => {
    audio();
    if (e.target.closest && e.target.closest('button, a[href], .btn, .tab, .tab-scan, .action-card, summary')) feedback('tap');
  }, { passive: true });
}
