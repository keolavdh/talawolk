// Talawolk — Windows desktop shell (Electron).
// Loads the same web app from ../web (or resources/app/web when packaged) and gives it
// real file access: open, save in place (atomically, with a .bak), and save as.

const { app, BrowserWindow, ipcMain, dialog, protocol, net, shell, Menu, safeStorage, session } = require('electron');
const crypto = require('crypto');
const path = require('path');
const fs = require('fs');
const { pathToFileURL } = require('url');

const WEB_DIR = fs.existsSync(path.join(__dirname, 'web')) ? path.join(__dirname, 'web') : path.join(__dirname, '..', 'web');
const STATE_FILE = () => path.join(app.getPath('userData'), 'state.json');
const FILTERS = [{ name: 'Talawolk', extensions: ['talawolk'] }, { name: 'All files', extensions: ['*'] }];

protocol.registerSchemesAsPrivileged([
  { scheme: 'app', privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true } },
]);

function readState() { try { return JSON.parse(fs.readFileSync(STATE_FILE(), 'utf8')); } catch { return {}; } }
function writeState(s) { try { fs.writeFileSync(STATE_FILE(), JSON.stringify(s)); } catch { /* ignore */ } }
function rememberPath(p) { writeState({ ...readState(), lastPath: p }); }

const backedUp = new Set();
function atomicWrite(file, bytes) {
  // Keep one backup of the file as it was before this session's first save.
  if (!backedUp.has(file) && fs.existsSync(file)) {
    try { fs.copyFileSync(file, file + '.bak'); } catch { /* ignore */ }
    backedUp.add(file);
  }
  const tmp = `${file}.saving-${process.pid}`;
  fs.writeFileSync(tmp, Buffer.from(bytes));
  fs.renameSync(tmp, file);
}

let win;
let allowClose = false;

function createWindow() {
  const st = readState();
  win = new BrowserWindow({
    width: st.width || 1280, height: st.height || 860, minWidth: 380, minHeight: 500,
    title: 'Talawolk', backgroundColor: '#f4f5f8', autoHideMenuBar: true,
    icon: path.join(WEB_DIR, 'icons', 'icon.ico'),
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false, sandbox: true, spellcheck: true },
  });
  if (st.maximized) win.maximize();
  win.loadURL('app://journal/index.html');

  // Links in entries open in the default browser; nothing navigates the app window away.
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (e, url) => { if (!url.startsWith('app://')) { e.preventDefault(); if (/^https?:\/\//.test(url)) shell.openExternal(url); } });

  // Spell-check suggestions in the right-click menu.
  win.webContents.on('context-menu', (_e, params) => {
    const items = params.dictionarySuggestions.map((s) => ({ label: s, click: () => win.webContents.replaceMisspelling(s) }));
    if (params.isEditable) items.push(...(items.length ? [{ type: 'separator' }] : []), { role: 'cut' }, { role: 'copy' }, { role: 'paste' }, { role: 'selectAll' });
    else if (params.selectionText) items.push({ role: 'copy' });
    if (items.length) Menu.buildFromTemplate(items).popup();
  });

  // Let the page save before the window closes.
  win.on('close', (e) => {
    const b = win.getNormalBounds();
    writeState({ ...readState(), width: b.width, height: b.height, maximized: win.isMaximized() });
    if (allowClose) return;
    e.preventDefault();
    win.webContents.send('before-close');
    setTimeout(() => { allowClose = true; win.close(); }, 4000); // safety net
  });
}

ipcMain.on('ready-to-close', () => { allowClose = true; if (win) win.close(); });

ipcMain.handle('open-file', async () => {
  const r = await dialog.showOpenDialog(win, { title: 'Open journal', properties: ['openFile'], filters: FILTERS });
  if (r.canceled || !r.filePaths[0]) return null;
  const p = r.filePaths[0];
  rememberPath(p);
  return { path: p, bytes: fs.readFileSync(p) };
});
ipcMain.handle('read-file', async (_e, p) => fs.readFileSync(p));
ipcMain.handle('write-file', async (_e, p, bytes) => { atomicWrite(p, bytes); });
ipcMain.handle('save-as', async (_e, bytes, suggested) => {
  const isJournal = suggested.endsWith('.talawolk');
  const r = await dialog.showSaveDialog(win, {
    title: isJournal ? 'Save journal' : 'Export',
    defaultPath: path.join(app.getPath('documents'), suggested),
    filters: isJournal ? FILTERS : [{ name: 'SQLite database', extensions: ['sqlite'] }],
  });
  if (r.canceled || !r.filePath) return null;
  atomicWrite(r.filePath, bytes);
  if (isJournal) rememberPath(r.filePath);
  return r.filePath;
});
ipcMain.handle('get-last-path', async () => {
  const p = readState().lastPath;
  return p && fs.existsSync(p) ? p : null;
});
ipcMain.handle('forget-last-path', async () => { const s = readState(); delete s.lastPath; writeState(s); });

// ---------------------------------------------------------------- OneDrive
// Sign-in runs in its own window; tokens never reach the web page except short-lived
// access tokens. The refresh token is stored encrypted with Windows DPAPI (safeStorage).
const AUTH = 'https://login.microsoftonline.com/common/oauth2/v2.0';
const NATIVE_REDIRECT = 'https://login.microsoftonline.com/common/oauth2/nativeclient';
const SCOPES = 'openid profile offline_access Files.ReadWrite.AppFolder';
const TOKEN_FILE = () => path.join(app.getPath('userData'), 'onedrive.dat');
const ALLOWED_HOSTS = /(^|\.)(microsoft\.com|microsoftonline\.com|1drv\.com|1drv\.ms|sharepoint\.com|onedrive\.com|onedrive\.live\.com|live\.com|livefilestore\.com|microsoftpersonalcontent\.com)$/i;

function loadTokens() {
  try {
    const raw = fs.readFileSync(TOKEN_FILE());
    const txt = safeStorage.isEncryptionAvailable() ? safeStorage.decryptString(raw) : raw.toString('utf8');
    return JSON.parse(txt);
  } catch { return null; }
}
function saveTokens(t) {
  const txt = JSON.stringify(t);
  fs.writeFileSync(TOKEN_FILE(), safeStorage.isEncryptionAvailable() ? safeStorage.encryptString(txt) : Buffer.from(txt));
}
function idAccount(idToken) {
  try {
    const p = JSON.parse(Buffer.from(idToken.split('.')[1], 'base64url').toString('utf8'));
    return { name: p.name || '', username: p.preferred_username || p.email || '' };
  } catch { return null; }
}
async function tokenRequest(params) {
  const res = await net.fetch(`${AUTH}/token`, {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(params).toString(),
  });
  return { status: res.status, body: await res.json().catch(() => ({})) };
}
function storeFrom(clientId, t, prev = {}) {
  const rec = {
    clientId, access: t.access_token, accessExp: Date.now() + (Number(t.expires_in) || 3600) * 1000,
    refresh: t.refresh_token || prev.refresh, account: (t.id_token && idAccount(t.id_token)) || prev.account || null,
  };
  saveTokens(rec);
  return rec;
}

ipcMain.handle('od-sign-in', async (_e, clientId) => {
  const verifier = crypto.randomBytes(48).toString('base64url');
  const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
  const state = crypto.randomBytes(16).toString('base64url');
  const q = new URLSearchParams({
    client_id: clientId, response_type: 'code', redirect_uri: NATIVE_REDIRECT, response_mode: 'query', scope: SCOPES,
    state, code_challenge: challenge, code_challenge_method: 'S256', prompt: 'select_account',
  });
  const result = await new Promise((resolve) => {
    const w = new BrowserWindow({
      parent: win, modal: true, width: 520, height: 720, title: 'Sign in to OneDrive', autoHideMenuBar: true,
      webPreferences: { partition: 'persist:onedrive-login', sandbox: true, contextIsolation: true },
    });
    let done = false;
    const check = (url) => {
      if (done || !url.startsWith(NATIVE_REDIRECT)) return false;
      done = true;
      const u = new URL(url);
      resolve({ code: u.searchParams.get('code'), state: u.searchParams.get('state'), error: u.searchParams.get('error_description') || u.searchParams.get('error') });
      setImmediate(() => w.destroy());
      return true;
    };
    w.webContents.on('will-redirect', (ev, url) => { if (check(url)) ev.preventDefault(); });
    w.webContents.on('will-navigate', (ev, url) => { if (check(url)) ev.preventDefault(); });
    w.webContents.on('did-navigate', (_ev, url) => check(url));
    w.webContents.setWindowOpenHandler(({ url }) => { shell.openExternal(url); return { action: 'deny' }; });
    w.on('closed', () => { if (!done) resolve(null); });
    w.loadURL(`${AUTH}/authorize?${q}`);
  });
  if (!result) return null;
  if (result.error || result.state !== state || !result.code) throw new Error(result.error || 'Sign-in failed.');
  const r = await tokenRequest({ client_id: clientId, grant_type: 'authorization_code', code: result.code, redirect_uri: NATIVE_REDIRECT, code_verifier: verifier, scope: SCOPES });
  if (r.status !== 200 || !r.body.access_token) throw new Error(r.body.error_description || 'Sign-in failed.');
  return storeFrom(clientId, r.body).account || { name: 'OneDrive', username: '' };
});

ipcMain.handle('od-token', async (_e, clientId) => {
  const t = loadTokens();
  if (!t || t.clientId !== clientId || !t.refresh) return null;
  if (t.access && t.accessExp - 120000 > Date.now()) return t.access;
  try {
    const r = await tokenRequest({ client_id: clientId, grant_type: 'refresh_token', refresh_token: t.refresh, scope: SCOPES });
    if (r.status !== 200 || !r.body.access_token) {
      if (r.status === 400) { try { fs.unlinkSync(TOKEN_FILE()); } catch { /* ignore */ } }
      return null;
    }
    return storeFrom(clientId, r.body, t).access;
  } catch { throw new Error('offline'); }
});
ipcMain.handle('od-account', async (_e, clientId) => {
  const t = loadTokens();
  return t && t.clientId === clientId && t.refresh ? (t.account || { name: 'OneDrive', username: '' }) : null;
});
ipcMain.handle('od-sign-out', async () => {
  try { fs.unlinkSync(TOKEN_FILE()); } catch { /* ignore */ }
  await session.fromPartition('persist:onedrive-login').clearStorageData();
});

// Network requests for the page, limited to Microsoft/OneDrive hosts.
ipcMain.handle('http', async (_e, { url, method = 'GET', headers = {}, body }) => {
  const u = new URL(url);
  if (u.protocol !== 'https:' || !ALLOWED_HOSTS.test(u.hostname)) throw new Error(`Blocked request to ${u.hostname}`);
  let res;
  try {
    res = await net.fetch(url, { method, headers, body: body == null ? undefined : (typeof body === 'string' ? body : Buffer.from(body)) });
  } catch { throw new Error('offline'); }
  const h = {}; res.headers.forEach((v, k) => { h[k] = v; });
  return { status: res.status, headers: h, body: Buffer.from(await res.arrayBuffer()) };
});

if (!app.requestSingleInstanceLock()) app.quit();
app.on('second-instance', () => { if (win) { if (win.isMinimized()) win.restore(); win.focus(); } });

app.whenReady().then(() => {
  protocol.handle('app', (req) => {
    const { pathname } = new URL(req.url);
    const file = path.normalize(path.join(WEB_DIR, decodeURIComponent(pathname)));
    if (!file.startsWith(WEB_DIR)) return new Response('Not found', { status: 404 });
    return net.fetch(pathToFileURL(file).toString());
  });
  Menu.setApplicationMenu(null);
  createWindow();
});
app.on('window-all-closed', () => app.quit());
