// Preview and print for files held on the shop's device.
// PDFs, images and plain text preview and print right in the browser.
// Other formats (Word, Excel, PowerPoint…) can't be rendered by a browser without
// extra libraries, so they're handed to the device's own app instead.
import { h, icon, toast, spinner } from './ui.js';
import { extOf, extLabel, fmtSize, saveBlob } from './util.js';

const IMAGE_EXT = /^(png|jpe?g|gif|webp|bmp|svg|avif)$/;
const TEXT_EXT = /^(txt|csv|tsv|log|md|json|xml|html?)$/;

export function kindOf(file) {
  const ext = extOf(file.name);
  const type = (file.type || '').toLowerCase();
  if (type === 'application/pdf' || ext === 'pdf') return 'pdf';
  if ((type.startsWith('image/') && !/tiff|heic|heif/.test(type)) || IMAGE_EXT.test(ext)) return 'image';
  if (type.startsWith('text/') || TEXT_EXT.test(ext)) return 'text';
  if (type.startsWith('video/')) return 'video';
  if (type.startsWith('audio/')) return 'audio';
  return 'other';
}
export const canPrintInBrowser = (file) => ['pdf', 'image', 'text'].includes(kindOf(file));

// ───────────── preview ─────────────
// `entry.files[i]` may carry a ready `blob`, or a `load()` that fetches one on demand (receiver side,
// where files are still in the cloud). Every file in the entry can be reached: arrows, keyboard,
// or the file tabs along the bottom.
export function openPreview(entry, start = 0, { onOpen, print = false, download = true, onPrinted, onDownloaded } = {}) {
  let idx = start;
  let url = null;
  let ticket = 0;
  const files = entry.files;

  const title = h('div', { class: 'pv-title' });
  const counter = h('span', { class: 'pv-count' });
  const body = h('div', { class: 'pv-body' });
  const prev = h('button', { class: 'icon-btn', 'aria-label': 'Previous file', onClick: () => go(-1) }, icon('prev'));
  const next = h('button', { class: 'icon-btn', 'aria-label': 'Next file', onClick: () => go(1) }, icon('next'));
  const blobOf = async (f) => f.blob || (f.blob = await f.load());
  const tool = (label, ic, cls, fn) => h('button', { class: `btn slim pv-tool ${cls}`, type: 'button', 'aria-label': label, title: label, onClick: fn }, icon(ic, 17), h('span', { class: 'pv-tool-text' }, label));
  const downloadBtn = download ? tool('Download', 'download', 'secondary', async () => {
    const f = files[idx];
    if (f.gone) return;
    try { saveBlob(await blobOf(f), f.name); if (onDownloaded) await onDownloaded(idx); show(); } catch (e) { console.error(e); toast('Couldn’t download that file.', { kind: 'error' }); }
  }) : null;
  const printBtn = print ? tool('Print', 'print', 'primary', async () => {
    const f = files[idx];
    if (f.gone) return;
    try { const printed = await printFile({ ...f, blob: await blobOf(f) }); if (onDownloaded && !printed) { await onDownloaded(idx); show(); } else if (onPrinted && printed) { await onPrinted(idx); show(); } } catch (e) { console.error(e); toast('Couldn’t print that file.', { kind: 'error' }); }
  }) : null;
  const closeBtn = h('button', { class: 'icon-btn', 'aria-label': 'Close preview', onClick: close }, icon('x'));
  const tabs = files.length > 1
    ? h('div', { class: 'pv-tabs', role: 'tablist' }, files.map((f, i) => h('button', {
      class: 'pv-tab', role: 'tab', type: 'button', title: f.name, onClick: () => { idx = i; show(); },
    }, h('span', { class: 'chip' }, extLabel(f.name)), h('span', { class: 'pv-tab-name' }, f.name))))
    : null;
  const overlay = h('div', { class: 'viewer', role: 'dialog', 'aria-modal': 'true', 'aria-label': 'File preview' },
    h('div', { class: 'pv-bar' },
      h('div', { class: 'pv-name' }, title, counter),
      files.length > 1 && h('div', { class: 'pv-nav' }, prev, next),
      (printBtn || downloadBtn) && h('div', { class: 'pv-tools' }, printBtn, downloadBtn),
      closeBtn),
    body, tabs);

  function onKey(e) {
    if (e.key === 'Escape') close();
    else if (e.key === 'ArrowLeft') go(-1);
    else if (e.key === 'ArrowRight') go(1);
  }
  function close() {
    ticket++;
    document.removeEventListener('keydown', onKey);
    if (url) URL.revokeObjectURL(url);
    overlay.remove();
    document.documentElement.classList.remove('lock');
  }
  function go(d) {
    if (files.length < 2) return;
    idx = (idx + d + files.length) % files.length;
    show();
  }
  async function show() {
    const mine = ++ticket;
    const f = files[idx];
    if (url) { URL.revokeObjectURL(url); url = null; }
    title.textContent = f.name;
    counter.textContent = files.length > 1 ? `${idx + 1} of ${files.length} · ${fmtSize(f.size)}` : fmtSize(f.size);
    if (tabs) [...tabs.children].forEach((t, i) => { t.classList.toggle('on', i === idx); t.setAttribute('aria-selected', String(i === idx)); if (i === idx) t.scrollIntoView({ block: 'nearest', inline: 'center' }); });
    if (f.gone) {
      body.replaceChildren(h('div', { class: 'pv-other' }, h('div', { class: 'pv-other-icon' }, icon('shield', 36)),
        h('p', { class: 'pv-other-name' }, f.name), h('p', { class: 'muted' }, 'This file was downloaded and has been removed from Tatshan Share, as promised to the sender.')));
      return;
    }
    body.replaceChildren(h('div', { class: 'center pad' }, spinner()));
    let blob;
    try {
      blob = f.blob || (f.blob = await f.load());
    } catch (e) {
      console.error(e);
      if (mine === ticket) body.replaceChildren(h('div', { class: 'pv-other' }, h('p', { class: 'muted' }, 'Couldn’t load this file. Check your connection and try again.'), h('button', { class: 'btn secondary', onClick: show }, h('span', {}, 'Try again'))));
      return;
    }
    if (mine !== ticket) return;
    url = URL.createObjectURL(blob);
    body.replaceChildren();
    const k = kindOf(f);
    if (k === 'pdf') {
      body.append(
        h('iframe', { class: 'pv-frame', src: url, title: f.name }),
        h('a', { class: 'pv-fallback', href: url, target: '_blank', rel: 'noopener' }, 'Not showing? Open in a new tab'));
    } else if (k === 'image') {
      body.append(h('img', { class: 'pv-img', src: url, alt: f.name }));
    } else if (k === 'text') {
      const text = await blob.slice(0, 300000).text();
      if (mine !== ticket) return;
      body.append(h('pre', { class: 'pv-text' }, text + (blob.size > 300000 ? '\n\n… (preview shortened)' : '')));
    } else if (k === 'video') {
      body.append(h('video', { class: 'pv-media', src: url, controls: true }));
    } else if (k === 'audio') {
      body.append(h('audio', { class: 'pv-media', src: url, controls: true }));
    } else {
      body.append(h('div', { class: 'pv-other' },
        h('div', { class: 'pv-other-icon' }, icon('file', 36)),
        h('p', { class: 'pv-other-name' }, f.name),
        h('p', { class: 'muted' }, `${(extOf(f.name) || 'This').toUpperCase()} files can't be previewed in the browser.`),
        h('p', { class: 'muted' }, 'Save a copy and open it in your own app (Word, Excel, PowerPoint…).'),
        h('button', { class: 'btn secondary', onClick: async () => { saveBlob(blob, f.name); if (onDownloaded) { await onDownloaded(idx); show(); } } }, icon('download', 18), h('span', {}, 'Save a copy'))));
    }
  }

  document.body.append(overlay);
  document.documentElement.classList.add('lock');
  document.addEventListener('keydown', onKey);
  if (onOpen) onOpen();
  show();
}

// ───────────── print ─────────────
const FRAME_CSS = '@page{margin:10mm}html,body{margin:0;background:#fff}img{display:block;max-width:100%;max-height:275mm;margin:0 auto;object-fit:contain}pre{white-space:pre-wrap;word-break:break-word;font:12px/1.5 ui-monospace,Menlo,Consolas,monospace;color:#000}';

function printOne(file, kind) {
  return new Promise((resolve) => {
    const url = URL.createObjectURL(file.blob);
    const frame = document.createElement('iframe');
    frame.className = 'print-frame';
    frame.setAttribute('aria-hidden', 'true');
    frame.tabIndex = -1;
    let finished = false;
    const finish = () => {
      if (finished) return;
      finished = true;
      setTimeout(() => { frame.remove(); URL.revokeObjectURL(url); }, 1500);
      resolve();
    };
    // Wait for the print dialog to close before resolving. Some browsers print asynchronously, and
    // starting the next file while the first dialog is still open is what used to drop every file but the first.
    const fire = () => {
      const w = frame.contentWindow;
      const done = () => { try { w.removeEventListener('afterprint', done); } catch { /* frame gone */ } setTimeout(finish, 400); };
      try {
        w.addEventListener('afterprint', done);
        w.focus();
        w.print();
      } catch { window.open(url, '_blank', 'noopener'); finish(); return; }
      setTimeout(done, 90000); // if a browser never reports afterprint, don't hang the queue
    };

    if (kind === 'pdf') {
      let fired = false;
      const once = () => { if (!fired) { fired = true; fire(); } };
      frame.onload = () => setTimeout(once, 800); // give the PDF viewer a moment to draw
      setTimeout(once, 5000); // some browsers never report load for PDFs; don't block the queue
      frame.src = url;
    } else if (kind === 'image') {
      frame.srcdoc = `<!doctype html><meta charset="utf-8"><style>${FRAME_CSS}</style><img src="${url}">`;
      frame.onload = () => {
        const im = frame.contentDocument.querySelector('img');
        if (im.complete) fire(); else { im.onload = fire; im.onerror = finish; }
      };
    } else {
      frame.srcdoc = `<!doctype html><meta charset="utf-8"><style>${FRAME_CSS}</style><pre id="t"></pre>`;
      frame.onload = async () => {
        frame.contentDocument.getElementById('t').textContent = await file.blob.text();
        fire();
      };
    }
    document.body.append(frame);
    setTimeout(finish, 180000); // never hang forever
  });
}

// Print one file. Returns true if it went to the print dialog, false if the browser can't print that type.
export async function printFile(f) {
  const kind = kindOf(f);
  if (kind === 'pdf' || kind === 'image' || kind === 'text') { await printOne(f, kind); return true; }
  saveBlob(f.blob, f.name);
  toast(`“${f.name}” can't be printed from the browser. It was saved, so open it in its app and print from there.`);
  return false;
}

// Print every file of a message, one after another. `onStep(i, total, file)` lets the caller show progress.
export async function printEntry(entry, onStep) {
  for (let i = 0; i < entry.files.length; i++) {
    if (onStep) onStep(i, entry.files.length, entry.files[i]);
    await printFile(entry.files[i]);
  }
}
