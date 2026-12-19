// "Copy link" and "Share" for an inbox or shop code. The link opens the send page for that code directly.
import { h, button, toast } from './ui.js';
import { shareUrl, groupCode } from './util.js';

// Clipboard API where it exists; a hidden textarea + execCommand on older iPhones and non-secure pages.
export async function copyText(text) {
  try { await navigator.clipboard.writeText(text); return true; } catch { /* fall back below */ }
  const ta = h('textarea', { readonly: '', 'aria-hidden': 'true', style: { position: 'fixed', top: '0', left: '0', opacity: '0', fontSize: '16px' } });
  ta.value = text;
  document.body.append(ta);
  ta.focus(); ta.select(); ta.setSelectionRange(0, text.length);
  let ok = false;
  try { ok = document.execCommand('copy'); } catch { /* ignore */ }
  ta.remove();
  return ok;
}

export function linkActions(code, { title = 'Tatshan Share' } = {}) {
  const url = shareUrl(code);
  const field = h('input', { class: 'input link-field', type: 'text', readonly: '', value: url, 'aria-label': 'Link to send files here' });
  field.addEventListener('focus', () => field.select());

  const copy = button('Copy link', { kind: 'secondary', ic: 'link', onClick: async () => {
    if (await copyText(url)) toast('Link copied');
    else { field.focus(); field.select(); toast('Press and hold the link to copy it', { kind: 'error' }); }
  } });
  const share = button('Share', { kind: 'secondary', ic: 'share', onClick: async () => {
    try {
      await navigator.share({ title: `Send files to ${title}`, text: `Send files to ${title} on Tatshan Share (code ${groupCode(code)})`, url });
    } catch (e) { if (!e || e.name !== 'AbortError') toast('Couldn’t open sharing. Use Copy link instead.', { kind: 'error' }); }
  } });
  share.hidden = !navigator.share; // browsers without the Web Share API just get Copy link

  return h('div', { class: 'link-actions' }, field, h('div', { class: 'row-gap center' }, copy, share));
}
