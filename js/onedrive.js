// OneDrive sync transport: Microsoft sign-in (OAuth 2.0 + PKCE) and the app folder.
//
// The app asks only for Files.ReadWrite.AppFolder, so it can see nothing in your OneDrive
// except its own folder (OneDrive → Apps → <your app name>). The journal is encrypted
// before it is uploaded.
//
// Web/tablets: sign-in is a full-page redirect to Microsoft and back (works in installed
//   home-screen apps). Microsoft limits browser sign-ins to 24 hours, so the app quietly
//   renews it when you open it.
// Windows app: sign-in happens in a small window run by the desktop shell, which stores
//   the token encrypted with Windows' own data protection.

import * as cfg from '../config.js';
import { kvGet, kvSet, kvDel } from './files.js';

const native = window.journalNative || null;
const SCOPES = 'openid profile offline_access Files.ReadWrite.AppFolder';
const CHUNK = 320 * 1024 * 16; // 5 MiB; upload chunks must be multiples of 320 KiB

export class NeedSignIn extends Error { constructor() { super('Sign in to OneDrive to sync.'); } }
export class Conflict extends Error { constructor() { super('The OneDrive copy changed.'); } }
export class NotFound extends Error { constructor() { super('Not found in OneDrive.'); } }

// ---------------------------------------------------------------- config
export function clientId() {
  let v = '';
  try { v = localStorage.getItem('talawolk-od-client') || ''; } catch { /* ignore */ }
  return (v || cfg.ONEDRIVE_CLIENT_ID || '').trim();
}
export function setClientId(id) {
  try { localStorage.setItem('talawolk-od-client', id.trim()); } catch { /* ignore */ }
}
export const isConfigured = () => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(clientId());

/** The address to register as a "Single-page application" redirect URI. */
export function redirectUri() {
  return location.origin + location.pathname.replace(/index\.html$/, '');
}

// ---------------------------------------------------------------- HTTP
async function http(url, { method = 'GET', headers = {}, body } = {}) {
  if (native) {
    const r = await native.http({ url, method, headers, body });
    return { status: r.status, headers: r.headers, bytes: new Uint8Array(r.body) };
  }
  let res;
  try {
    res = await fetch(url, { method, headers, body, cache: 'no-store' });
  } catch {
    throw new Error('offline');
  }
  const h = {}; res.headers.forEach((v, k) => { h[k] = v; });
  return { status: res.status, headers: h, bytes: new Uint8Array(await res.arrayBuffer()) };
}
const json = (r) => { try { return JSON.parse(new TextDecoder().decode(r.bytes)); } catch { return {}; } };

// ---------------------------------------------------------------- tokens (web)
const b64url = (bytes) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
function parseIdToken(t) {
  try {
    const p = JSON.parse(decodeURIComponent(escape(atob(t.split('.')[1].replace(/-/g, '+').replace(/_/g, '/')))));
    return { name: p.name || '', username: p.preferred_username || p.email || '' };
  } catch { return null; }
}

async function storeTokens(t, prev = {}) {
  const now = Date.now();
  const rec = {
    clientId: clientId(),
    access: t.access_token,
    accessExp: now + (Number(t.expires_in) || 3600) * 1000,
    refresh: t.refresh_token || prev.refresh,
    // Browser (SPA) refresh tokens last 24 hours from the original sign-in.
    refreshExp: t.refresh_token ? now + 23.5 * 3600 * 1000 : prev.refreshExp,
    account: (t.id_token && parseIdToken(t.id_token)) || prev.account || null,
  };
  await kvSet('od-tokens', rec);
  return rec;
}

/** Start a web sign-in. The page navigates away and comes back with ?code=… */
export async function beginWebSignIn({ silent = false, intent = '' } = {}) {
  const verifier = b64url(crypto.getRandomValues(new Uint8Array(48)));
  const challenge = b64url(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier))));
  const state = b64url(crypto.getRandomValues(new Uint8Array(16)));
  sessionStorage.setItem('od-pkce', JSON.stringify({ verifier, state, intent, silent, redirect: redirectUri() }));
  const q = new URLSearchParams({
    client_id: clientId(), response_type: 'code', redirect_uri: redirectUri(), response_mode: 'query',
    scope: SCOPES, state, code_challenge: challenge, code_challenge_method: 'S256',
  });
  if (silent) q.set('prompt', 'none');
  else q.set('prompt', 'select_account');
  location.assign(`${cfg.AUTH_BASE}/authorize?${q}`);
}

/**
 * Call once at start-up. If the page is returning from Microsoft sign-in, finishes it.
 * Returns { intent, error } when a sign-in was handled, otherwise null.
 */
export async function completeWebSignInIfReturning() {
  if (native) return null;
  const url = new URL(location.href);
  const code = url.searchParams.get('code'), err = url.searchParams.get('error');
  const state = url.searchParams.get('state');
  if (!code && !err) return null;
  history.replaceState(null, '', redirectUri() + url.hash);
  let saved = null;
  try { saved = JSON.parse(sessionStorage.getItem('od-pkce') || 'null'); } catch { /* ignore */ }
  sessionStorage.removeItem('od-pkce');
  if (!saved || saved.state !== state) return { intent: '', error: 'The sign-in could not be verified. Please try again.' };
  if (err) {
    const quiet = saved.silent && /login_required|interaction_required|consent_required/.test(err);
    return { intent: saved.intent, error: quiet ? 'silent' : (url.searchParams.get('error_description') || err) };
  }
  const r = await http(`${cfg.AUTH_BASE}/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: clientId(), grant_type: 'authorization_code', code, redirect_uri: saved.redirect,
      code_verifier: saved.verifier, scope: SCOPES,
    }).toString(),
  });
  const t = json(r);
  if (r.status !== 200 || !t.access_token) return { intent: saved.intent, error: t.error_description || 'Sign-in failed.' };
  await storeTokens(t);
  return { intent: saved.intent, error: null };
}

async function webToken() {
  const rec = await kvGet('od-tokens');
  if (!rec || rec.clientId !== clientId()) return null;
  if (rec.access && rec.accessExp - 120_000 > Date.now()) return rec.access;
  if (!rec.refresh || (rec.refreshExp && rec.refreshExp < Date.now())) return null;
  const r = await http(`${cfg.AUTH_BASE}/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: clientId(), grant_type: 'refresh_token', refresh_token: rec.refresh, scope: SCOPES }).toString(),
  });
  const t = json(r);
  if (r.status !== 200 || !t.access_token) {
    if (r.status === 400) await kvDel('od-tokens');
    return null;
  }
  return (await storeTokens(t, rec)).access;
}

// ---------------------------------------------------------------- public auth API
/** Signed-in account { name, username } or null. */
export async function account() {
  if (native) return native.odAccount(clientId());
  const rec = await kvGet('od-tokens');
  if (!rec || rec.clientId !== clientId() || !rec.refresh) return null;
  return rec.account || { name: 'OneDrive', username: '' };
}

/** True when a browser sign-in has expired and should be renewed by a redirect. */
export async function webSignInStale() {
  if (native) return false;
  const rec = await kvGet('od-tokens');
  if (!rec || rec.clientId !== clientId() || !rec.refresh) return false;
  return !!rec.refreshExp && rec.refreshExp < Date.now() + 60_000;
}

/** Desktop: opens a sign-in window. Web: navigates away (returns a never-settling promise). */
export async function signIn(intent = '') {
  if (native) {
    const a = await native.odSignIn(clientId());
    if (!a) throw new Error('Sign-in was cancelled.');
    return a;
  }
  await beginWebSignIn({ intent });
  return new Promise(() => {});
}

export async function signOut() {
  if (native) await native.odSignOut();
  else await kvDel('od-tokens');
}

async function token() {
  const t = native ? await native.odToken(clientId()) : await webToken();
  if (!t) throw new NeedSignIn();
  return t;
}

async function graph(path, opts = {}) {
  const t = await token();
  const r = await http(`${cfg.GRAPH_BASE}${path}`, { ...opts, headers: { Authorization: `Bearer ${t}`, ...(opts.headers || {}) } });
  if (r.status === 401) throw new NeedSignIn();
  return r;
}

const itemPath = (name) => `/me/drive/special/approot:/${encodeURIComponent(name)}`;

// ---------------------------------------------------------------- files
/** Journal files in the app folder. */
export async function listJournals() {
  const r = await graph('/me/drive/special/approot/children?$top=200');
  if (r.status !== 200) throw new Error(`OneDrive error ${r.status}`);
  return (json(r).value || [])
    .filter((x) => x.file && /\.talawolk$/i.test(x.name))
    .map((x) => ({ id: x.id, name: x.name, size: x.size, modified: x.lastModifiedDateTime, eTag: x.eTag }));
}

/** Metadata for a file by name: { id, eTag, size, downloadUrl } or null if missing. */
export async function stat(name) {
  const r = await graph(itemPath(name));
  if (r.status === 404) return null;
  if (r.status !== 200) throw new Error(`OneDrive error ${r.status}`);
  const j = json(r);
  return { id: j.id, eTag: j.eTag, size: j.size, downloadUrl: j['@microsoft.graph.downloadUrl'] };
}

export async function download(name) {
  const meta = await stat(name);
  if (!meta) throw new NotFound();
  let r;
  if (meta.downloadUrl) r = await http(meta.downloadUrl);
  else r = await graph(`/me/drive/items/${meta.id}/content`);
  if (r.status !== 200) throw new Error(`Download failed (${r.status})`);
  return { bytes: r.bytes, eTag: meta.eTag };
}

/**
 * Upload bytes. ifMatch: the eTag we expect to replace (null = file must not exist yet).
 * Throws Conflict if OneDrive has a different version. Returns the new eTag.
 */
export async function upload(name, bytes, ifMatch) {
  const headers = { 'Content-Type': 'application/json' };
  if (ifMatch) headers['If-Match'] = ifMatch;
  const s = await graph(`${itemPath(name)}:/createUploadSession`, {
    method: 'POST', headers,
    body: JSON.stringify({ item: { '@microsoft.graph.conflictBehavior': ifMatch ? 'replace' : 'fail' } }),
  });
  if (s.status === 412 || s.status === 409) throw new Conflict();
  if (s.status !== 200) throw new Error(`Upload failed (${s.status})`);
  const { uploadUrl } = json(s);
  let last = null;
  for (let off = 0; off < bytes.length || off === 0; off += CHUNK) {
    const part = bytes.subarray(off, Math.min(off + CHUNK, bytes.length));
    last = await http(uploadUrl, {
      method: 'PUT',
      headers: { 'Content-Range': `bytes ${off}-${off + part.length - 1}/${bytes.length}` },
      body: part,
    });
    if (last.status === 412 || last.status === 409) throw new Conflict();
    if (![200, 201, 202].includes(last.status)) throw new Error(`Upload failed (${last.status})`);
    if (bytes.length === 0) break;
  }
  const item = json(last);
  return item.eTag || (await stat(name))?.eTag;
}
