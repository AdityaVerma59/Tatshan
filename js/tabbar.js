// Bottom tab bar for phones and tablets (hidden on desktop by CSS): Home · Send · [scan] · Receive · Review.
// It lives outside the page content, so it stays put while the page scrolls and while routes change.
import { h, icon, toast } from './ui.js';
import { scanner } from './views/send.js';

const TABS = [
  { href: '/', label: 'Home', ic: 'home', match: (p) => p === '/' },
  { href: '/send', label: 'Send', ic: 'send', match: (p) => p.startsWith('/send') || /^\/[A-HJKMNP-Z2-9]{6,8}$/i.test(p) },
  null, // scan button
  { href: '/receive', label: 'Receive', ic: 'receive', match: (p) => p.startsWith('/receive') },
  { href: '/shop', label: 'Review', ic: 'clock', match: (p) => p.startsWith('/shop') },
];

export function mountTabbar(go) {
  const links = [];
  const scan = h('button', { class: 'tab-scan', type: 'button', 'aria-label': 'Scan a QR code', title: 'Scan a QR code', onClick: () => {
    if ('BarcodeDetector' in window && navigator.mediaDevices) scanner((code) => go(`/send/${code}`));
    else { go('/send'); toast('Scan with your phone’s Camera app, or type the code here.'); } // Safari has no in-page scanner
  } }, icon('qr', 28));
  const bar = h('nav', { class: 'tabbar', 'aria-label': 'Main' }, TABS.map((t) => {
    if (!t) return scan;
    const a = h('a', { class: 'tab', href: t.href }, icon(t.ic, 24), h('span', {}, t.label));
    links.push([a, t]);
    return a;
  }));
  document.body.append(bar);
  const update = () => links.forEach(([a, t]) => (t.match(location.pathname.replace(/\/+$/, '') || '/') ? a.setAttribute('aria-current', 'page') : a.removeAttribute('aria-current')));
  window.addEventListener('tatshan:route', update);
  // Hide the bar while the on-screen keyboard is up, so it never floats over what's being typed.
  document.addEventListener('focusin', (e) => { if (/^(INPUT|TEXTAREA|SELECT)$/.test(e.target.tagName) && e.target.type !== 'file') document.body.classList.add('kb'); });
  document.addEventListener('focusout', () => document.body.classList.remove('kb'));
  update();
}
