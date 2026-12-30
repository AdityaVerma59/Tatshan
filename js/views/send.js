import { feedback } from '../feedback.js';
import { progressRing, h, icon, button, pigeonImg, openSheet, toast, spinner } from '../ui.js';
import { openPreview } from '../print.js';
import { authPanel } from '../auth-ui.js';
import { SETTINGS } from '../config.js';
import { normalizeCode, isValidCode, codeFromScan, fmtSize, extLabel, keepAwake, ensureVisible } from '../util.js';

const MAX_BYTES = SETTINGS.MAX_FILE_MB * 1024 * 1024;

// ───────────── step 1: scan the receiver's QR or type their code ─────────────
// Same first step for a person and for a print shop. Both then land on the page below
// (#/send/CODE): your name, your files, Send. A QR scan or a shared link skips straight to that page.
export function enterCodeView(root, { go }) {
  document.title = 'Send files · Tatshan Share';
  const canScan = 'BarcodeDetector' in window && navigator.mediaDevices && navigator.mediaDevices.getUserMedia;

  const codeInput = h('input', {
    class: 'input code-input', type: 'text', inputmode: 'text', autocomplete: 'off',
    autocapitalize: 'characters', autocorrect: 'off', spellcheck: 'false', maxlength: '9',
    placeholder: 'e.g. 7KQ 3XM', 'aria-label': 'Receiver code',
  });
  const codeError = h('p', { class: 'error', role: 'alert' });

  const open = (code) => go(`/send/${code}`);
  const submitCode = () => {
    const code = normalizeCode(codeInput.value);
    if (!isValidCode(code)) { codeError.textContent = "That doesn't look right. Codes are 6 to 8 letters and numbers."; codeInput.focus(); return; }
    open(code);
  };
  codeInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') submitCode(); });
  codeInput.addEventListener('input', () => { codeError.textContent = ''; });

  root.replaceChildren(
    h('a', { class: 'back', href: '/' }, icon('back', 18), 'Back'),
    h('h1', { class: 'page-title' }, 'Send files'),
    h('p', { class: 'lead small' }, "Scan the receiver's QR code or type their code. Next you add your name and choose your files."),
    h('div', { class: 'card stack' },
      canScan && button('Scan their QR code', { kind: 'primary', ic: 'camera', cls: 'block', onClick: () => scanner(open) }),
      canScan && h('div', { class: 'or' }, h('span', {}, 'or')),
      h('label', { class: 'label', for: 'code-entry' }, 'Type the code shown on their screen'),
      h('div', { class: 'row-gap' }, codeInput, button('Continue', { kind: canScan ? 'secondary' : 'primary', onClick: submitCode })),
      codeError,
      !canScan && h('p', { class: 'hint' }, "Tip: open your phone's camera app and point it at their QR code.")),
    h('p', { class: 'hint center' }, 'Your files go only to the person who owns that code.'));
  codeInput.id = 'code-entry';

  // On a phone, don't pop the keyboard over the Scan button.
  if (!(window.matchMedia && matchMedia('(pointer: coarse)').matches)) setTimeout(() => codeInput.focus(), 50);
  return () => {};
}

export function scanner(onCode) {
  const video = h('video', { class: 'scan-video', playsinline: true, muted: true, autoplay: true });
  const msg = h('p', { class: 'hint center' }, 'Point your camera at the QR code.');
  let stream; let alive = true;
  const sheet = openSheet({
    title: 'Scan QR code',
    body: h('div', { class: 'scan' }, h('div', { class: 'scan-frame' }, video, h('span', { class: 'scan-corners' })), msg),
    onClose: () => { alive = false; if (stream) stream.getTracks().forEach((t) => t.stop()); },
  });
  (async () => {
    try {
      stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' }, audio: false });
      video.srcObject = stream;
      await video.play();
      const detector = new window.BarcodeDetector({ formats: ['qr_code'] });
      const tick = async () => {
        if (!alive) return;
        try {
          const found = await detector.detect(video);
          for (const f of found) {
            const code = codeFromScan(f.rawValue);
            if (code) { sheet.close(); onCode(code); return; }
          }
        } catch { /* frame not ready */ }
        setTimeout(tick, 200);
      };
      tick();
    } catch {
      msg.textContent = "Camera isn't available. You can type the code instead.";
    }
  })();
}

function showSent(item, tid, sentFiles, box, receiverName, backend, { track, onMore, important }) {
  const count = sentFiles.length;
  const who = receiverName === 'a Tatshan Share inbox' ? 'the receiver' : receiverName;
  const pigeon = pigeonImg('sent-pigeon');
  const title = h('h2', { class: 'sent-title' }, 'On its way…');
  const text = h('p', { class: 'muted' }, `Waiting for ${who} to pick up your ${count === 1 ? 'file' : `${count} files`}.`);
  const note = h('p', { class: 'hint sent-note' }, `If it isn't picked up, it disappears on its own after ${SETTINGS.EXPIRY_HOURS} hours.`);
  const chips = h('ul', { class: 'sent-files', hidden: true });
  const ask = h('div', { class: 'perm-ask', hidden: true });
  const again = button('Send more files', { kind: 'secondary', cls: 'again', onClick: () => { item.classList.add('compact'); onMore(); } });
  const done = h('div', { class: 'sent-actions' }, again);
  const look = button(count === 1 ? 'Preview what I sent' : `Preview what I sent (${count})`, { kind: 'ghost', ic: 'eye', cls: 'look',
    onClick: () => openPreview({ files: sentFiles.map((f) => ({ name: f.name, size: f.size, type: f.type, blob: f })) }) });
  const del = button('Delete from shop', { kind: 'danger', ic: 'trash', cls: 'del', onClick: () => {
    const sheet = openSheet({ title: 'Delete from the shop?', body: h('div', { class: 'actions-sheet' },
      h('p', { class: 'muted' }, 'This removes everything you sent in this batch from the shop and from Tatshan Share, so they can no longer open it. You can’t undo this.'),
      h('div', { class: 'action-pair' }, button('Keep', { onClick: () => sheet.close() }),
        button('Delete', { kind: 'danger', ic: 'trash', onClick: async () => {
          sheet.close();
          try { await backend.senderDelete(box.id, tid, sentFiles); toast('Deleted from the shop.'); } catch (e) { console.error(e); toast('Couldn’t delete. Try again.', { kind: 'error' }); }
        } }))) });
  } });
  del.hidden = true;
  item.replaceChildren(h('div', { class: 'sent center' }, pigeon, title, text, chips, ask, note, h('div', { class: 'row-gap center' }, look), del, done));

  const finish = (heading, msg, ok) => {
    title.replaceChildren(...(ok ? [h('span', { class: 'tick' }, icon('check', 20))] : []), heading);
    text.textContent = msg; note.hidden = true;
  };
  if (box.kind !== 'shop') {
    // A person's inbox: delivered means picked up and already deleted.
    track(backend.watchDelivery(box.id, tid, () => {
      pigeon.classList.add('fly-away');
      finish('Delivered', "They have it now, and it's already deleted from Tatshan.", true);
      toast('Delivered');
    }));
    return;
  }
  // A print shop: the shop's copy is kept (for printing) until downloaded or 6 hours pass, and you can see what happened to it.
  let last = null;
  const render = (st) => {
    last = st;
    if (!st || !st.exists) {
      const expired = st && st.expired;
      pigeon.classList.add('fly-away'); chips.hidden = true; ask.hidden = true; del.hidden = true;
      finish(expired ? 'Expired' : 'Deleted', expired ? `This was deleted automatically after ${SETTINGS.EXPIRY_HOURS} hours.` : 'These files are gone from the shop and from Tatshan Share.', false);
      return;
    }
    const fs = st.fs || {};
    const expiresAt = st.createdAt ? st.createdAt + SETTINGS.EXPIRY_HOURS * 3600 * 1000 : 0;
    if (expiresAt && expiresAt <= Date.now()) { render({ exists: false, expired: true }); return; }
    chips.hidden = false;
    chips.replaceChildren(...sentFiles.map((f, i) => {
      const r = fs[i] || fs[String(i)] || {};
      const tags = [];
      if (r.printedAt) tags.push(h('span', { class: 'tag ok' }, icon('print', 12), 'Printed'));
      if (r.downloadedAt) tags.push(h('span', { class: 'tag' }, icon('download', 12), 'Downloaded'));
      if (!r.downloadedAt) tags.push(h('span', { class: 'tag soft' }, 'Not downloaded yet'));
      return h('li', { class: 'sent-file' }, h('span', { class: 'chip' }, extLabel(f.name)), h('span', { class: 'file-name' }, f.name), h('span', { class: 'tags' }, ...tags));
    }));
    const all = sentFiles.every((f, i) => (fs[i] || fs[String(i)] || {}).downloadedAt);
    const anyPrinted = sentFiles.some((f, i) => (fs[i] || fs[String(i)] || {}).printedAt);
    ask.hidden = true;
    if (important && st.access === 'requested') {
      ask.hidden = false;
      ask.replaceChildren(
        h('p', { class: 'perm-text' }, icon('shield', 16), ` ${box.name} wants to open your important document.`),
        h('div', { class: 'action-pair' },
          button('Deny', { onClick: () => backend.respondAccess(box.id, tid, false).catch(() => toast('Try again.', { kind: 'error' })) }),
          button('Allow', { kind: 'primary', ic: 'check', onClick: () => backend.respondAccess(box.id, tid, true).catch(() => toast('Try again.', { kind: 'error' })) })));
      title.textContent = 'Permission needed'; text.textContent = 'Tap Allow so the shop can print it. Tap Deny to keep it private.';
    } else if (important && st.access === 'denied') { title.textContent = 'Not allowed'; text.textContent = 'You denied access. The shop can’t open it.'; }
    else if (important && st.access !== 'allowed') { title.textContent = 'Locked'; text.textContent = `Important document: ${box.name} must ask for your OK before opening it.`; }
    else if (all) { pigeon.classList.add('fly-away'); finish('Downloaded', 'The shop downloaded everything. Their copy has been deleted.', true); }
    else if (st.pickedAt || anyPrinted) { title.textContent = anyPrinted ? 'Printed' : 'Received'; text.textContent = anyPrinted ? 'The shop printed it. If it’s not downloaded, you can delete it now.' : `${box.name} has your files. They can still be deleted below until downloaded.`; }
    else { title.textContent = 'On its way…'; text.textContent = `Waiting for ${box.name} to pick up your ${count === 1 ? 'file' : `${count} files`}.`; }
    del.hidden = all;
  };
  const timer = setInterval(() => { if (last && last.exists) render(last); }, 60000); // notice the 6-hour expiry
  track(() => clearInterval(timer));
  track(backend.watchStatus(box.id, tid, render));
}

// ───────────── step 2: your name, your files, Send (#/send/CODE) ─────────────
// Reached by typing or scanning the code, by a QR code, or by a shared link. Identical for a
// person's inbox and for a print shop.
export async function compose(root, { backend, params, go }) {
  const boxId = normalizeCode(params[0]);
  document.title = 'Send files · Tatshan Share';
  root.replaceChildren(h('div', { class: 'center pad' }, spinner()));

  let box;
  try { box = await backend.getBox(boxId); } catch { box = null; }
  if (!box) {
    root.replaceChildren(
      h('a', { class: 'back', href: '/send' }, icon('back', 18), 'Back'),
      h('div', { class: 'card notice' },
        h('h1', { class: 'page-title small' }, "We couldn't find that code"),
        h('p', { class: 'muted' }, "It may have been typed wrong, or the receiver's inbox has expired. Ask them to show a fresh QR code."),
        button('Try another code', { kind: 'primary', onClick: () => go('/send') })));
    return () => {};
  }

  const receiverName = box.kind === 'shop' ? box.name : 'a Tatshan Share inbox';
  let files = [];
  const unwatchers = [];
  let important = false;
  let sending = false;

  const nameInput = h('input', { class: 'input', id: 'sender-name', type: 'text', maxlength: '40', autocomplete: 'name', placeholder: 'e.g. Aditi Sharma' });
  try { nameInput.value = localStorage.getItem('tatshan.name') || ''; } catch { /* private mode */ }

  const picker = h('input', { type: 'file', multiple: true, hidden: true });
  const list = h('ul', { class: 'file-list' });
  const summary = h('p', { class: 'hint' });
  const error = h('p', { class: 'error', role: 'alert' });
  const sendBtn = button('Send', { kind: 'primary', ic: 'send', cls: 'block', disabled: true, onClick: () => startSend() });
  const drop = h('label', { class: 'drop' },
    h('span', { class: 'bubble' }, icon('plus', 22)),
    h('span', { class: 'drop-title' }, 'Choose files'),
    h('span', { class: 'muted' }, `or drop them here · up to ${SETTINGS.MAX_FILES_PER_SEND} files, ${SETTINGS.MAX_FILE_MB} MB each`),
    picker);

  const card = h('div', { class: 'card stack' });
  const sentList = h('div', { class: 'sent-list' });
  const body = h('div', {});
  const impBox = h('input', { type: 'checkbox', id: 'important', onChange: () => { important = impBox.checked; } });
  const impRow = h('label', { class: 'important-row', for: 'important' }, impBox,
    h('span', {}, h('strong', {}, 'This is an important document'), h('span', { class: 'muted' }, ' The shop can only open it after you tap Allow on your phone.')));

  // Optional sign-in for direct URL senders too
  const authSection = h('div', { class: 'auth-optional' });
  function renderAuth() {
    if (!backend.accounts) return;
    const current = backend.accounts.current();
    if (current && !current.anonymous) {
      authSection.replaceChildren(
        h('div', { class: 'signed-in-row' },
          h('span', { class: 'muted small' }, icon('user', 14), ` Sending as ${current.email || current.name || 'you'}`),
          h('button', { class: 'linkish small', type: 'button', onClick: async () => { await backend.accounts.signOut(); renderAuth(); } }, 'Sign out')));
    } else {
      const panel = h('div', { hidden: true });
      const toggleBtn = h('button', { class: 'linkish small', type: 'button', onClick: () => {
        panel.hidden = !panel.hidden;
        toggleBtn.textContent = panel.hidden ? 'Sign in (optional)' : 'Hide';
      } }, 'Sign in (optional)');
      panel.append(authPanel(backend, { intro: 'Optional. Your name appears next to your files either way.', onDone: () => renderAuth() }));
      authSection.replaceChildren(h('div', { class: 'auth-optional-wrap' }, h('p', { class: 'hint tight' }, icon('user', 14), ' ', toggleBtn), panel));
    }
  }
  renderAuth();

  root.replaceChildren(
    h('a', { class: 'back', href: '/send' }, icon('back', 18), 'Back'),
    h('h1', { class: 'page-title' }, 'Send files'),
    h('p', { class: 'to-line' }, h('span', { class: 'bubble xs' }, icon(box.kind === 'shop' ? 'store' : 'user', 16)), 'Sending to ', h('strong', {}, receiverName)),
    body, authSection);

  function refresh() {
    list.replaceChildren(...files.map((f, i) => h('li', { class: 'file-item' },
      h('span', { class: 'chip' }, extLabel(f.name)),
      h('span', { class: 'file-name' }, f.name),
      h('span', { class: 'muted nowrap' }, fmtSize(f.size)),
      h('button', { class: 'icon-btn small', type: 'button', title: 'Preview', onClick: () => openPreview({ files: files.map((x) => ({ name: x.name, size: x.size, type: x.type, blob: x })) }, i) }, icon('eye', 18)),
      h('button', { class: 'icon-btn small', type: 'button', 'aria-label': `Remove ${f.name}`, onClick: () => { files.splice(i, 1); refresh(); } }, icon('x', 16)))));
    const total = files.reduce((n, f) => n + f.size, 0);
    summary.textContent = files.length ? `${files.length} file${files.length > 1 ? 's' : ''} · ${fmtSize(total)}` : '';
    sendBtn.disabled = !files.length || !nameInput.value.trim() || sending;
  }

  function addFiles(incoming) {
    error.textContent = '';
    const problems = [];
    for (const f of incoming) {
      if (files.length >= SETTINGS.MAX_FILES_PER_SEND) { problems.push(`Only ${SETTINGS.MAX_FILES_PER_SEND} files at a time.`); break; }
      if (f.size === 0) { problems.push(`"${f.name}" is empty.`); continue; }
      if (f.size > MAX_BYTES) { problems.push(`"${f.name}" is over ${SETTINGS.MAX_FILE_MB} MB.`); continue; }
      files.push(f);
    }
    error.textContent = [...new Set(problems)].join(' ');
    refresh();
    if (problems.length) ensureVisible(error);
  }

  picker.addEventListener('change', () => { addFiles([...picker.files]); picker.value = ''; });
  ['dragenter', 'dragover'].forEach((ev) => drop.addEventListener(ev, (e) => { e.preventDefault(); drop.classList.add('over'); }));
  ['dragleave', 'drop'].forEach((ev) => drop.addEventListener(ev, (e) => { e.preventDefault(); drop.classList.remove('over'); }));
  drop.addEventListener('drop', (e) => addFiles([...e.dataTransfer.files]));
  nameInput.addEventListener('input', refresh);

  function showForm() {
    sending = false; files = []; important = false; impBox.checked = false;
    card.replaceChildren(...[
      h('label', { class: 'label', for: 'sender-name' }, 'Your name'),
      nameInput,
      h('p', { class: 'hint tight' }, box.kind === 'shop' ? 'The shop sees this next to your files.' : 'The receiver sees this next to your files.'),
      drop, list, summary, error, box.kind === 'shop' && impRow, sendBtn,
      box.kind === 'shop' && h('p', { class: 'hint' }, 'Tip: PDFs and images print exactly as you see them. Word and PowerPoint files open in the shop\'s own apps.')
    ].filter(Boolean));
    body.replaceChildren(card, sentList);
    refresh();
  }

  async function startSend() {
    if (sending) return;
    const name = nameInput.value.trim();
    if (!name || !files.length) return;
    sending = true;
    try { localStorage.setItem('tatshan.name', name); } catch { /* ignore */ }
    const release = await keepAwake(); // phones pause uploads when the screen locks
    const ring = progressRing();
    const phase = h('p', { class: 'muted progress-phase' }, 'Getting ready…');
    card.replaceChildren(
      h('div', { class: 'progress-block' },
        ring.el,
        h('p', { class: 'progress-title' }, 'Sending…'),
        phase));
    ensureVisible(card);
    try {
      const sentFiles = files.slice();
      const tid = await backend.send({
        boxId, boxKind: box.kind, senderName: name, files, important: important && box.kind === 'shop',
        onProgress: (p) => {
          ring.set(p);
          phase.textContent = p >= 1 ? 'Finishing up…' : `Uploading ${files.length} file${files.length > 1 ? 's' : ''}…`;
        },
      });
      feedback('success');
      const wasImportant = important && box.kind === 'shop';
      const item = h('div', { class: 'card stack sent-item' });
      // The finished card becomes the first line of a list under the form, so you can keep sending to the same receiver.
      sentList.prepend(item);
      card.replaceChildren(); card.hidden = true;
      showSent(item, tid, sentFiles, box, receiverName, backend, {
        track: (u) => unwatchers.push(u), important: wasImportant,
        onMore: () => { card.hidden = false; showForm(); ensureVisible(card); },
      });
      ensureVisible(item);
    } catch (e) {
      console.error(e);
      sending = false; showForm();
      error.textContent = "Couldn't send. Check your connection and try again.";
      ensureVisible(error);
      feedback('error');
    } finally { release(); }
  }

  showForm();
  return () => { unwatchers.forEach((u) => { try { u(); } catch { /* already gone */ } }); };
}
