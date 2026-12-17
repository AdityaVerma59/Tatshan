// Tatshan: tiny hash-router + boot. Everything else lives in js/views/.
import { isConfigured } from './config.js';
import { syncClock, CODE_PATH } from './util.js';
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

let backend = null;
let cleanup = null;
let token = 0;

// Settles when Firebase (or demo mode) is up. The homepage doesn't wait for it; every other page does.
let backendUp; let backendFailed;
const backendReady = new Promise((resolve, reject) => { backendUp = resolve; backendFailed = reject; });
backendReady.catch(() => {}); // handled where it is awaited

const go = (hash) => { location.hash = hash; };
const onHome = () => /^(#\/?)?$/.test(location.hash || '');

async function route() {
  const mine = ++token;
  if (cleanup) { try { cleanup(); } catch (e) { console.error(e); } cleanup = null; }
  let path = (location.hash || '#/').replace(/^#\/?/, '').replace(/\/$/, '');
  // Short links: tatshan.in/ABC234 opens that inbox's send page (the host serves index.html for it).
  // The address bar is then tidied to the usual form so Back and reloads behave.
  if (!path) {
    const short = CODE_PATH.exec(location.pathname);
    if (short) { path = `send/${short[1].toUpperCase()}`; history.replaceState(null, '', `/#/${path}`); }
  }
  const hit = routes.find(([re]) => re.test(path)) || routes[0];
  const params = (path.match(hit[0]) || []).slice(1);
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
    h('h1', { class: 'page-title small' }, 'Tatshan can’t connect'),
    h('p', { class: 'muted' }, explain(e)),
    h('p', { class: 'hint' }, e && e.message ? `Details: ${e.message}` : ''),
    button('Reload', { kind: 'primary', onClick: () => location.reload() })));
}

async function boot() {
  // The homepage is static, so show it straight away instead of waiting ~5 s for Firebase to
  // load and sign in. Any other page shows a spinner until the backend is ready (see route()).
  window.addEventListener('hashchange', route);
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
      if (banner) { banner.textContent = 'Can’t reach Tatshan’s servers right now. Check your connection and reload.'; banner.hidden = false; }
    }
    return;
  }
  backendUp(backend);

  if (backend.mode === 'demo') document.getElementById('demo-banner').hidden = false;
  else syncClock();
  // Count this visit for the admin's traffic numbers (once per person per day). Never for the admin page itself.
  if (backend.mode === 'firebase' && !/^#\/admin/.test(location.hash)) backend.stats.logVisit();
}

boot();
