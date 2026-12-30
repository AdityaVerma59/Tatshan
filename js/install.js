// "Install the app" banner. Phones and tablets only, every time the homepage opens, never inside the installed app.
import { h, icon, openSheet, toast } from './ui.js';

let deferred = null;
let banner = null;
let installed = false;

export const isStandalone = () => window.matchMedia('(display-mode: standalone)').matches || window.navigator.standalone === true;
const isMobile = () => window.matchMedia('(pointer: coarse)').matches || window.matchMedia('(max-width: 1100px)').matches && /Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent) ;
const isIOS = () => /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
export const canInstall = () => !isStandalone() && !installed;

export async function install() {
  if (deferred) {
    const ev = deferred; deferred = null;
    ev.prompt();
    try { await ev.userChoice; } catch { /* ignore */ }
    return;
  }
  const steps = isIOS()
    ? ['Tap the Share button in Safari’s toolbar.', 'Scroll down and tap “Add to Home Screen”.', 'Tap “Add”. Tatshan Share is now on your home screen.']
    : ['Open your browser’s menu (the three dots).', 'Tap “Install app” or “Add to Home screen”.', 'Confirm. Tatshan Share is now on your home screen.'];
  const sheet = openSheet({ title: 'Install Tatshan Share', body: h('div', { class: 'actions-sheet' },
    h('ol', { class: 'install-steps' }, steps.map((t) => h('li', {}, t))),
    h('button', { class: 'btn primary block', type: 'button', onClick: () => sheet.close() }, h('span', {}, 'Got it'))) });
}

function hide() { if (banner) { banner.remove(); banner = null; } }

function show() {
  hide();
  if (!canInstall() || !isMobile()) return;
  banner = h('div', { class: 'install-banner', role: 'region', 'aria-label': 'Install the app' },
    h('span', { class: 'bubble xs' }, icon('download', 18)),
    h('div', { class: 'install-text' }, h('strong', {}, 'Install Tatshan Share'), h('span', { class: 'muted' }, ' Add it to your home screen for one-tap access.')),
    h('button', { class: 'btn primary slim', type: 'button', onClick: () => install() }, h('span', {}, 'Install')),
    h('button', { class: 'icon-btn small', type: 'button', 'aria-label': 'Not now', onClick: hide }, icon('x', 16)));
  document.body.append(banner);
}

export function initInstall() {
  window.addEventListener('beforeinstallprompt', (e) => { e.preventDefault(); deferred = e; });
  window.addEventListener('appinstalled', () => { installed = true; deferred = null; hide(); toast('Installed. Open it from your home screen.'); });
  // Every time the homepage opens, show it again; anywhere else, no banner.
  window.addEventListener('tatshan:route', () => {
    if (document.body.dataset.view === 'home') show(); else hide();
  });
  if ('serviceWorker' in navigator) window.addEventListener('load', () => navigator.serviceWorker.register('/sw.js').catch(() => {}));
}
