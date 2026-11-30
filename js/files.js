// Where the encrypted journal file lives.
//
// Three kinds of "target":
//   native : Windows desktop app (Electron) — real file path, saved in place.
//   handle : browsers with the File System Access API (Edge/Chrome on a PC) — saved in place.
//   none   : iPad / Android browsers — the file is opened by picking it, and saved by
//            downloading or sharing a fresh copy ("Save to Files").
// In every case an encrypted copy is also kept in the browser (IndexedDB) so nothing
// is lost if the tab closes before the file is saved.

const native = window.journalNative || null;
export const hasNative = !!native;
export const hasFsAccess = !native && 'showOpenFilePicker' in window && 'showSaveFilePicker' in window;
export const FILE_EXT = '.talawolk';

// ---------- tiny IndexedDB key-value store ----------
function idb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open('talawolk', 1);
    req.onupgradeneeded = () => req.result.createObjectStore('kv');
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}
export async function kvGet(key) {
  try {
    const db = await idb();
    return await new Promise((res, rej) => {
      const r = db.transaction('kv').objectStore('kv').get(key);
      r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error);
    });
  } catch { return undefined; }
}
export async function kvSet(key, value) {
  try {
    const db = await idb();
    await new Promise((res, rej) => {
      const tx = db.transaction('kv', 'readwrite');
      tx.objectStore('kv').put(value, key);
      tx.oncomplete = res; tx.onerror = () => rej(tx.error);
    });
  } catch (e) { console.warn('IndexedDB unavailable', e); }
}
export async function kvDel(key) {
  try {
    const db = await idb();
    await new Promise((res) => {
      const tx = db.transaction('kv', 'readwrite');
      tx.objectStore('kv').delete(key);
      tx.oncomplete = res; tx.onerror = res;
    });
  } catch { /* ignore */ }
}

// ---------- local encrypted cache ----------
export async function cacheSave(bytes, meta) {
  await kvSet('cache', { bytes, savedAt: Date.now(), ...meta });
}
export async function cacheLoad() { return kvGet('cache'); }
export async function cacheClear() { await kvDel('cache'); await kvDel('target'); }

// ---------- remembered target ----------
export async function rememberTarget(t) {
  if (t.kind === 'none') return kvSet('target', { kind: 'none', name: t.name });
  if (t.kind === 'native') return kvSet('target', { kind: 'native', name: t.name, path: t.path });
  await kvSet('target', t);
}
export async function recallTarget() {
  if (native) {
    const saved = await kvGet('target');
    if (saved && saved.kind === 'onedrive') return saved;
    const p = await native.getLastPath();
    return p ? { kind: 'native', path: p, name: p.split(/[\\/]/).pop() } : null;
  }
  return (await kvGet('target')) || null;
}

// ---------- open ----------
function pickWithInput() {
  return new Promise((resolve) => {
    const inp = document.createElement('input');
    inp.type = 'file';
    // No "accept" filter: iOS greys out unknown extensions like .talawolk.
    inp.style.display = 'none';
    document.body.appendChild(inp);
    inp.addEventListener('change', async () => {
      const f = inp.files && inp.files[0];
      inp.remove();
      if (!f) return resolve(null);
      resolve({ bytes: new Uint8Array(await f.arrayBuffer()), target: { kind: 'none', name: f.name } });
    });
    inp.addEventListener('cancel', () => { inp.remove(); resolve(null); });
    inp.click();
  });
}

export async function pickOpen() {
  if (native) {
    const r = await native.openFile();
    if (!r) return null;
    return { bytes: new Uint8Array(r.bytes), target: { kind: 'native', path: r.path, name: r.path.split(/[\\/]/).pop() } };
  }
  if (hasFsAccess) {
    try {
      const [handle] = await window.showOpenFilePicker({ multiple: false });
      const f = await handle.getFile();
      return { bytes: new Uint8Array(await f.arrayBuffer()), target: { kind: 'handle', handle, name: f.name } };
    } catch (e) {
      if (e.name === 'AbortError') return null;
      // Some embedded contexts forbid the picker: fall back.
    }
  }
  return pickWithInput();
}

/** Re-read a remembered target. May need a user gesture for permission. */
export async function readTarget(t) {
  if (t.kind === 'native') return new Uint8Array(await native.readFile(t.path));
  if (t.kind === 'handle') {
    if ((await t.handle.queryPermission({ mode: 'readwrite' })) !== 'granted'
      && (await t.handle.requestPermission({ mode: 'readwrite' })) !== 'granted') {
      throw new Error('Permission to open the file was not given.');
    }
    return new Uint8Array(await (await t.handle.getFile()).arrayBuffer());
  }
  return null;
}

// ---------- save ----------
export function canSaveInPlace(t) { return !!t && (t.kind === 'native' || t.kind === 'handle'); }

export async function writeTarget(t, bytes) {
  if (t.kind === 'native') { await native.writeFile(t.path, bytes); return; }
  if (t.kind === 'handle') {
    if ((await t.handle.queryPermission({ mode: 'readwrite' })) !== 'granted') {
      const p = await t.handle.requestPermission({ mode: 'readwrite' });
      if (p !== 'granted') throw new Error('Permission to save the file was not given.');
    }
    const w = await t.handle.createWritable();
    await w.write(bytes);
    await w.close();
    return;
  }
  throw new Error('This file cannot be saved in place.');
}

/** Ask where to save. Returns a target, or null if cancelled. */
export async function pickSaveAs(bytes, suggestedName) {
  if (!suggestedName.endsWith(FILE_EXT)) suggestedName += FILE_EXT;
  if (native) {
    const path = await native.saveAs(bytes, suggestedName);
    return path ? { kind: 'native', path, name: path.split(/[\\/]/).pop() } : null;
  }
  if (hasFsAccess) {
    try {
      const handle = await window.showSaveFilePicker({ suggestedName });
      const t = { kind: 'handle', handle, name: handle.name };
      await writeTarget(t, bytes);
      return t;
    } catch (e) {
      if (e.name === 'AbortError') return null;
    }
  }
  await downloadCopy(bytes, suggestedName);
  return { kind: 'none', name: suggestedName };
}

/** iPad/Android: hand a copy to the share sheet ("Save to Files"), or download it. */
export async function downloadCopy(bytes, name, mime = 'application/octet-stream') {
  const file = new File([bytes], name, { type: mime });
  const isTouch = matchMedia('(pointer: coarse)').matches;
  if (isTouch && navigator.canShare && navigator.canShare({ files: [file] })) {
    try { await navigator.share({ files: [file], title: name }); return 'shared'; } catch (e) {
      if (e.name === 'AbortError') return 'cancelled';
    }
  }
  const url = URL.createObjectURL(file);
  const a = document.createElement('a');
  a.href = url; a.download = name;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 30_000);
  return 'downloaded';
}
