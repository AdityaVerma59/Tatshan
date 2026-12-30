// The menu button (top right) and its tray: about, contact, settings, upgrade, sign out and more.
import { h, icon, openSheet, toast } from './ui.js';
import { feedbackOn, setFeedback } from './feedback.js';
import { canInstall, install } from './install.js';

export const CONTACT_EMAIL = 'tatshanteam@gmail.com';

export function mountMenu({ go, getBackend }) {
  const top = document.querySelector('.top');
  if (!top || document.getElementById('menu-btn')) return;
  const btn = h('button', { class: 'icon-btn menu-btn', id: 'menu-btn', type: 'button', 'aria-label': 'Menu', 'aria-haspopup': 'dialog', onClick: open }, icon('menu', 22));
  top.append(btn);

  function item(ic, label, { sub, onClick, href, soon } = {}) {
    const inner = [h('span', { class: 'bubble xs' }, icon(ic, 18)),
      h('span', { class: 'menu-label' }, h('span', {}, label), sub && h('span', { class: 'muted menu-sub' }, sub)),
      soon ? h('span', { class: 'tag soft' }, 'Coming soon') : icon('next', 16)];
    return href
      ? h('a', { class: 'menu-item', href }, ...inner)
      : h('button', { class: 'menu-item', type: 'button', onClick }, ...inner);
  }

  function open() {
    const be = getBackend();
    const me = be && be.accounts && be.accounts.current ? be.accounts.current() : null;
    const signedIn = !!(me && !me.anonymous);
    const sheet = openSheet({ title: 'Menu', subtitle: signedIn ? (me.email || me.name || 'Signed in') : 'Tatshan Share · तत्क्षण', body: h('div', { class: 'menu-list' },
      item('home', 'Home', { onClick: () => { sheet.close(); go('/'); } }),
      item('info', 'About', { onClick: () => { sheet.close(); about(); } }),
      item('mail', 'Contact us', { sub: CONTACT_EMAIL, onClick: () => { sheet.close(); contact(); } }),
      item('gear', 'Settings', { onClick: () => { sheet.close(); settings(); } }),
      item('star', 'Upgrade', { soon: true, onClick: () => toast('Premium plans for print shops are coming soon.') }),
      canInstall() && item('download', 'Install the app', { onClick: () => { sheet.close(); install(); } }),
      item('shield', 'Privacy Policy', { href: '/privacy.html' }),
      item('file', 'Terms of Use', { href: '/terms.html' }),
      signedIn && item('logout', 'Sign out', { onClick: async () => { sheet.close(); try { await be.accounts.signOut(); } catch (e) { console.error(e); } location.assign('/'); } })) });
  }

  function about() {
    const s = openSheet({ title: 'About Tatshan Share', body: h('div', { class: 'actions-sheet' },
      h('p', {}, 'Tatshan (तत्क्षण) means “at this very moment”. Tatshan Share moves files from one phone or computer to another with a QR code or a short code. No WhatsApp, no sign-up for senders, nothing to install.'),
      h('p', { class: 'muted' }, 'Print shops put one QR code on the counter. Customers scan it and their files appear on the shop’s screen, ready to preview and print. Files are deleted once downloaded, or automatically after 6 hours.'),
      h('button', { class: 'btn primary block', type: 'button', onClick: () => s.close() }, h('span', {}, 'Close'))) });
  }

  function contact() {
    const s = openSheet({ title: 'Contact us', body: h('div', { class: 'actions-sheet' },
      h('p', { class: 'muted' }, 'Questions, feedback or a problem with a transfer? Write to us and we’ll get back to you.'),
      h('p', {}, h('a', { class: 'mail-link', href: `mailto:${CONTACT_EMAIL}` }, CONTACT_EMAIL)),
      h('div', { class: 'action-pair' },
        h('button', { class: 'btn secondary', type: 'button', onClick: async () => { try { await navigator.clipboard.writeText(CONTACT_EMAIL); toast('Email copied'); } catch { toast(CONTACT_EMAIL); } } }, h('span', {}, 'Copy email')),
        h('a', { class: 'btn primary', href: `mailto:${CONTACT_EMAIL}` }, icon('mail', 18), h('span', {}, 'Send email')))) });
  }

  function settings() {
    const sw = h('input', { type: 'checkbox', id: 'set-fb', checked: feedbackOn(), onChange: () => setFeedback(sw.checked) });
    const s = openSheet({ title: 'Settings', body: h('div', { class: 'actions-sheet' },
      h('label', { class: 'setting-row', for: 'set-fb' }, h('span', {}, h('strong', {}, 'Sounds & vibration'), h('span', { class: 'muted' }, ' A tiny tap and chime when things happen.')), sw),
      h('button', { class: 'btn primary block', type: 'button', onClick: () => s.close() }, h('span', {}, 'Done'))) });
  }
}
