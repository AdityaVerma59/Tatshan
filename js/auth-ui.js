// Sign-in / sign-up panel for print-shop owners (and the admin), plus the "check your inbox" screen
// shown after an email sign-up. Google or email + password. Normal senders never have to use it.
import { h, button, icon, spinner, svgFromString } from './ui.js';

const MESSAGES = {
  'auth/popup-closed-by-user': 'Sign-in was closed before it finished.',
  'auth/cancelled-popup-request': 'Sign-in was closed before it finished.',
  'auth/popup-blocked': 'Your browser blocked the sign-in window. Allow pop-ups for this site and try again.',
  'auth/operation-not-allowed': 'This sign-in method isn’t switched on yet. In the Firebase console, open Authentication → Sign-in method and enable it.',
  'auth/unauthorized-domain': 'This website’s address isn’t authorised. Add it under Authentication → Settings → Authorized domains.',
  'auth/invalid-email': 'That email address doesn’t look right.',
  'auth/missing-password': 'Enter your password.',
  'auth/weak-password': 'Choose a password with at least 6 characters.',
  'auth/email-already-in-use': 'There’s already an account with that email. Use “I have an account” instead.',
  'auth/invalid-credential': 'Email or password is wrong.',
  'auth/wrong-password': 'Email or password is wrong.',
  'auth/user-not-found': 'Email or password is wrong.',
  'auth/too-many-requests': 'Too many attempts. Wait a few minutes and try again.',
  'auth/network-request-failed': 'No internet connection. Check your network and try again.',
};
export const authMessage = (e) => MESSAGES[e && e.code] || 'Couldn’t sign in. Please try again.';

const GOOGLE_G = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 48 48" width="18" height="18" aria-hidden="true">'
  + '<path fill="#EA4335" d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z"/>'
  + '<path fill="#4285F4" d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65z"/>'
  + '<path fill="#FBBC05" d="M10.53 28.59c-.48-1.45-.76-2.99-.76-4.59s.27-3.14.76-4.59l-7.98-6.19C.92 16.46 0 20.12 0 24c0 3.88.92 7.54 2.56 10.78l7.97-6.19z"/>'
  + '<path fill="#34A853" d="M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.15 1.45-4.92 2.3-8.16 2.3-6.26 0-11.57-4.22-13.47-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48z"/></svg>';

const RESEND_WAIT_S = 60; // Firebase throttles repeated emails, so we space them out
const SENT_KEY = 'tatshan.verifySentAt';
const POLL_MS = 4000;

const lastSent = () => { try { return Number(localStorage.getItem(SENT_KEY)) || 0; } catch { return 0; } };
const markSent = () => { try { localStorage.setItem(SENT_KEY, String(Date.now())); } catch { /* ignore */ } };

/**
 * "Check your inbox" screen. Polls Firebase every few seconds (and whenever the tab comes back into view),
 * so it continues by itself when the link was clicked in another tab or on another device.
 *   onVerified(account)  runs once, after the account is verified and its token refreshed
 *   onCancel()           runs after "Use a different email" signed the person out
 */
export function verifyPanel(backend, { email, mailSent = true, onVerified, onCancel } = {}) {
  const address = email || (backend.accounts.current().email) || 'your email';
  const status = h('p', { class: 'verify-status' }, spinner(), h('span', {}, 'Waiting for you to open the link…'));
  const error = h('p', { class: 'error', role: 'alert' });
  const note = h('p', { class: 'hint' });
  const resend = button('Resend verification email', { kind: 'secondary', cls: 'block', ic: 'mail' });
  const label = resend.querySelector('span');
  const other = h('button', { class: 'linkish', type: 'button' }, 'Use a different email');

  let stopped = false; let wasAttached = false; let busy = false; let cooldownTimer = null;

  const stop = () => {
    stopped = true;
    clearInterval(pollTimer); clearInterval(cooldownTimer);
    document.removeEventListener('visibilitychange', onVisible);
    window.removeEventListener('focus', check);
  };

  async function check() {
    if (stopped || busy) return;
    if (!el.isConnected) { if (wasAttached) stop(); return; } // the screen was replaced: stop polling
    wasAttached = true;
    busy = true;
    try {
      if (await backend.accounts.checkVerified()) {
        stop();
        status.replaceChildren(h('span', { class: 'tick' }, icon('check', 18)), h('span', {}, 'Email verified. Taking you to Tatshan Share…'));
        resend.hidden = true; other.hidden = true; error.textContent = ''; note.textContent = '';
        setTimeout(() => onVerified && onVerified(backend.accounts.current()), 700);
      }
    } catch (e) { console.warn('verification check failed', e); } finally { busy = false; }
  }
  const onVisible = () => { if (document.visibilityState === 'visible') check(); };

  function updateCooldown() {
    const left = Math.ceil(RESEND_WAIT_S - (Date.now() - lastSent()) / 1000);
    resend.disabled = left > 0;
    label.textContent = left > 0 ? `Resend in ${left}s` : 'Resend verification email';
    if (left <= 0) { clearInterval(cooldownTimer); cooldownTimer = null; }
  }
  function startCooldown() {
    clearInterval(cooldownTimer);
    updateCooldown();
    if (resend.disabled) cooldownTimer = setInterval(updateCooldown, 1000);
  }

  resend.addEventListener('click', async () => {
    error.textContent = ''; note.textContent = '';
    resend.disabled = true;
    try {
      await backend.accounts.resendVerification();
      markSent();
      note.textContent = `Sent again to ${address}. Check your spam folder too.`;
    } catch (e) {
      console.error(e);
      error.textContent = e && e.code === 'auth/too-many-requests' ? 'Too many emails sent. Wait a few minutes and try again.' : 'Couldn’t send the email. Check your connection and try again.';
    }
    startCooldown();
  });
  other.addEventListener('click', async () => {
    stop();
    try { await backend.accounts.signOut(); } catch (e) { console.error(e); }
    if (onCancel) onCancel(); else location.reload();
  });

  if (mailSent) { if (!lastSent() || Date.now() - lastSent() > RESEND_WAIT_S * 1000) markSent(); } else error.textContent = 'We couldn’t send the email just now. Tap “Resend” below.';

  const el = h('div', { class: 'stack verify' },
    h('span', { class: 'bubble' }, icon('mail', 22)),
    h('h2', { class: 'verify-title' }, 'Check your inbox'),
    h('p', { class: 'muted' }, 'We sent a verification link to ', h('strong', {}, address), '. Open it on any device. This page continues by itself once you do.'),
    status, error, note,
    resend,
    h('p', { class: 'hint' }, 'Can’t find it? Look in spam or promotions.'),
    h('div', { class: 'auth-links' }, other));

  const pollTimer = setInterval(check, POLL_MS);
  document.addEventListener('visibilitychange', onVisible);
  window.addEventListener('focus', check);
  setTimeout(check, 1200);
  startCooldown();
  return el;
}

/**
 * Sign-in / sign-up panel. `onDone(account)` runs after a successful, verified sign-in.
 * After an email sign-up (or an email sign-in that is still unverified) the "Check your inbox" screen
 * takes over, and once verified: `afterVerify: 'home'` (default) moves to the Tatshan homepage,
 * `'stay'` just calls onDone so the page the panel lives on can carry on.
 */
export function authPanel(backend, { onDone, intro, afterVerify = 'home' } = {}) {
  const email = h('input', {
    class: 'input', id: 'auth-email', type: 'email', inputmode: 'email', autocomplete: 'email', autocapitalize: 'none',
    autocorrect: 'off', spellcheck: 'false', placeholder: 'you@example.com', 'aria-label': 'Email',
  });
  const pass = h('input', { class: 'input', id: 'auth-pass', type: 'password', autocomplete: 'current-password', placeholder: 'Password (6+ characters)', 'aria-label': 'Password' });
  const pass2 = h('input', { class: 'input', id: 'auth-pass2', type: 'password', autocomplete: 'new-password', placeholder: 'Type the password again', 'aria-label': 'Confirm password' });
  const confirmRow = h('div', { class: 'stack', hidden: true }, h('label', { class: 'label', for: 'auth-pass2' }, 'Confirm password'), pass2);
  const error = h('p', { class: 'error', role: 'alert' });
  const note = h('p', { class: 'hint' });
  let mode = 'in'; // 'in' = I have an account, 'up' = create one

  const run = async (fn) => {
    error.textContent = ''; note.textContent = '';
    const all = root.querySelectorAll('button'); all.forEach((b) => { b.disabled = true; });
    try { finish(await fn()); } catch (e) {
      console.error(e);
      error.textContent = authMessage(e);
      all.forEach((b) => { b.disabled = false; });
    }
  };

  // Google and already-verified accounts are done. Email accounts must open the link in their inbox first.
  function finish(acct) {
    if (acct && !acct.anonymous && !acct.verified) {
      root.replaceChildren(verifyPanel(backend, {
        email: acct.email, mailSent: acct.mailSent,
        onVerified: (a) => { if (afterVerify === 'home') { location.assign('/'); } else if (onDone) onDone(a); },
      }));
      return;
    }
    if (onDone) onDone(acct);
  }

  const googleBtn = button('Continue with Google', { kind: 'secondary', cls: 'block google', onClick: () => run(() => backend.accounts.google()) });
  googleBtn.prepend(svgFromString(GOOGLE_G));
  const badge = h('span', { class: 'google-badge' }, 'Fastest');
  const googleHint = h('p', { class: 'hint google-hint' }, 'One tap. No password and no email check needed.');
  googleBtn.append(badge);

  const submit = button('Sign in', { kind: 'primary', cls: 'block', onClick: () => {
    const e = email.value.trim(); const p = pass.value;
    if (!e || !p) { error.textContent = 'Enter your email and password.'; return; }
    if (mode === 'up') {
      if (p.length < 6) { error.textContent = MESSAGES['auth/weak-password']; return; }
      if (p !== pass2.value) { error.textContent = 'The two passwords don’t match.'; pass2.focus(); return; }
    }
    run(() => (mode === 'up' ? backend.accounts.signUpEmail(e, p) : backend.accounts.signInEmail(e, p)));
  } });
  const toggle = h('button', { class: 'linkish', type: 'button', onClick: () => setMode(mode === 'in' ? 'up' : 'in') });
  const forgot = h('button', { class: 'linkish', type: 'button', onClick: async () => {
    error.textContent = ''; note.textContent = '';
    if (!email.value.trim()) { error.textContent = 'Type your email above first.'; return; }
    try { await backend.accounts.resetPassword(email.value.trim()); note.textContent = 'If that email has an account, a reset link is on its way.'; } catch (e) { error.textContent = authMessage(e); }
  } }, 'Forgot password?');

  function setMode(m) {
    mode = m;
    submit.querySelector('span').textContent = m === 'up' ? 'Create account' : 'Sign in';
    toggle.textContent = m === 'up' ? 'I have an account' : 'New here? Create an account';
    pass.autocomplete = m === 'up' ? 'new-password' : 'current-password';
    confirmRow.hidden = m !== 'up';           // the confirm field exists on registration only
    forgot.hidden = m === 'up';
    googleBtn.classList.toggle('featured', m === 'up');
    badge.hidden = m !== 'up';
    googleHint.hidden = m !== 'up';
    if (m !== 'up') pass2.value = '';
    error.textContent = '';
  }

  const root = h('div', { class: 'stack auth' },
    intro && h('p', { class: 'muted' }, intro),
    googleBtn, googleHint,
    h('div', { class: 'or' }, h('span', {}, 'or use email')),
    h('label', { class: 'label', for: 'auth-email' }, 'Email'), email,
    h('label', { class: 'label', for: 'auth-pass' }, 'Password'), pass,
    confirmRow,
    submit, error, note,
    h('div', { class: 'auth-links' }, toggle, forgot));
  const enter = (e) => { if (e.key === 'Enter') submit.click(); };
  pass.addEventListener('keydown', enter);
  pass2.addEventListener('keydown', enter);
  setMode('in');
  return root;
}
