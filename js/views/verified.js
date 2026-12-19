// Where the link in the verification email brings people back to. Confirms the account and continues.
import { h, button, icon, spinner, toast } from '../ui.js';

export default async function verified(root, { backend, go, rerender }) {
  document.title = 'Email verification · Tatshan Share';
  root.replaceChildren(h('div', { class: 'center pad' }, spinner()));

  const acct = backend.accounts.current();

  // Opened in a browser where nobody is signed in (for example the link was tapped on a phone, but the
  // account was made on a laptop). The laptop's page notices the verification and carries on by itself.
  if (acct.anonymous) {
    root.replaceChildren(h('div', { class: 'card notice' },
      h('span', { class: 'bubble' }, icon('mail', 22)),
      h('h1', { class: 'page-title small' }, 'Thanks, one more step'),
      h('p', { class: 'muted' }, 'If you just verified your email, go back to the device where you signed up. It continues by itself. You can also sign in here with the same email.'),
      h('div', { class: 'row-gap' },
        button('Sign in as a print shop', { kind: 'primary', onClick: () => go('/shop') }),
        button('Go to Tatshan Share', { kind: 'ghost', onClick: () => go('/') }))));
    return () => {};
  }

  let ok = false;
  try { ok = await backend.accounts.checkVerified(); } catch (e) { console.error(e); }
  if (ok) { toast('Email verified'); go('/'); return () => {}; }

  root.replaceChildren(h('div', { class: 'card notice' },
    h('h1', { class: 'page-title small' }, 'Not verified yet'),
    h('p', { class: 'muted' }, 'We couldn’t confirm your email yet. Open the link in the email we sent, then check again. The link works once and expires after a while.'),
    h('div', { class: 'row-gap' },
      button('Check again', { kind: 'primary', onClick: () => rerender() }),
      button('Resend email', { kind: 'secondary', onClick: async () => {
        try { await backend.accounts.resendVerification(); toast('Verification email sent'); } catch (e) { console.error(e); toast('Couldn’t send it. Try again in a minute.', { kind: 'error' }); }
      } }))));
  return () => {};
}
