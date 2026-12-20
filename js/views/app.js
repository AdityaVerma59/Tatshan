// Tatshan: tiny hash-router + boot. Everything else lives in js/views/.
import { isConfigured } from './config.js';
import { mountTabbar } from './tabbar.js';
import { initFeedback, feedbackOn, setFeedback } from './feedback.js';
import { syncClock } from './util.js';
import { h, button, spinner } from './ui.js';
import home from './views/home.js';
import { enterCodeView, compose } from './views/send.js';
import receive from './views/receive.js';
import shop from './views/shop.js';
import admin from './views/admin.js';
import verified from './views/verified.js';

const root = document.getElementById('app');
const routes = [
  [/^$/, home],
  [/^send$/, enterCodeView],
  [/^send\/([A-Za-z0-9]+)$/, compose],
  [/^receive$/, receive],
  [/^shop$/, shop],
  [/^admin$/, admin],
  [/^verified$/, verified],
  // A bare code (#/ABC234) goes straight to that inbox. Codes never contain I, L, O, 0 or 1,
  // so this can't swallow "receive", "verified" or any other page name.
  [/^([A-HJKMNP-Z2-9]{6,8})$/i, compose],
];

// Per-page title, description, canonical and robots, so each address is understood on its own.
const SITE = 'https://tatshan.in';
const META = {
  home: ['Tatshan Share · तत्क्षण — Send files instantly with a QR code', 'Tatshan Share sends files from phone to phone, or to a print shop, in seconds. Scan a QR code or type a 6-character code. No sign-up, no app. Files are deleted once downloaded, or after 6 hours.', '/'],
  enterCodeView: ['Send files with a code or QR · Tatshan Share', 'Scan the receiver’s QR code or type their 6-character code, then choose your files and send. No sign-up needed.', '/send'],
  receive: ['Receive files with a QR code · Tatshan Share', 'Show your QR code and get files from anyone instantly. Nothing to install, no account. Files are deleted after download.', '/receive'],
  shop: ['Print shop file collection · Tatshan Share', 'Put one QR code on your counter and collect customers’ files without WhatsApp. Preview, print or download every file the moment it arrives.', '/shop'],
};
function setMeta(view, noindex) {
  const [title, desc, path] = META[view] || META.home;
  document.title = title;
  const set = (sel, make, attr, val) => { let el = document.head.querySelector(sel); if (!el) { el = make(); document.head.append(el); } el.setAttribute(attr, val); };
  set('meta[name="description"]', () => { const m = document.createElement('meta'); m.name = 'description'; return m; }, 'content', desc);
  set('link[rel="canonical"]', () => { const l = document.createElement('link'); l.rel = 'canonical'; return l; }, 'href', SITE + path);
  set('meta[name="robots"]', () => { const m = document.createElement('meta'); m.name = 'robots'; return m; }, 'content', noindex ? 'noindex, nofollow' : 'index, follow, max-image-preview:large');
  for (const [p, v] of [['og:title', title], ['og:description', desc], ['og:url', SITE + path]]) set(`meta[property="${p}"]`, () => { const m = document.createElement('meta'); m.setAttribute('property', p); return m; }, 'content', v);
}

let backend = null;
let cleanup = null;
let token = 0;

// Settles when Firebase (or demo mode) is up. The homepage doesn't wait for it; every other page does.
let backendUp; let backendFailed;
const backendReady = new Promise((resolve, reject) => { backendUp = resolve; backendFailed = reject; });
backendReady.catch(() => {}); // handled where it is awaited

// Clean URLs: /send/ABC234, /shop, ... via the History API. Links and go() may still say "#/send/ABC234"
// (the old form); it is converted here, so every older QR code, shared link and bookmark keeps working.
const cleanPath = (to) => {
  let p = String(to || '/');
  const m = p.match(/^\/?#\/?(.*)$/);
  if (m) return `/${m[1]}`.replace(/^\/{2,}/, '/');
  try { const u = new URL(p, location.origin); if (u.origin === location.origin) p = u.pathname + u.search; } catch { /* keep as is */ }
  return p.replace(/^\/*/, '/');
};
const go = (to) => {
  const p = cleanPath(to);
  if (p === location.pathname + location.search) return;
  history.pushState(null, '', p);
  route();
};
const onHome = () => /^\/?$/.test(location.pathname);

// Old-style "/#/send/ABC234" addresses are rewritten in place (no extra history entry), then routed normally.
function upgradeLegacyUrl() {
  if (/^#\/?/.test(location.hash) && location.hash.length >= 2) history.replaceState(null, '', cleanPath(location.hash));
}

// Plain same-site links (<a href="/shop">, or the old "#/shop") navigate without a page reload.
function interceptLinks(e) {
  if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
  const a = e.target.closest && e.target.closest('a[href]');
  if (!a || a.target || a.hasAttribute('download')) return;
  const href = a.getAttribute('href');
  if (!href || /^(mailto:|tel:|blob:|data:|javascript:)/i.test(href)) return;
  let url;
  try { url = new URL(href, location.href); } catch { return; }
  if (url.origin !== location.origin) return;
  if (/^\/(js|css|fonts|assets|sitemap|robots|privacy|terms)/.test(url.pathname) || /\.[a-z0-9]{2,5}$/i.test(url.pathname)) return; // real files
  e.preventDefault();
  go(url.hash.startsWith('#/') ? url.hash : url.pathname + url.search);
}

async function route() {
  const mine = ++token;
  if (cleanup) { try { cleanup(); } catch (e) { console.error(e); } cleanup = null; }
  upgradeLegacyUrl();
  // /privacy and /terms are plain pages; if the host serves the app for them, hand over to the real file.
  if (/^\/(privacy|terms)\/?$/.test(location.pathname)) { location.replace(`${location.pathname.replace(/\/$/, '')}.html`); return; }
  const path = location.pathname.replace(/^\/+|\/+$/g, '');
  const hit = routes.find(([re]) => re.test(path)) || routes[0];
  const params = (path.match(hit[0]) || []).slice(1);
  const view = hit[1] === compose ? 'compose' : hit[1].name;
  document.body.dataset.view = view;
  // Private inboxes (/ABC234, /send/ABC234), the admin page and the verify landing page stay out of search results.
  setMeta(hit[1] === compose ? 'enterCodeView' : view, ['compose', 'admin', 'verified'].includes(view));
  window.dispatchEvent(new Event('tatshan:route'));
  root.classList.remove('view-in');
  void root.offsetWidth; // restart the fade-in
  root.classList.add('view-in');
  window.scrollTo(0, 0);
  try {
    if (!backend && hit[1] !== home) {
      root.replaceChildren(h('div', { class: 'center pad' }, spinner()));
      await backendReady;
      if (mine !== token) return; // they navigated elsewhere while we waited
    }
    const next = await hit[1](root, { backend, params, go, rerender: route });
    if (mine !== token) { if (next) next(); } else cleanup = next || null;
  } catch (e) {
    console.error(e);
    fatal(e);
  }
}

function explain(e) {
  const code = (e && e.code) || '';
  if (/operation-not-allowed|admin-restricted/.test(code)) return 'Anonymous sign-in is switched off. In the Firebase console go to Authentication → Sign-in method and enable “Anonymous”.';
  if (/api-key|invalid-api-key/.test(code)) return 'The Firebase API key in js/config.js isn’t valid. Copy the config again from Project settings.';
  if (/network/.test(code)) return 'No internet connection. Check your network and reload.';
  return 'Something went wrong while connecting. Check js/config.js and your internet connection, then reload.';
}
function fatal(e) {
  root.replaceChildren(h('div', { class: 'card notice' },
    h('h1', { class: 'page-title small' }, 'Tatshan Share can’t connect'),
    h('p', { class: 'muted' }, explain(e)),
    h('p', { class: 'hint' }, e && e.message ? `Details: ${e.message}` : ''),
    button('Reload', { kind: 'primary', onClick: () => location.reload() })));
}

async function boot() {
  // The homepage is static, so show it straight away instead of waiting ~5 s for Firebase to
  // load and sign in. Any other page shows a spinner until the backend is ready (see route()).
  window.addEventListener('popstate', route);
  window.addEventListener('hashchange', route); // an old-style "#/..." typed or clicked in the address bar
  document.addEventListener('click', interceptLinks);
  mountTabbar(go);
  initFeedback();
  const fb = document.getElementById('fb-toggle');
  if (fb) {
    const paint = () => { fb.textContent = `Sounds & vibration: ${feedbackOn() ? 'on' : 'off'}`; fb.setAttribute('aria-pressed', String(feedbackOn())); };
    fb.addEventListener('click', () => { setFeedback(!feedbackOn()); paint(); });
    paint();
  }
  route();

  try {
    backend = isConfigured()
      ? await (await import('./backend-firebase.js')).createFirebaseBackend()
      : await (await import('./backend-demo.js')).createDemoBackend();
  } catch (e) {
    console.error(e);
    backendFailed(e); // a page that was waiting shows the full error
    if (onHome()) {
      const banner = document.getElementById('demo-banner');
      if (banner) { banner.textContent = 'Can’t reach Tatshan Share’s servers right now. Check your connection and reload.'; banner.hidden = false; }
    }
    return;
  }
  backendUp(backend);

  if (backend.mode === 'demo') {
    // Developer-only notice, written by script (not in the page source) so search engines never read it.
    const b = document.getElementById('demo-banner');
    b.replaceChildren('Demo mode: files only travel between tabs of this browser. Add your Firebase keys in ', Object.assign(document.createElement('code'), { textContent: 'js/config.js' }), ' to go live.');
    b.hidden = false;
  }
  else syncClock();
  // Count this visit for the admin's traffic numbers (once per person per day). Never for the admin page itself.
  if (backend.mode === 'firebase' && !/^\/admin/.test(location.pathname)) backend.stats.logVisit();
}

boot();
