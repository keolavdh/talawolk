import { Marked } from '../vendor/marked.esm.js';
import DOMPurify from '../vendor/purify.es.mjs';
import { encrypt, decrypt, decryptWithBundle, sameKey, newKeyBundle, WrongPasswordError, NotAJournalError } from './crypto.js';
import * as od from './onedrive.js';
import { Journal, loadSqlite } from './store.js';
import * as files from './files.js';
import { InkBlock, inkTool, isInkEmpty } from './ink.js';
import { prepareImage, imageUrl, clearImageUrls } from './images.js';
import { icon } from './icons.js';

// ======================================================================
// helpers
// ======================================================================
const $ = (s, el = document) => el.querySelector(s);
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const pad = (n) => String(n).padStart(2, '0');
const dayKey = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const parseDay = (k) => { const [y, m, d] = k.split('-').map(Number); return new Date(y, m - 1, d); };
const addDays = (k, n) => { const d = parseDay(k); d.setDate(d.getDate() + n); return dayKey(d); };
const todayKey = () => dayKey(new Date());
const debounce = (fn, ms) => { let t; const f = (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); }; f.flush = (...a) => { clearTimeout(t); fn(...a); }; f.cancel = () => clearTimeout(t); return f; };
const fmtLong = (k) => parseDay(k).toLocaleDateString(undefined, { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });
const fmtShort = (k) => parseDay(k).toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' });
const fmtTime = (t) => new Date(t).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });

const settings = (() => {
  const defaults = { paper: 'lines', fingerDraws: false, autoLock: 15, tool: 'pen', color: '#1d2433', size: 5 };
  let s = { ...defaults };
  try { s = { ...defaults, ...JSON.parse(localStorage.getItem('talawolk-settings') || '{}') }; } catch { /* ignore */ }
  return {
    get: (k) => s[k],
    set: (k, v) => { s[k] = v; try { localStorage.setItem('talawolk-settings', JSON.stringify(s)); } catch { /* ignore */ } },
  };
})();
Object.assign(inkTool, { tool: settings.get('tool'), color: settings.get('color'), size: settings.get('size'), fingerDraws: settings.get('fingerDraws') });

function toast(msg, ms = 2600) {
  const t = document.createElement('div');
  t.className = 'toast'; t.textContent = msg; t.setAttribute('role', 'status');
  document.body.appendChild(t);
  setTimeout(() => t.remove(), ms);
}

// ---------- modal dialogs (built in; alert/confirm are not used) ----------
const modalEl = $('#modal'), modalCard = $('#modal-card');
let modalResolve = null;
function closeModal(v) {
  modalEl.hidden = true; modalCard.replaceChildren();
  const r = modalResolve; modalResolve = null; if (r) r(v);
}
modalEl.addEventListener('pointerdown', (e) => { if (e.target === modalEl) closeModal(null); });
document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !modalEl.hidden) closeModal(null); });

/** html: trusted markup. actions: [{label, value, kind}] */
function dialog({ title, html = '', actions = [{ label: 'OK', value: true, kind: 'primary' }], onMount }) {
  if (modalResolve) closeModal(null);
  modalCard.innerHTML = `<h2>${esc(title)}</h2>${html}<div class="modal-actions"></div>`;
  const bar = $('.modal-actions', modalCard);
  for (const a of actions) {
    const b = document.createElement('button');
    b.className = `btn ${a.kind || ''}`; b.textContent = a.label;
    b.addEventListener('click', () => closeModal(typeof a.value === 'function' ? a.value() : a.value));
    bar.appendChild(b);
  }
  modalEl.hidden = false;
  return new Promise((res) => {
    modalResolve = res;
    if (onMount) onMount(modalCard, closeModal);
    const f = $('input, select', modalCard) || $('.btn.primary', modalCard);
    if (f) setTimeout(() => f.focus(), 30);
  });
}
const confirmBox = (title, text, okLabel = 'OK', kind = 'primary') =>
  dialog({ title, html: `<p>${esc(text)}</p>`, actions: [{ label: 'Cancel', value: false }, { label: okLabel, value: true, kind }] });

/** Ask for a password; verify(pw) returns a result or throws to show an error. */
function passwordDialog({ title, text, label = 'Password', okLabel = 'OK', verify }) {
  return new Promise((resolve) => {
    dialog({
      title,
      html: `${text ? `<p>${esc(text)}</p>` : ''}<form id="pwf"><div class="field"><label for="pw1">${esc(label)}</label><input id="pw1" type="password" autocomplete="current-password" required></div><p class="error" id="pwerr"></p><div class="modal-actions"><button type="button" class="btn" id="pwc">Cancel</button><button class="btn primary" id="pwok">${esc(okLabel)}</button></div></form>`,
      actions: [],
      onMount(card, close) {
        $('#pwc', card).onclick = () => { close(null); resolve(null); };
        $('#pwf', card).onsubmit = async (e) => {
          e.preventDefault();
          const ok = $('#pwok', card); ok.disabled = true; ok.innerHTML = '<span class="spinner"></span>Checking';
          try {
            const r = await verify($('#pw1', card).value);
            close(r); resolve(r);
          } catch (err) {
            $('#pwerr', card).textContent = err.message; ok.disabled = false; ok.textContent = okLabel;
          }
        };
      },
    }).then((v) => { if (v === null) resolve(null); });
  });
}

// ======================================================================
// state
// ======================================================================
let journal = null;    // Journal (unlocked)
let bundle = null;     // encryption key bundle
let target = null;     // where the file lives
let fileDirty = false; // changes not yet in the file (tablets: need "Save file")
let lastFileSave = 0;
let saveError = null;
let current = todayKey();
let inkBlocks = [];
let currentInk = null;
let calMonth = current.slice(0, 7);

// ======================================================================
// saving
// ======================================================================
let saveChain = Promise.resolve();
let saving = 0;
const fileWritePending = () => saving > 0;
let lastCipher = null;
const scheduleSave = debounce(() => saveNow(), 1200);

function saveNow(force = false) {
  scheduleSave.cancel();
  saveChain = saveChain.then(async () => {
    if (!journal) return;
    saving++;
    try {
    setStatus('saving');
    const changed = force || journal.dirty;
    const plain = journal.export();
    journal.dirty = false;
    const cipher = await encrypt(plain, bundle);
    lastCipher = cipher;
    saveError = null;
    if (files.canSaveInPlace(target)) {
      try {
        await files.writeTarget(target, cipher);
        fileDirty = false; lastFileSave = Date.now();
      } catch (e) {
        console.error(e); saveError = e.message || 'Could not write the file.'; fileDirty = true;
      }
    } else if (changed) {
      fileDirty = true;
    }
    if (changed) localVer++;
    await files.cacheSave(cipher, { name: target.name, fileDirty, lastFileSave });
    await files.rememberTarget(target);
    } finally { saving--; }
    setStatus();
    refreshSidebarSoon();
    if (isOD() && fileDirty) syncSoon();
  }).catch((e) => { console.error(e); saveError = e.message; setStatus(); });
  return saveChain;
}

async function saveFileCopy() {
  await saveNow(false);
  if (!lastCipher) return;
  const r = await files.downloadCopy(lastCipher, target.name || `Journal${files.FILE_EXT}`);
  if (r !== 'cancelled') {
    fileDirty = false; lastFileSave = Date.now();
    await files.cacheSave(lastCipher, { name: target.name, fileDirty, lastFileSave });
    setStatus();
    if (r === 'downloaded') toast('Saved to your Downloads folder');
  }
}

function setStatus(mode) {
  const st = $('#status'), btn = $('#btn-savefile');
  st.classList.remove('warn');
  if (!target) return;
  if (isOD()) {
    const s = sync.state;
    btn.hidden = !(s === 'signin' || s === 'error');
    btn.textContent = s === 'signin' ? 'Sign in to OneDrive' : 'Retry sync';
    if (s === 'syncing') st.textContent = 'Syncing…';
    else if (mode === 'saving') st.textContent = 'Saving…';
    else if (s === 'signin') { st.textContent = 'Not signed in'; st.classList.add('warn'); }
    else if (s === 'offline') { st.textContent = fileDirty ? 'Offline · will sync' : 'Offline'; if (fileDirty) st.classList.add('warn'); }
    else if (s === 'error') { st.textContent = 'Sync problem'; st.title = sync.msg || ''; st.classList.add('warn'); }
    else st.textContent = fileDirty ? 'Saved on this device' : (sync.at ? `Synced ${fmtTime(sync.at)}` : 'Synced');
    return;
  }
  btn.textContent = 'Save file';
  btn.hidden = files.canSaveInPlace(target) || !fileDirty;
  if (mode === 'saving') { st.textContent = 'Saving…'; return; }
  if (saveError) { st.textContent = `Not saved: ${saveError}`; st.classList.add('warn'); btn.hidden = false; return; }
  if (files.canSaveInPlace(target)) st.textContent = lastFileSave ? `Saved ${fmtTime(lastFileSave)}` : 'Saved';
  else if (fileDirty) { st.textContent = 'Saved on this device'; st.classList.add('warn'); }
  else st.textContent = lastFileSave ? `File saved ${fmtTime(lastFileSave)}` : 'Up to date';
}

// ======================================================================
// OneDrive sync
// ======================================================================
// The journal lives in OneDrive (Apps folder). Every device keeps an encrypted working copy
// and syncs it: if OneDrive has a newer version, it is merged in (newest edit of each block
// wins, deletions included) and the result is uploaded with an eTag check, so two devices
// can never silently overwrite each other.
const isOD = () => target && target.kind === 'onedrive';
let sync = { state: 'idle', at: 0, msg: '' };
let localVer = 0;
let syncChain = Promise.resolve();
let pendingRemoteRender = false;
const syncSoon = debounce(() => syncNow(), 4000);
const isOffline = (e) => /offline|Failed to fetch|NetworkError|network/i.test(e?.message || '') || !navigator.onLine;

function setSync(state, msg = '') {
  sync = { ...sync, state, msg, at: state === 'ok' ? Date.now() : sync.at };
  setStatus();
}

function syncNow() {
  syncSoon.cancel();
  if (!isOD() || !od.isConfigured()) return syncChain;
  syncChain = syncChain.then(doSync).catch((e) => console.error(e));
  return syncChain;
}

async function openRemoteCopy(bytes) {
  if (sameKey(bytes, bundle)) {
    try { return { journal: await Journal.fromBytes(await decryptWithBundle(bytes, bundle)), bundle: null }; } catch { /* fall through */ }
  }
  // The OneDrive copy uses a different password (changed on another device).
  return passwordDialog({
    title: 'Password changed elsewhere',
    text: `The copy of “${target.name.replace(/\.talawolk$/, '')}” in OneDrive has a different password, probably changed on another device. Enter that password to keep syncing.`,
    okLabel: 'Continue',
    verify: async (pw) => {
      try {
        const r = await decrypt(bytes, pw);
        return { journal: await Journal.fromBytes(r.plain), bundle: r.bundle };
      } catch (e) {
        if (e instanceof WrongPasswordError) throw new Error('That password didn’t work.');
        throw e;
      }
    },
  });
}

async function doSync() {
  if (!journal || !isOD()) return;
  await flushEdits();
  if (journal.dirty) await saveNow();
  await saveChain;
  setSync('syncing');
  try {
    for (let attempt = 0; attempt < 4; attempt++) {
      if (!journal || !isOD()) return;
      const meta = await od.stat(target.name);
      if (meta && meta.eTag !== target.eTag) {
        // OneDrive has a version this device hasn't seen.
        const remote = await od.download(target.name);
        if (!target.synced && !sameKey(remote.bytes, bundle)) {
          // A different journal already uses this name: pick a new one instead of mixing them.
          target.name = target.name.replace(/( \(\d+\))?\.talawolk$/, '') + ` (${attempt + 2}).talawolk`;
          target.eTag = null;
          await files.rememberTarget(target);
          continue;
        }
        const other = await openRemoteCopy(remote.bytes);
        if (!other) { setSync('error', 'Password needed'); return; }
        const res = journal.mergeFrom(other.journal);
        const localAhead = journal.hasChangesNotIn(other.journal);
        other.journal.close();
        if (other.bundle) bundle = other.bundle;
        target.eTag = remote.eTag; target.synced = true;
        if (res.blocks || res.images) onRemoteChanges();
        if (!localAhead) {
          // Nothing of ours is missing from OneDrive: we're in step.
          const v = localVer;
          await saveNow(true);
          if (localVer === v + 1) { fileDirty = false; await persistCache(); }
          break;
        }
        await saveNow(true);
      } else if (meta && !fileDirty) {
        target.synced = true;
        break; // already in step
      }
      // Upload this device's version.
      await saveChain;
      const v = localVer, cipher = lastCipher;
      try {
        target.eTag = await od.upload(target.name, cipher, meta ? meta.eTag : null);
        target.synced = true;
        if (localVer === v) { fileDirty = false; }
        await persistCache();
        break;
      } catch (e) {
        if (e instanceof od.Conflict) continue; // someone else uploaded meanwhile: merge again
        throw e;
      }
    }
    await files.rememberTarget(target);
    setSync('ok');
  } catch (e) {
    if (e instanceof od.NeedSignIn) setSync('signin');
    else if (isOffline(e)) setSync('offline');
    else { console.error(e); setSync('error', e.message); }
  }
}

async function persistCache() {
  if (lastCipher) await files.cacheSave(lastCipher, { name: target.name, fileDirty, lastFileSave });
  await files.rememberTarget(target);
}

function onRemoteChanges() {
  refreshSidebarSoon();
  const busy = blocksEl.querySelector('.block.editing') || inkBlocks.some((b) => b.active);
  if (busy) { pendingRemoteRender = true; return; }
  const y = $('#main').scrollTop;
  renderDay();
  $('#main').scrollTop = y;
  toast('Updated with changes from another device');
}

async function odSignIn(intent) {
  if (!od.isConfigured()) { toast('Add your OneDrive App ID in Settings first.', 4000); return false; }
  if (!window.journalNative) {
    // The page will leave for Microsoft's sign-in and come back; save first.
    if (journal) { await flushEdits(); await saveNow(); }
    await od.signIn(intent);
    return false;
  }
  try { await od.signIn(intent); return true; } catch (e) { toast(e.message, 4000); return false; }
}

async function openFromOneDrive() {
  if (!(await od.account())) { if (!(await odSignIn('open'))) return; }
  let list;
  try { list = await od.listJournals(); } catch (e) {
    if (e instanceof od.NeedSignIn) { if (await odSignIn('open')) return openFromOneDrive(); return; }
    toast(isOffline(e) ? 'You’re offline.' : e.message, 4000); return;
  }
  const pick = await dialog({
    title: 'Open from OneDrive',
    html: list.length
      ? `<p>Journals in your OneDrive app folder:</p><div class="stack" style="display:grid;gap:8px">${list.map((f, i) =>
        `<button class="btn block" data-pick="${i}" style="text-align:left;height:auto;padding:10px 14px"><strong>${esc(f.name.replace(/\.talawolk$/, ''))}</strong><br><small style="color:var(--muted)">${esc(new Date(f.modified).toLocaleString())} · ${(f.size / 1048576).toFixed(1)} MB</small></button>`).join('')}</div>`
      : '<p>There are no journals in OneDrive yet. Create a new one and tick “Keep it in OneDrive”, or open one and choose Settings → Sync with OneDrive.</p>',
    actions: [{ label: 'Cancel', value: null }],
    onMount(card, close) { card.querySelectorAll('[data-pick]').forEach((b) => { b.onclick = () => close(list[Number(b.dataset.pick)]); }); },
  });
  if (!pick) return;
  const cache = await files.cacheLoad();
  if (cache && cache.fileDirty && cache.name !== pick.name) {
    if (!(await confirmBox('Replace this device’s copy?', `“${cache.name}” has changes on this device that haven’t been saved or synced. Opening another journal replaces them.`, 'Open anyway', 'danger'))) return;
  }
  try {
    const r = await od.download(pick.name);
    showUnlock({ bytes: r.bytes, target: { kind: 'onedrive', name: pick.name, eTag: r.eTag, synced: true }, name: pick.name });
  } catch (e) { toast(isOffline(e) ? 'You’re offline.' : e.message, 4000); }
}

async function linkToOneDrive() {
  if (!(await od.account())) { if (!(await odSignIn('link'))) return; }
  const name = (target.name || 'Journal').replace(/\.talawolk$/, '') + '.talawolk';
  target = { kind: 'onedrive', name, eTag: null, synced: false };
  fileDirty = true;
  await persistCache();
  setStatus();
  await syncNow();
  if (sync.state === 'ok') toast(`Syncing with OneDrive as “${target.name}”`);
}

async function unlinkOneDrive() {
  const ok = await confirmBox('Stop syncing with OneDrive?', 'The copy in OneDrive stays where it is, but this device stops updating it.', 'Stop syncing', 'danger');
  if (!ok) return;
  if (files.hasNative) {
    await saveNow(true);
    const t = await files.pickSaveAs(lastCipher, target.name.replace(/\.talawolk$/, ''));
    if (!t) return;
    target = t; fileDirty = false; lastFileSave = Date.now();
  } else {
    target = { kind: 'none', name: target.name }; fileDirty = true;
  }
  await files.rememberTarget(target);
  await saveNow(true);
}

// ======================================================================
// lock / welcome screen
// ======================================================================
const lockEl = $('#lock'), lockBody = $('#lock-body'), appEl = $('#app');

function showLock() { appEl.hidden = true; lockEl.hidden = false; }

async function showWelcome() {
  showLock();
  const cache = await files.cacheLoad();
  const remembered = await files.recallTarget();
  const resumeName = (remembered && remembered.name) || (cache && cache.name);
  lockBody.innerHTML = `
    <p class="sub">A private, encrypted journal for typing and handwriting.</p>
    <div class="stack">
      ${resumeName && (cache || remembered?.kind === 'native' || remembered?.kind === 'onedrive') ? `<button class="btn primary block" id="w-resume">Unlock “${esc(resumeName.replace(/\.talawolk$/, ''))}”</button>` : ''}
      ${od.isConfigured() ? `<button class="btn ${resumeName ? '' : 'primary'} block" id="w-od">Open from OneDrive…</button>` : ''}
      <button class="btn ${resumeName || od.isConfigured() ? '' : 'primary'} block" id="w-open">Open a journal file…</button>
      <button class="btn block" id="w-new">Create a new journal</button>
      ${od.isConfigured() ? '' : '<button class="linkish" id="w-odsetup">Set up OneDrive sync…</button>'}
    </div>`;
  $('#w-resume')?.addEventListener('click', () => showUnlock({ resume: true, name: resumeName }));
  $('#w-open').addEventListener('click', openFileFlow);
  $('#w-od')?.addEventListener('click', openFromOneDrive);
  $('#w-odsetup')?.addEventListener('click', () => dialog({
    title: 'Set up OneDrive sync',
    html: '<div id="s-od"></div>',
    actions: [{ label: 'Done', value: true, kind: 'primary' }],
    onMount(card, close) { renderOdSettings($('#s-od', card), close); },
  }).then(() => showWelcome()));
  $('#w-new').addEventListener('click', showCreate);
}

async function openFileFlow() {
  const cache = await files.cacheLoad();
  if (cache && cache.fileDirty) {
    const ok = await confirmBox('Replace this device’s copy?',
      `“${cache.name}” has changes on this device that haven’t been saved to a file. Opening another file replaces them. To keep both, unlock it, save the file, then use Settings → Merge another copy.`,
      'Open anyway', 'danger');
    if (!ok) return;
  }
  const r = await files.pickOpen();
  if (!r) return;
  showUnlock({ bytes: r.bytes, target: r.target, name: r.target.name });
}

function showUnlock({ resume = false, bytes = null, target: t = null, name }) {
  showLock();
  lockBody.innerHTML = `
    <p class="sub">${esc((name || 'Journal').replace(/\.talawolk$/, ''))}</p>
    <form id="unlock-form" class="stack">
      <div class="field" style="margin:0"><label for="u-pw">Password</label>
        <input id="u-pw" type="password" autocomplete="current-password" required></div>
      <p class="error" id="u-err"></p>
      <button class="btn primary block" id="u-go">Unlock</button>
      <button type="button" class="linkish" id="u-back">Use a different journal</button>
    </form>`;
  $('#u-back').onclick = showWelcome;
  const pw = $('#u-pw');
  setTimeout(() => pw.focus(), 50);
  $('#unlock-form').onsubmit = async (e) => {
    e.preventDefault();
    const go = $('#u-go'); go.disabled = true; go.innerHTML = '<span class="spinner"></span>Unlocking';
    const err = $('#u-err'); err.textContent = '';
    try {
      let srcBytes = bytes, srcTarget = t, dirty = false, lastSave = 0;
      if (resume) {
        // Prefer the real file; fall back to this device's copy.
        const cache = await files.cacheLoad();
        const remembered = await files.recallTarget();
        srcTarget = remembered || { kind: 'none', name: cache?.name || name };
        if (cache && cache.fileDirty) { srcBytes = cache.bytes; dirty = true; }
        else if (files.canSaveInPlace(srcTarget)) {
          try { srcBytes = await files.readTarget(srcTarget); } catch (readErr) {
            if (!cache) throw readErr;
            srcBytes = cache.bytes; dirty = true;
            toast('Couldn’t open the file, so the copy on this device was used.', 4000);
          }
        } else srcBytes = cache?.bytes;
        if (!srcBytes && srcTarget.kind === 'onedrive') {
          try { const r = await od.download(srcTarget.name); srcBytes = r.bytes; srcTarget.eTag = r.eTag; } catch (dlErr) {
            throw new Error(dlErr instanceof od.NeedSignIn ? 'Sign in to OneDrive first (Use a different journal → Open from OneDrive).' : 'Couldn’t download the journal from OneDrive.');
          }
        }
        lastSave = cache?.lastFileSave || 0;
        if (!srcBytes) throw new Error('No saved journal was found on this device.');
      }
      await loadSqlite();
      const { plain, bundle: b } = await decrypt(srcBytes, pw.value);
      const j = await Journal.fromBytes(plain);
      await enterApp(j, b, srcTarget, { fileDirty: dirty, lastFileSave: lastSave });
    } catch (ex) {
      console.error(ex);
      err.textContent = ex instanceof WrongPasswordError ? 'That password didn’t work.'
        : ex instanceof NotAJournalError ? 'That file isn’t an Talawolk file.' : (ex.message || String(ex));
      go.disabled = false; go.textContent = 'Unlock';
      pw.select();
    }
  };
}

function showCreate() {
  showLock();
  lockBody.innerHTML = `
    <p class="sub">Choose a password. It encrypts the whole journal, and it can’t be recovered if you forget it.</p>
    <form id="new-form">
      <div class="field"><label for="n-name">Journal name</label><input id="n-name" type="text" value="My Journal" required maxlength="80"></div>
      <div class="field"><label for="n-pw">Password (at least 8 characters)</label><input id="n-pw" type="password" autocomplete="new-password" minlength="8" required></div>
      <div class="field"><label for="n-pw2">Type it again</label><input id="n-pw2" type="password" autocomplete="new-password" required></div>
      ${od.isConfigured() ? '<label class="set-row" style="border:0;padding:4px 0 12px"><span class="t">Keep it in OneDrive<small>Syncs automatically between devices</small></span><input type="checkbox" class="switch" id="n-od" checked></label>' : ''}
      <p class="error" id="n-err"></p>
      <div class="stack">
        <button class="btn primary block" id="n-go">Create journal</button>
        <button type="button" class="linkish" id="n-back">Back</button>
      </div>
    </form>`;
  $('#n-back').onclick = showWelcome;
  $('#new-form').onsubmit = async (e) => {
    e.preventDefault();
    const err = $('#n-err');
    const name = $('#n-name').value.trim().replace(/[\\/:*?"<>|]/g, '') || 'My Journal';
    const p1 = $('#n-pw').value, p2 = $('#n-pw2').value;
    if (p1.length < 8) { err.textContent = 'Use at least 8 characters.'; return; }
    if (p1 !== p2) { err.textContent = 'The two passwords don’t match.'; return; }
    const go = $('#n-go'); go.disabled = true; go.innerHTML = '<span class="spinner"></span>Creating';
    try {
      const old = await files.cacheLoad();
      if (old && old.fileDirty) {
        const ok = await confirmBox('Replace this device’s copy?', `“${old.name}” has changes on this device that haven’t been saved to a file. A new journal replaces them here.`, 'Replace', 'danger');
        if (!ok) { go.disabled = false; go.textContent = 'Create journal'; return; }
      }
      const [j, b] = await Promise.all([Journal.create(), newKeyBundle(p1)]);
      j.setMeta('name', name);
      let t = { kind: 'none', name: name + files.FILE_EXT };
      if ($('#n-od')?.checked) t = { kind: 'onedrive', name: name + files.FILE_EXT, eTag: null, synced: false };
      else if (files.hasNative || files.hasFsAccess) {
        const cipher = await encrypt(j.export(), b);
        const picked = await files.pickSaveAs(cipher, name);
        if (!picked) { go.disabled = false; go.textContent = 'Create journal'; return; }
        t = picked;
      }
      await enterApp(j, b, t, { fileDirty: t.kind === 'none' || t.kind === 'onedrive' });
      if (t.kind === 'none') toast('Tip: use “Save file” to keep a copy in Files or iCloud.', 5000);
    } catch (ex) {
      console.error(ex); err.textContent = ex.message || String(ex);
      go.disabled = false; go.textContent = 'Create journal';
    }
  };
}

// ======================================================================
// app
// ======================================================================
async function enterApp(j, b, t, { fileDirty: dirty = false, lastFileSave: lfs = 0 } = {}) {
  journal = j; bundle = b; target = t; fileDirty = dirty; lastFileSave = lfs; saveError = null;
  journal.onChange = () => { scheduleSave(); };
  lockEl.hidden = true; appEl.hidden = false;
  lockBody.replaceChildren();
  current = todayKey(); calMonth = current.slice(0, 7);
  renderDay();
  refreshSidebar();
  await saveNow(dirty);
  markActive();
  sync = { state: 'idle', at: 0, msg: '' };
  if (isOD()) syncNow();
  if (pendingIntent === 'link' && !isOD()) { pendingIntent = ''; linkToOneDrive(); }
  pendingIntent = '';
}
let pendingIntent = '';
const withTimeout = (p, ms) => Promise.race([p, new Promise((r) => setTimeout(r, ms))]);

async function lock() {
  if (!journal) return;
  closeModal(null);
  await flushEdits();
  await saveNow(false);
  if (isOD() && fileDirty) await withTimeout(syncNow(), 10_000);
  destroyDay();
  journal.close();
  journal = null; bundle = null; lastCipher = null;
  clearImageUrls();
  $('#blocks').replaceChildren(); $('#entry-list').replaceChildren(); $('#cal').replaceChildren();
  showUnlock({ resume: true, name: target?.name });
}

// ---------- markdown ----------
const marked = new Marked({ gfm: true, breaks: true });
marked.use({
  renderer: {
    image({ href, text }) {
      if (href && href.startsWith('img:')) return `<img data-img="${esc(href.slice(4))}" alt="${esc(text || '')}">`;
      return false;
    },
  },
});
DOMPurify.addHook('afterSanitizeAttributes', (node) => {
  if (node.tagName === 'A') { node.setAttribute('target', '_blank'); node.setAttribute('rel', 'noopener noreferrer'); }
});
function renderMarkdown(src) {
  const html = DOMPurify.sanitize(marked.parse(src || ''), { ADD_ATTR: ['target'], FORBID_TAGS: ['style', 'form'] });
  const frag = document.createElement('div');
  frag.innerHTML = html;
  for (const img of frag.querySelectorAll('img[data-img]')) {
    const u = imageUrl(journal, img.dataset.img);
    if (u) img.src = u; else img.alt = '[missing image]';
  }
  return frag;
}

// ---------- day ----------
const blocksEl = $('#blocks');
const pendingFlush = new Set();

function destroyDay() {
  for (const f of pendingFlush) f.flush();
  pendingFlush.clear();
  for (const ib of inkBlocks) ib.destroy();
  inkBlocks = []; currentInk = null;
}

async function flushEdits() {
  for (const f of pendingFlush) f.flush();
  pendingFlush.clear();
}

function goTo(k) {
  if (!k || k === current) return;
  destroyDay();
  current = k;
  calMonth = k.slice(0, 7);
  renderDay();
  renderCalendar();
  closeSidebar();
  $('#main').scrollTop = 0;
}

function renderDay() {
  destroyDay();
  $('#day-title').innerHTML = `<span class="long">${esc(fmtLong(current))}</span><span class="short">${esc(parseDay(current).toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short' }))}</span>`;
  $('#btn-today').hidden = current === todayKey();
  const list = journal.blocksForDay(current);
  blocksEl.replaceChildren(...list.map((b) => makeBlock(b)));
  $('#empty').hidden = list.length > 0;
  updateInkbar();
  markActive();
}

function blockShell(b, label, extraButtons = []) {
  const el = document.createElement('section');
  el.className = `block block-${b.kind}`;
  el.dataset.id = b.id;
  const bar = document.createElement('div');
  bar.className = 'block-bar';
  bar.innerHTML = `<span class="kind">${esc(label)}</span>`;
  const btn = (ic, title, fn) => {
    const x = document.createElement('button');
    x.className = 'icon-btn'; x.innerHTML = icon(ic); x.title = title; x.setAttribute('aria-label', title);
    x.addEventListener('click', fn); bar.appendChild(x); return x;
  };
  for (const [ic, title, fn] of extraButtons) btn(ic, title, fn);
  btn('up', 'Move up', () => { flushEdits(); journal.moveBlock(b.id, -1); renderDay(); });
  btn('down', 'Move down', () => { flushEdits(); journal.moveBlock(b.id, 1); renderDay(); });
  btn('trash', 'Delete', async () => {
    const empty = !b.content || (b.kind === 'ink' && isInkEmpty(journal.one('SELECT content FROM blocks WHERE id=?', [b.id])?.content));
    if (!empty && !(await confirmBox('Delete this block?', 'It will be removed from this day.', 'Delete', 'danger'))) return;
    flushEdits(); journal.deleteBlock(b.id); renderDay();
  });
  el.appendChild(bar);
  return el;
}

function makeBlock(b, opts = {}) {
  if (b.kind === 'md') return makeMd(b, opts);
  if (b.kind === 'ink') return makeInk(b, opts);
  return makeImg(b);
}

// ---- text block ----
function makeMd(b, { edit = false } = {}) {
  const el = blockShell(b, 'Text');
  let content = b.content;
  const view = document.createElement('div');
  view.className = 'md-view';
  const showView = () => {
    view.replaceChildren(...renderMarkdown(content).childNodes);
    // Make task-list checkboxes clickable.
    view.querySelectorAll('input[type=checkbox]').forEach((cb, i) => {
      cb.disabled = false;
      cb.addEventListener('click', (e) => {
        e.stopPropagation();
        let n = -1;
        content = content.replace(/^(\s*(?:[-*+]|\d+[.)])\s+)\[( |x|X)\]/gm, (m, pre, v) => (++n === i ? `${pre}[${v === ' ' ? 'x' : ' '}]` : m));
        journal.updateBlock(b.id, content);
      });
    });
    el.replaceChildren(el.firstChild, view);
    el.classList.remove('editing');
  };
  view.addEventListener('click', (e) => {
    if (e.target.closest('a')) return;
    const img = e.target.closest('img');
    if (img) { openViewer(img.src); return; }
    startEdit();
  });

  const startEdit = () => {
    el.classList.add('editing');
    const wrap = document.createElement('div');
    wrap.className = 'md-edit';
    const tools = document.createElement('div');
    tools.className = 'md-tools';
    const ta = document.createElement('textarea');
    ta.value = content;
    ta.placeholder = 'Write in Markdown: **bold**, *italic*, # heading, - list, - [ ] to-do';
    ta.spellcheck = true;
    const save = debounce(() => { if (ta.value !== content) { content = ta.value; journal.updateBlock(b.id, content); } }, 500);
    pendingFlush.add(save);
    const grow = () => { const y = $('#main').scrollTop; ta.style.height = 'auto'; ta.style.height = `${ta.scrollHeight + 2}px`; $('#main').scrollTop = y; };
    ta.addEventListener('input', () => { grow(); save(); });

    const wrapSel = (l, r = l) => {
      const { selectionStart: s, selectionEnd: e2, value: v } = ta;
      ta.setRangeText(l + v.slice(s, e2) + r, s, e2, 'end');
      if (s === e2) ta.setSelectionRange(s + l.length, s + l.length);
      ta.focus(); ta.dispatchEvent(new Event('input'));
    };
    const prefixLines = (p) => {
      const v = ta.value;
      const s = v.lastIndexOf('\n', ta.selectionStart - 1) + 1;
      let e2 = v.indexOf('\n', ta.selectionEnd); if (e2 < 0) e2 = v.length;
      const lines = v.slice(s, e2).split('\n');
      const all = lines.every((l) => l.startsWith(p));
      const out = lines.map((l) => (all ? l.slice(p.length) : p + l)).join('\n');
      ta.setRangeText(out, s, e2, 'end'); ta.focus(); ta.dispatchEvent(new Event('input'));
    };
    const insertImages = async (fileList) => {
      const ids = await importImages(fileList);
      if (!ids.length) return;
      const txt = ids.map((id) => `![](img:${id})`).join('\n');
      ta.setRangeText(`\n${txt}\n`, ta.selectionStart, ta.selectionEnd, 'end');
      ta.focus(); ta.dispatchEvent(new Event('input'));
    };
    const tb = (ic, title, fn, cls = '') => {
      const x = document.createElement('button');
      x.type = 'button'; x.className = `icon-btn ${cls}`; x.innerHTML = icon(ic); x.title = title; x.setAttribute('aria-label', title);
      x.addEventListener('pointerdown', (e) => e.preventDefault()); // keep the keyboard open
      x.addEventListener('click', fn); tools.appendChild(x);
    };
    tb('bold', 'Bold', () => wrapSel('**'));
    tb('italic', 'Italic', () => wrapSel('*'));
    tb('heading', 'Heading', () => prefixLines('## '));
    tb('list', 'List', () => prefixLines('- '));
    tb('check', 'To-do', () => prefixLines('- [ ] '));
    tb('quote', 'Quote', () => prefixLines('> '));
    tb('image', 'Insert photo', () => pickImages(insertImages));
    tb('done', 'Done', () => finish(), 'done');

    ta.addEventListener('paste', (e) => {
      const imgs = [...(e.clipboardData?.files || [])].filter((f) => f.type.startsWith('image/'));
      if (imgs.length) { e.preventDefault(); insertImages(imgs); }
    });
    ta.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' || ((e.ctrlKey || e.metaKey) && e.key === 'Enter')) { e.preventDefault(); finish(); }
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'b') { e.preventDefault(); wrapSel('**'); }
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'i') { e.preventDefault(); wrapSel('*'); }
    });
    ta.addEventListener('blur', () => {
      // Finish when focus leaves the block (but not when using its toolbar).
      setTimeout(() => { if (!el.contains(document.activeElement) && document.hasFocus() && modalEl.hidden) finish(); }, 150);
    });

    let finished = false;
    const finish = () => {
      if (finished) return; finished = true;
      save.flush(); pendingFlush.delete(save);
      if (pendingRemoteRender) { pendingRemoteRender = false; setTimeout(() => { if (!blocksEl.querySelector('.block.editing')) renderDay(); }, 0); }
      if (!content.trim()) { journal.deleteBlock(b.id); el.remove(); $('#empty').hidden = !!blocksEl.children.length; return; }
      showView();
    };
    wrap.append(tools, ta);
    el.replaceChildren(el.firstChild, wrap);
    requestAnimationFrame(() => { grow(); ta.focus(); });
  };

  if (edit) { el.appendChild(view); startEdit(); } else showView();
  return el;
}

// ---- handwriting block ----
function makeInk(b, { activate = false } = {}) {
  const el = blockShell(b, 'Handwriting', [
    ['grow', 'Add space below', () => ib.grow(350)],
    ['trim', 'Trim empty space', () => ib.trim()],
    ['clear', 'Clear page', async () => { if (await confirmBox('Clear this handwriting?', 'You can undo this with the undo button.', 'Clear', 'danger')) ib.clear(); }],
  ]);
  const host = document.createElement('div');
  el.appendChild(host);
  const ib = new InkBlock(host, b.content, {
    onCommit: (svg) => { journal.updateBlock(b.id, svg); updateInkbar(); },
    onActivate: (x) => setCurrentInk(x),
    scroller: () => $('#main'),
  });
  ib.blockId = b.id;
  ib.el = el;
  ib.wrap.classList.toggle(settings.get('paper'), settings.get('paper') !== 'plain');
  inkBlocks.push(ib);
  if (activate || !currentInk) setCurrentInk(ib, false);
  return el;
}
function setCurrentInk(ib, update = true) {
  if (currentInk && currentInk.el) currentInk.el.classList.remove('current');
  currentInk = ib;
  if (ib.el) ib.el.classList.add('current');
  if (update) updateInkbar();
}

// ---- image block ----
function makeImg(b) {
  const el = blockShell(b, 'Photo');
  let data = {};
  try { data = JSON.parse(b.content || '{}'); } catch { /* ignore */ }
  const fig = document.createElement('figure');
  fig.className = 'img-fig';
  const img = document.createElement('img');
  const url = imageUrl(journal, data.imageId);
  if (url) img.src = url; else img.alt = '[missing image]';
  img.addEventListener('click', () => url && openViewer(url));
  const cap = document.createElement('input');
  cap.type = 'text'; cap.placeholder = 'Add a caption'; cap.value = data.caption || '';
  const save = debounce(() => { data.caption = cap.value; journal.updateBlock(b.id, JSON.stringify(data)); }, 500);
  pendingFlush.add(save);
  cap.addEventListener('input', save);
  fig.append(img, cap);
  el.appendChild(fig);
  return el;
}

// ---------- images ----------
function pickImages(cb) {
  const inp = document.createElement('input');
  inp.type = 'file'; inp.accept = 'image/*'; inp.multiple = true; inp.style.display = 'none';
  document.body.appendChild(inp);
  inp.addEventListener('change', () => { const fl = [...inp.files]; inp.remove(); if (fl.length) cb(fl); });
  inp.addEventListener('cancel', () => inp.remove());
  inp.click();
}
async function importImages(fileList) {
  const ids = [];
  for (const f of fileList) {
    try {
      const im = await prepareImage(f);
      ids.push(journal.addImage(im.mime, im.bytes, im.width, im.height));
    } catch (e) { toast(e.message, 4000); }
  }
  return ids;
}
async function addImageBlocks(fileList) {
  const ids = await importImages(fileList);
  for (const id of ids) journal.addBlock(current, 'img', JSON.stringify({ imageId: id, caption: '' }));
  if (ids.length) { renderDay(); scrollToEnd(); }
}
function openViewer(src) { $('#viewer-img').src = src; $('#viewer').hidden = false; }
$('#viewer').addEventListener('click', () => { $('#viewer').hidden = true; $('#viewer-img').removeAttribute('src'); });

function scrollToEnd() { requestAnimationFrame(() => { const last = blocksEl.lastElementChild; if (last) last.scrollIntoView({ behavior: 'smooth', block: 'center' }); }); }

// ---------- add buttons ----------
document.querySelectorAll('[data-add]').forEach((btn) => btn.addEventListener('click', () => {
  const kind = btn.dataset.add;
  if (kind === 'img') { pickImages(addImageBlocks); return; }
  flushEdits();
  const id = journal.addBlock(current, kind, kind === 'ink' ? '' : '');
  const b = journal.one('SELECT * FROM blocks WHERE id=?', [id]);
  $('#empty').hidden = true;
  const el = makeBlock(b, { edit: kind === 'md', activate: true });
  blocksEl.appendChild(el);
  updateInkbar();
  if (kind === 'ink') scrollToEnd();
}));

// Drop photos anywhere on the page.
$('#main').addEventListener('dragover', (e) => { if ([...(e.dataTransfer?.types || [])].includes('Files')) e.preventDefault(); });
$('#main').addEventListener('drop', (e) => {
  const imgs = [...(e.dataTransfer?.files || [])].filter((f) => f.type.startsWith('image/'));
  if (imgs.length && !e.target.closest('textarea')) { e.preventDefault(); addImageBlocks(imgs); }
});

// ======================================================================
// pen toolbar
// ======================================================================
const COLORS = ['#1d2433', '#2456c9', '#c8322b', '#237a4b', '#6b3fb0', '#e8a500'];
const SIZES = [3, 5, 9];
function buildInkbar() {
  const tools = $('#ink-tools');
  tools.innerHTML = [['pen', 'pen', 'Pen'], ['hl', 'hl', 'Highlighter'], ['eraser', 'eraser', 'Eraser']]
    .map(([k, ic, t]) => `<button class="icon-btn" data-tool="${k}" title="${t}" aria-label="${t}">${icon(ic)}</button>`).join('');
  $('#ink-colors').innerHTML = COLORS.map((c) => `<button class="swatch" data-color="${c}" aria-label="Colour ${c}"><i style="background:${c}"></i></button>`).join('');
  $('#ink-sizes').innerHTML = SIZES.map((s) => `<button class="size" data-size="${s}" aria-label="Size ${s}"><i style="width:${s + 3}px;height:${s + 3}px"></i></button>`).join('');
  $('#ink-undo').innerHTML = icon('undo'); $('#ink-redo').innerHTML = icon('redo'); $('#ink-finger').innerHTML = icon('hand');
  $('#ink-finger').title = 'Draw with finger';
  $('#inkbar').addEventListener('click', (e) => {
    const t = e.target.closest('[data-tool]'), c = e.target.closest('[data-color]'), s = e.target.closest('[data-size]');
    if (t) { inkTool.tool = t.dataset.tool; settings.set('tool', inkTool.tool); }
    if (c) { inkTool.color = c.dataset.color; settings.set('color', inkTool.color); if (inkTool.tool === 'eraser') inkTool.tool = 'pen'; }
    if (s) { inkTool.size = Number(s.dataset.size); settings.set('size', inkTool.size); if (inkTool.tool === 'eraser') inkTool.tool = 'pen'; }
    updateInkbar();
  });
  $('#ink-undo').onclick = () => currentInk?.undo();
  $('#ink-redo').onclick = () => currentInk?.redo();
  $('#ink-finger').onclick = () => { inkTool.fingerDraws = !inkTool.fingerDraws; settings.set('fingerDraws', inkTool.fingerDraws); updateInkbar(); toast(inkTool.fingerDraws ? 'Fingers now draw. Scroll outside the page.' : 'Fingers scroll; pen and mouse draw.'); };
}
function updateInkbar() {
  const bar = $('#inkbar');
  bar.hidden = !blocksEl.querySelector('.block-ink');
  bar.querySelectorAll('[data-tool]').forEach((b) => b.classList.toggle('on', b.dataset.tool === inkTool.tool));
  bar.querySelectorAll('[data-color]').forEach((b) => b.classList.toggle('on', b.dataset.color === inkTool.color && inkTool.tool !== 'eraser'));
  bar.querySelectorAll('[data-size]').forEach((b) => b.classList.toggle('on', Number(b.dataset.size) === inkTool.size && inkTool.tool !== 'eraser'));
  $('#ink-undo').disabled = !currentInk?.canUndo();
  $('#ink-redo').disabled = !currentInk?.canRedo();
  $('#ink-finger').setAttribute('aria-pressed', String(inkTool.fingerDraws));
}

// ======================================================================
// sidebar: calendar, search, recent
// ======================================================================
function renderCalendar() {
  if (!journal) return;
  const [y, m] = calMonth.split('-').map(Number);
  const first = new Date(y, m - 1, 1);
  const has = journal.daysWithContent(calMonth);
  // Weeks start on Monday.
  const start = new Date(first); start.setDate(1 - ((first.getDay() + 6) % 7));
  const tk = todayKey();
  const dows = ['M', 'T', 'W', 'T', 'F', 'S', 'S'];
  let cells = '';
  for (let i = 0; i < 42; i++) {
    const d = new Date(start); d.setDate(start.getDate() + i);
    const k = dayKey(d);
    const cls = ['cal-day', d.getMonth() !== m - 1 && 'other', k === tk && 'today', k === current && 'sel', has.has(k) && 'has'].filter(Boolean).join(' ');
    cells += `<button class="${cls}" data-day="${k}" aria-label="${esc(fmtLong(k))}">${d.getDate()}</button>`;
  }
  $('#cal').innerHTML = `
    <div class="cal-head">
      <button class="icon-btn" id="cal-prev" aria-label="Previous month">${icon('chevL')}</button>
      <strong>${esc(first.toLocaleDateString(undefined, { month: 'long', year: 'numeric' }))}</strong>
      <button class="icon-btn" id="cal-next" aria-label="Next month">${icon('chevR')}</button>
    </div>
    <div class="cal-grid">${dows.map((d) => `<span class="dow">${d}</span>`).join('')}${cells}</div>`;
  const shift = (n) => { const d = new Date(y, m - 1 + n, 1); calMonth = `${d.getFullYear()}-${pad(d.getMonth() + 1)}`; renderCalendar(); };
  $('#cal-prev').onclick = () => shift(-1);
  $('#cal-next').onclick = () => shift(1);
}
$('#cal').addEventListener('click', (e) => { const d = e.target.closest('[data-day]'); if (d) goTo(d.dataset.day); });

function plainSnippet(b) {
  if (b.kind === 'ink') return 'Handwriting';
  if (b.kind === 'img') { try { return JSON.parse(b.content).caption || 'Photo'; } catch { return 'Photo'; } }
  return b.content.replace(/!\[[^\]]*\]\([^)]*\)/g, '').replace(/[#>*_`~\-[\]]/g, '').replace(/\s+/g, ' ').trim() || 'Photo';
}

function renderRecent() {
  const days = journal.allDays().slice(0, 60);
  $('#list-title').textContent = days.length ? 'Recent entries' : '';
  $('#entry-list').innerHTML = days.length ? days.map(({ day }) => {
    const bl = journal.blocksForDay(day).filter((b) => b.content);
    const first = bl.find((b) => b.kind === 'md') || bl[0];
    return `<li><button data-day="${day}" class="${day === current ? 'sel' : ''}"><span class="d">${esc(fmtShort(day))}</span><span class="s">${esc(first ? plainSnippet(first) : '')}</span></button></li>`;
  }).join('') : '<li class="none">Your entries will appear here.</li>';
}

function renderSearch(q) {
  const rows = journal.search(q);
  $('#list-title').textContent = `${rows.length} result${rows.length === 1 ? '' : 's'}`;
  const lower = q.toLowerCase();
  $('#entry-list').innerHTML = rows.map((r) => {
    let text = r.content;
    try { if (text.startsWith('{')) text = JSON.parse(text).caption || ''; } catch { /* markdown */ }
    text = text.replace(/\s+/g, ' ');
    const i = text.toLowerCase().indexOf(lower);
    const s = Math.max(0, i - 30);
    const pre = (s > 0 ? '…' : '') + text.slice(s, i), hit = text.slice(i, i + q.length), post = text.slice(i + q.length, i + q.length + 80);
    return `<li><button data-day="${r.day}"><span class="d">${esc(fmtShort(r.day))}</span><span class="s">${esc(pre)}<mark>${esc(hit)}</mark>${esc(post)}</span></button></li>`;
  }).join('') || '<li class="none">No typed entries match.</li>';
}

function refreshSidebar() {
  if (!journal) return;
  renderCalendar();
  const q = $('#search').value.trim();
  if (q) renderSearch(q); else renderRecent();
}
const refreshSidebarSoon = debounce(refreshSidebar, 400);
$('#search').addEventListener('input', debounce(() => journal && refreshSidebar(), 200));
$('#entry-list').addEventListener('click', (e) => { const d = e.target.closest('[data-day]'); if (d) goTo(d.dataset.day); });

function closeSidebar() { appEl.classList.remove('side-open'); }
$('#btn-sidebar').addEventListener('click', () => appEl.classList.toggle('side-open'));
$('#scrim').addEventListener('click', closeSidebar);

// ======================================================================
// top bar
// ======================================================================
$('#btn-prev').innerHTML = icon('chevL');
$('#btn-next').innerHTML = icon('chevR');
$('#btn-sidebar').innerHTML = icon('menu');
$('#btn-settings').innerHTML = icon('gear');
$('#btn-lock').innerHTML = icon('lock');
document.querySelectorAll('[data-icon]').forEach((s) => { s.innerHTML = icon(s.dataset.icon); });
$('#btn-prev').onclick = () => goTo(addDays(current, -1));
$('#btn-next').onclick = () => goTo(addDays(current, 1));
$('#btn-today').onclick = () => goTo(todayKey());
$('#btn-lock').onclick = lock;
$('#btn-savefile').onclick = async () => {
  if (isOD()) {
    if (sync.state === 'signin') { if (await odSignIn('')) syncNow(); } else syncNow();
    return;
  }
  if (saveError && files.canSaveInPlace(target)) saveNow(false); else saveFileCopy();
};
$('#day-title').onclick = () => {
  const inp = document.createElement('input');
  inp.type = 'date'; inp.value = current;
  inp.style.cssText = 'position:fixed;left:50%;top:60px;opacity:0;width:1px;height:1px';
  document.body.appendChild(inp);
  inp.addEventListener('change', () => { if (inp.value) goTo(inp.value); inp.remove(); });
  inp.addEventListener('blur', () => setTimeout(() => inp.remove(), 300));
  try { inp.showPicker(); } catch { inp.remove(); appEl.classList.add('side-open'); }
};

// ======================================================================
// settings
// ======================================================================
const where = () => isOD() ? `OneDrive app folder › ${target.name}` : target.kind === 'native' ? target.path : target.kind === 'handle' ? `${target.name} (saved in place)` : `${target.name} (saved on this device; use “Save file” to export)`;

$('#btn-settings').onclick = async () => {
  await flushEdits();
  const sel = (id, opts, val) => `<select id="${id}">${opts.map(([v, l]) => `<option value="${v}" ${String(v) === String(val) ? 'selected' : ''}>${l}</option>`).join('')}</select>`;
  dialog({
    title: 'Settings',
    html: `
      <p style="word-break:break-all">${esc(where())}</p>
      <div class="set-group">OneDrive sync</div>
      <div id="s-od"><p class="hint">Checking…</p></div>
      <div class="set-group">Journal</div>
      <div class="set-row"><span class="t">Save a copy elsewhere<small>Also good for backups</small></span><button class="btn" id="s-saveas">Save as…</button></div>
      <div class="set-row"><span class="t">Merge another copy<small>Combine edits made on another device</small></span><button class="btn" id="s-merge">Merge…</button></div>
      <div class="set-row"><span class="t">Password</span><button class="btn" id="s-pw">Change…</button></div>
      <div class="set-group">Handwriting</div>
      <div class="set-row"><span class="t">Paper</span>${sel('s-paper', [['plain', 'Plain'], ['lines', 'Lined'], ['dots', 'Dotted'], ['grid', 'Grid']], settings.get('paper'))}</div>
      <div class="set-row"><span class="t">Draw with finger<small>Off: fingers scroll, pen draws</small></span><input type="checkbox" class="switch" id="s-finger" ${inkTool.fingerDraws ? 'checked' : ''}></div>
      <div class="set-group">Security</div>
      <div class="set-row"><span class="t">Lock automatically</span>${sel('s-lock', [[5, 'After 5 minutes'], [15, 'After 15 minutes'], [60, 'After 1 hour'], [0, 'Never']], settings.get('autoLock'))}</div>
      <div class="set-group">Advanced</div>
      <div class="set-row"><span class="t">Tidy up photos<small>Removes unused photos and any location or camera details</small></span><button class="btn" id="s-gc">Tidy up</button></div>
      <div class="set-row"><span class="t">Export unencrypted<small>Plain SQLite file, readable by anyone</small></span><button class="btn" id="s-plain">Export…</button></div>
      <div class="set-row"><span class="t">Forget on this device<small>The journal file itself is kept</small></span><button class="btn danger" id="s-forget">Forget</button></div>`,
    actions: [{ label: 'Done', value: true, kind: 'primary' }],
    onMount(card, close) {
      $('#s-paper', card).onchange = (e) => { settings.set('paper', e.target.value); renderDay(); };
      $('#s-finger', card).onchange = (e) => { inkTool.fingerDraws = e.target.checked; settings.set('fingerDraws', e.target.checked); updateInkbar(); };
      $('#s-lock', card).onchange = (e) => settings.set('autoLock', Number(e.target.value));
      $('#s-saveas', card).onclick = async () => { close(); await saveAs(); };
      renderOdSettings($('#s-od', card), close);
      $('#s-merge', card).onclick = async () => { close(); await mergeFlow(); };
      $('#s-pw', card).onclick = async () => { close(); await changePassword(); };
      $('#s-gc', card).onclick = async (e) => {
        const btn = e.currentTarget; btn.disabled = true; btn.innerHTML = '<span class="spinner"></span>Working';
        const removed = journal.removeUnusedImages();
        let cleaned = 0;
        for (const id of journal.allImageIds()) {
          const im = journal.getImage(id);
          try {
            const r = await prepareImage(new Blob([im.data], { type: im.mime }));
            if (r.bytes.length !== im.data.length || r.mime !== im.mime) {
              journal.replaceImage(id, r.mime, r.bytes, r.width, r.height); cleaned++;
            }
          } catch { /* leave it as it is */ }
        }
        if (cleaned) { clearImageUrls(); renderDay(); }
        btn.disabled = false; btn.textContent = 'Tidy up';
        toast(removed || cleaned ? `Removed ${removed} unused photo${removed === 1 ? '' : 's'}; cleaned ${cleaned}` : 'Photos were already tidy');
      };
      $('#s-plain', card).onclick = async () => {
        close();
        if (!(await confirmBox('Export without a password?', 'The exported file is a normal SQLite database that anyone can open and read. Delete it when you’re done with it.', 'Export', 'danger'))) return;
        const base = (target.name || 'Journal').replace(/\.talawolk$/, '');
        const bytes = journal.export();
        if (files.hasNative) await window.journalNative.saveAs(bytes, `${base} (UNENCRYPTED).sqlite`);
        else await files.downloadCopy(bytes, `${base} (UNENCRYPTED).sqlite`);
      };
      $('#s-forget', card).onclick = async () => {
        close();
        const warn = fileDirty ? ' This device has changes that are not in the file yet, and they will be lost.' : '';
        if (!(await confirmBox('Forget this journal here?', `Removes the encrypted copy kept on this device and locks it.${warn}`, 'Forget', 'danger'))) return;
        destroyDay(); journal.close(); journal = null; bundle = null; clearImageUrls();
        await files.cacheClear();
        if (files.hasNative) await window.journalNative.forgetLastPath();
        showWelcome();
      };
    },
  });
};

async function renderOdSettings(box, close) {
  const row = (title, sub, btnHtml) => `<div class="set-row"><span class="t">${title}${sub ? `<small>${sub}</small>` : ''}</span>${btnHtml}</div>`;
  if (!od.isConfigured()) {
    box.innerHTML = `<p class="hint">Paste the Application (client) ID from your Microsoft app registration. ONEDRIVE-SETUP.md explains how to get one.</p>
      <div class="field"><label for="s-cid">Application (client) ID</label><input id="s-cid" type="text" placeholder="xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx" autocomplete="off" spellcheck="false"></div>
      ${window.journalNative ? '' : `<p class="hint" style="word-break:break-all">Redirect URI to register for this device: <strong>${esc(od.redirectUri())}</strong></p>`}
      <p class="error" id="s-cid-err"></p><button class="btn" id="s-cid-save">Save App ID</button>`;
    $('#s-cid-save', box).onclick = () => {
      const v = $('#s-cid', box).value.trim();
      od.setClientId(v);
      if (!od.isConfigured()) { $('#s-cid-err', box).textContent = 'That doesn’t look like an App ID (it has the form 8-4-4-4-12 characters).'; od.setClientId(''); return; }
      renderOdSettings(box, close);
    };
    return;
  }
  const acct = await od.account();
  const who = acct ? esc(acct.username || acct.name || 'Signed in') : '';
  box.innerHTML = [
    acct ? row('Microsoft account', who, '<button class="btn" id="s-od-out">Sign out</button>')
      : row('Microsoft account', 'Not signed in', '<button class="btn primary" id="s-od-in">Sign in</button>'),
    !journal ? '<p class="hint">App ID saved. You can now create a journal in OneDrive or open one from it.</p>'
      : isOD() ? row('This journal', `Syncing as ${esc(target.name)}`, '<button class="btn" id="s-od-now">Sync now</button>')
      : row('This journal', 'Not in OneDrive yet', '<button class="btn primary" id="s-od-link">Sync with OneDrive</button>'),
    isOD() && journal ? row('Stop syncing', 'Keep working from a file instead', '<button class="btn danger" id="s-od-unlink">Stop</button>') : '',
    row('App ID', `<span style="word-break:break-all">${esc(od.clientId())}</span>`, '<button class="btn" id="s-od-cid">Change</button>'),
    window.journalNative ? '' : row('Redirect URI for this device', `<span style="word-break:break-all">${esc(od.redirectUri())}</span>`, ''),
  ].join('');
  $('#s-od-in', box)?.addEventListener('click', async () => { if (await odSignIn('')) { renderOdSettings(box, close); if (isOD()) syncNow(); } });
  $('#s-od-out', box)?.addEventListener('click', async () => { await od.signOut(); if (isOD()) setSync('signin'); renderOdSettings(box, close); });
  $('#s-od-link', box)?.addEventListener('click', async () => {
    close();
    if (!(await od.account())) {
      if (!window.journalNative) { pendingIntentStore('link'); }
      if (!(await odSignIn('link'))) return;
    }
    await linkToOneDrive();
  });
  $('#s-od-now', box)?.addEventListener('click', () => { close(); syncNow(); });
  $('#s-od-unlink', box)?.addEventListener('click', async () => { close(); await unlinkOneDrive(); });
  $('#s-od-cid', box)?.addEventListener('click', () => { od.setClientId(''); renderOdSettings(box, close); });
}
function pendingIntentStore(v) { try { sessionStorage.setItem('ink-intent', v); } catch { /* ignore */ } }

async function saveAs() {
  await saveNow(false);
  const t = await files.pickSaveAs(lastCipher, (target.name || 'Journal').replace(/\.talawolk$/, ''));
  if (!t) return;
  if (isOD()) { toast(`Saved a copy as ${t.name}`); return; }
  if (t.kind !== 'none') { target = t; fileDirty = false; lastFileSave = Date.now(); await files.rememberTarget(t); toast(`Now saving to ${t.name}`); }
  else { fileDirty = false; lastFileSave = Date.now(); }
  await saveNow(false);
}

async function mergeFlow() {
  const r = await files.pickOpen();
  if (!r) return;
  const res = await passwordDialog({
    title: 'Merge another copy',
    text: `Enter the password for “${r.target.name}”. For each entry, the most recently edited version is kept.`,
    okLabel: 'Merge',
    verify: async (pw) => {
      try {
        const { plain } = await decrypt(r.bytes, pw);
        const other = await Journal.fromBytes(plain);
        try { return journal.mergeFrom(other); } finally { other.close(); }
      } catch (e) {
        if (e instanceof WrongPasswordError) throw new Error('That password didn’t work.');
        if (e instanceof NotAJournalError) throw new Error('That file isn’t an Talawolk file.');
        throw e;
      }
    },
  });
  if (!res) return;
  renderDay(); refreshSidebar();
  toast(res.blocks || res.images ? `Merged ${res.blocks} change${res.blocks === 1 ? '' : 's'} and ${res.images} photo${res.images === 1 ? '' : 's'}` : 'Already up to date');
}

async function changePassword() {
  const ok = await passwordDialog({
    title: 'Change password', label: 'Current password', okLabel: 'Next',
    verify: async (pw) => {
      await saveNow(false);
      try { await decrypt(lastCipher, pw); return true; } catch { throw new Error('That password didn’t work.'); }
    },
  });
  if (!ok) return;
  dialog({
    title: 'New password',
    html: `<form id="np"><div class="field"><label for="np1">New password (at least 8 characters)</label><input id="np1" type="password" autocomplete="new-password" required></div>
      <div class="field"><label for="np2">Type it again</label><input id="np2" type="password" autocomplete="new-password" required></div>
      <p class="hint">Other copies of this journal (backups, other devices) keep their old password until you replace them.</p>
      <p class="error" id="nperr"></p><div class="modal-actions"><button type="button" class="btn" id="npc">Cancel</button><button class="btn primary" id="npok">Change password</button></div></form>`,
    actions: [],
    onMount(card, close) {
      $('#npc', card).onclick = () => close(null);
      $('#np', card).onsubmit = async (e) => {
        e.preventDefault();
        const a = $('#np1', card).value, b2 = $('#np2', card).value;
        if (a.length < 8) { $('#nperr', card).textContent = 'Use at least 8 characters.'; return; }
        if (a !== b2) { $('#nperr', card).textContent = 'The two passwords don’t match.'; return; }
        $('#npok', card).disabled = true;
        bundle = await newKeyBundle(a);
        await saveNow(true);
        close(true);
        toast('Password changed');
      };
    },
  });
}

// ======================================================================
// keyboard, auto-lock, lifecycle
// ======================================================================
document.addEventListener('keydown', (e) => {
  if (!journal || !modalEl.hidden) return;
  const typing = e.target.closest?.('textarea, input');
  const mod = e.ctrlKey || e.metaKey;
  if (mod && e.key.toLowerCase() === 's') { e.preventDefault(); flushEdits(); files.canSaveInPlace(target) ? saveNow(false) : saveFileCopy(); }
  else if (mod && e.key.toLowerCase() === 'l') { e.preventDefault(); lock(); }
  else if (!typing && mod && e.key.toLowerCase() === 'z') { e.preventDefault(); e.shiftKey ? currentInk?.redo() : currentInk?.undo(); }
  else if (!typing && mod && e.key.toLowerCase() === 'y') { e.preventDefault(); currentInk?.redo(); }
  else if (!typing && e.altKey && e.key === 'ArrowLeft') { e.preventDefault(); goTo(addDays(current, -1)); }
  else if (!typing && e.altKey && e.key === 'ArrowRight') { e.preventDefault(); goTo(addDays(current, 1)); }
});

let lastActive = Date.now();
function markActive() { lastActive = Date.now(); }
['pointerdown', 'keydown', 'wheel'].forEach((ev) => document.addEventListener(ev, markActive, { passive: true, capture: true }));
setInterval(() => {
  const mins = settings.get('autoLock');
  if (journal && mins > 0 && Date.now() - lastActive > mins * 60_000) lock();
}, 20_000);

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden' && journal) { flushEdits(); if (journal.dirty) saveNow().then(() => isOD() && syncNow()); else if (isOD() && fileDirty) syncNow(); }
  if (document.visibilityState === 'visible' && journal && isOD()) syncNow();
});
window.addEventListener('online', () => { if (journal && isOD()) syncNow(); });
// Pick up changes made on other devices while the app is open.
setInterval(() => { if (journal && isOD() && document.visibilityState === 'visible' && navigator.onLine) syncNow(); }, 90_000);
window.addEventListener('beforeunload', (e) => {
  if (!journal || window.journalNative) return; // the desktop app saves on close itself
  flushEdits();
  if (journal.dirty || fileWritePending()) { saveNow(); e.preventDefault(); e.returnValue = ''; }
});
if (window.journalNative) {
  window.journalNative.onBeforeClose(async () => {
    if (journal) { await flushEdits(); await saveNow(false); if (isOD() && fileDirty) await withTimeout(syncNow(), 10_000); }
    window.journalNative.readyToClose();
  });
}

// ======================================================================
// start
// ======================================================================
buildInkbar();
if ('serviceWorker' in navigator && !window.journalNative && (location.protocol === 'https:' || location.hostname === 'localhost')) {
  navigator.serviceWorker.register('sw.js').catch(() => { /* offline support unavailable */ });
}

async function start() {
  // Returning from Microsoft sign-in (web/tablets)?
  let ret = null;
  try { ret = await od.completeWebSignInIfReturning(); } catch (e) { ret = { error: e.message }; }
  if (ret) {
    if (ret.error && ret.error !== 'silent') toast(`OneDrive sign-in: ${ret.error}`, 5000);
    try { pendingIntent = sessionStorage.getItem('ink-intent') || ret.intent || ''; sessionStorage.removeItem('ink-intent'); } catch { pendingIntent = ret.intent || ''; }
    if (!ret.error && pendingIntent === 'open') { pendingIntent = ''; await showWelcome(); openFromOneDrive(); return; }
    await showWelcome();
    const remembered = await files.recallTarget();
    if (remembered && (await files.cacheLoad())) showUnlock({ resume: true, name: remembered.name });
    return;
  }
  // Browser sign-ins last 24 hours: renew quietly before unlocking, at most every 10 minutes.
  const remembered = await files.recallTarget();
  if (remembered?.kind === 'onedrive' && od.isConfigured() && navigator.onLine && (await od.webSignInStale())) {
    let last = 0;
    try { last = Number(sessionStorage.getItem('od-silent') || 0); } catch { /* ignore */ }
    if (Date.now() - last > 600_000) {
      try { sessionStorage.setItem('od-silent', String(Date.now())); } catch { /* ignore */ }
      await od.beginWebSignIn({ silent: true });
      return;
    }
  }
  showWelcome();
}
start();
