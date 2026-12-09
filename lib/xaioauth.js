'use strict';
// Sign in to Grok with a SuperGrok subscription (no API key): xAI's standard device-code login,
// the same one xAI's own Grok command-line tool uses. Tokens live in secrets/<id>.json (gitignored).
const fs = require('fs');
const path = require('path');

const ISSUER = 'https://auth.x.ai';
const CLIENT_ID = 'b1a00492-073a-47ea-816f-4c329264a828';
const SCOPE = 'openid profile email offline_access grok-cli:access api:access';
const BASE_URL = 'https://api.x.ai/v1';
const form = (o) => new URLSearchParams(o).toString();
const FORM = { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' };

const file = (root, id) => path.join(root, 'secrets', `${id}.json`);
function load(root, id) { try { return JSON.parse(fs.readFileSync(file(root, id), 'utf8')); } catch { return {}; } }
function save(root, id, patch) {
  const f = file(root, id);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, JSON.stringify({ ...load(root, id), ...patch }, null, 2));
}

async function discover() {
  const r = await fetch(`${ISSUER}/.well-known/openid-configuration`);
  const d = await r.json();
  for (const k of ['token_endpoint']) if (!String(d[k] || '').startsWith(ISSUER)) throw new Error('unexpected xAI sign-in endpoint');
  return d;
}

function keep(root, id, p, tokenEndpoint, oldRefresh) {
  save(root, id, { oauth: {
    access: p.access_token, refresh: p.refresh_token || oldRefresh,
    expiresAt: Date.now() + (Number(p.expires_in) || 3600) * 1000, tokenEndpoint,
  } });
}

// Interactive: prints a link + code, waits for approval in the browser.
async function login(root, id, say = console.log, onCode = () => {}) {
  const disc = await discover();
  const dr = await fetch(`${ISSUER}/oauth2/device/code`, { method: 'POST', headers: FORM, body: form({ client_id: CLIENT_ID, scope: SCOPE }) });
  if (!dr.ok) throw new Error(`xAI sign-in request failed (HTTP ${dr.status}) ${await dr.text()}`);
  const d = await dr.json();
  onCode({ url: d.verification_uri_complete || d.verification_uri, code: d.user_code });
  say(`Open: ${d.verification_uri_complete || d.verification_uri}\nCode: ${d.user_code}\nWaiting for you to approve...`);
  let wait = Math.max(1, Number(d.interval) || 5);
  const end = Date.now() + (Number(d.expires_in) || 600) * 1000;
  while (Date.now() < end) {
    await new Promise((r) => setTimeout(r, wait * 1000));
    const tr = await fetch(disc.token_endpoint, { method: 'POST', headers: FORM, body: form({ grant_type: 'urn:ietf:params:oauth:grant-type:device_code', client_id: CLIENT_ID, device_code: d.device_code }) });
    const p = await tr.json().catch(() => ({}));
    if (tr.ok && p.access_token) { keep(root, id, p, disc.token_endpoint); return; }
    if (p.error === 'authorization_pending') continue;
    if (p.error === 'slow_down') { wait += 5; continue; }
    throw new Error(`xAI sign-in failed: ${p.error_description || p.error || tr.status}`);
  }
  throw new Error('Timed out waiting for approval.');
}

// Returns a valid access token, refreshing it when it is about to expire.
async function accessToken(root, id) {
  const o = load(root, id).oauth;
  if (!o?.access) throw new Error(`not signed in to Grok. Run: node tools/ai-connect.js grok-login --id ${id}`);
  if (Date.now() < o.expiresAt - 60000) return o.access;
  const disc = o.tokenEndpoint ? { token_endpoint: o.tokenEndpoint } : await discover();
  if (!String(disc.token_endpoint).startsWith(ISSUER)) throw new Error('unexpected xAI sign-in endpoint');
  const r = await fetch(disc.token_endpoint, { method: 'POST', headers: FORM, body: form({ grant_type: 'refresh_token', client_id: CLIENT_ID, refresh_token: o.refresh }) });
  const p = await r.json().catch(() => ({}));
  if (!r.ok || !p.access_token) {
    if (r.status === 403) throw new Error('xAI says this account is not allowed API access (subscription tier).');
    throw new Error(`Grok sign-in expired. Run: node tools/ai-connect.js grok-login --id ${id}`);
  }
  keep(root, id, p, disc.token_endpoint, o.refresh);
  return p.access_token;
}

module.exports = { login, accessToken, BASE_URL };
