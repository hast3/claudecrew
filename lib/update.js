'use strict';
// Update check and self-update. Checks the latest GitHub release (unauthenticated, quiet on failure)
// and can update this install in place: `git` if it is a clone, otherwise the release zip overlaid.
// Never touches the user's own files (see KEEP).
const fs = require('fs');
const path = require('path');
const http = require('http');
const https = require('https');
const { execFile } = require('child_process');

const CHECK_EVERY_MS = 6 * 60 * 60 * 1000;
// Top-level names an update must never overwrite or delete.
const KEEP = (name) => ['crew.config.json', 'data', 'workspace', 'node_modules', '.git', '.env'].includes(name)
  || name.startsWith('.env.') || name.includes('.bak') || name.includes('secrets');

function parse(v) {
  const m = /^v?(\d+)\.(\d+)\.(\d+)/.exec(String(v || '').trim());
  return m ? [+m[1], +m[2], +m[3]] : null;
}
function newer(a, b) { // is a newer than b
  const x = parse(a), y = parse(b);
  if (!x || !y) return false;
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] > y[i];
  return false;
}

function get(url, { json = false, redirects = 5 } = {}) {
  return new Promise((resolve, reject) => {
    const req = (url.startsWith('http:') ? http : https).get(url, { headers: { 'User-Agent': 'claude-crew-updater', Accept: json ? 'application/vnd.github+json' : '*/*' }, timeout: 20000 }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location && redirects > 0) {
        res.resume();
        return resolve(get(new URL(res.headers.location, url).toString(), { json, redirects: redirects - 1 }));
      }
      if (res.statusCode !== 200) { res.resume(); return reject(new Error(`HTTP ${res.statusCode}`)); }
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve(json ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : Buffer.concat(chunks)));
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
  });
}

function run(cmd, args, opts = {}) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { windowsHide: true, timeout: 180000, maxBuffer: 8 * 1024 * 1024, ...opts }, (err, stdout, stderr) => {
      if (err) return reject(new Error((String(stderr || stdout || err.message)).trim().split('\n').slice(-3).join(' ')));
      resolve(String(stdout).trim());
    });
  });
}

function createUpdater({ root, dataDir, repo, supervised, log = () => {} }) {
  const readVersion = () => {
    try { return JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).version || '0.0.0'; } catch { return '0.0.0'; }
  };
  const info = { current: readVersion(), latest: null, available: false, url: null, checkedAt: null, error: null, busy: false, updatedTo: null };
  // CREW_UPDATE_API lets tests point at a local fake of the GitHub API.
  const apiBase = process.env.CREW_UPDATE_API || 'https://api.github.com';
  let timer = null;

  async function check() {
    try {
      const rel = await get(`${apiBase}/repos/${repo}/releases/latest`, { json: true });
      info.current = readVersion();
      info.latest = String(rel.tag_name || '').replace(/^v/, '') || null;
      info.url = rel.html_url || `https://github.com/${repo}/releases`;
      info.available = !info.updatedTo && newer(info.latest, info.current);
      info.error = null;
    } catch (err) {
      info.error = err.message; // offline, private repo or rate limited: stay quiet
    }
    info.checkedAt = Date.now();
    return info;
  }

  function start() {
    check();
    timer = setInterval(check, CHECK_EVERY_MS);
    timer.unref();
  }

  const isGit = () => fs.existsSync(path.join(root, '.git'));

  async function viaGit(tag) {
    const before = fs.readFileSync(path.join(root, 'package.json'), 'utf8');
    await run('git', ['fetch', '--tags', 'origin'], { cwd: root });
    // Fast-forward to the release itself (not whatever main holds), so users get what was announced.
    await run('git', ['merge', '--ff-only', `refs/tags/${tag}`], { cwd: root });
    const after = fs.readFileSync(path.join(root, 'package.json'), 'utf8');
    if (before !== after) {
      const p = (s) => { try { const j = JSON.parse(s); return JSON.stringify([j.dependencies, j.devDependencies]); } catch { return s; } };
      if (p(before) !== p(after)) await run(process.platform === 'win32' ? 'npm.cmd' : 'npm', ['install', '--omit=dev'], { cwd: root, shell: process.platform === 'win32' });
    }
  }

  async function extract(zipFile, dest) {
    fs.mkdirSync(dest, { recursive: true });
    const attempts = [['tar', ['-xf', zipFile, '-C', dest]], ['unzip', ['-q', '-o', zipFile, '-d', dest]]];
    if (process.platform === 'win32') attempts.push(['powershell.exe', ['-NoProfile', '-Command', `Expand-Archive -LiteralPath '${zipFile}' -DestinationPath '${dest}' -Force`]]);
    let last;
    for (const [cmd, args] of attempts) {
      try { await run(cmd, args); return; } catch (err) { last = err; }
    }
    throw new Error(`could not unpack the download (${last.message})`);
  }

  async function viaZip(tag) {
    const tmp = path.join(dataDir, 'update-tmp');
    fs.rmSync(tmp, { recursive: true, force: true });
    fs.mkdirSync(tmp, { recursive: true });
    try {
      const zipUrl = process.env.CREW_UPDATE_ZIP || `https://github.com/${repo}/archive/refs/tags/${tag}.zip`;
      const zipFile = path.join(tmp, 'release.zip');
      fs.writeFileSync(zipFile, await get(zipUrl));
      const out = path.join(tmp, 'out');
      await extract(zipFile, out);
      const tops = fs.readdirSync(out);
      const src = tops.length === 1 && fs.statSync(path.join(out, tops[0])).isDirectory() ? path.join(out, tops[0]) : out;
      if (!fs.existsSync(path.join(src, 'server.js'))) throw new Error('the download did not look like Claude Crew');
      for (const name of fs.readdirSync(src)) {
        if (KEEP(name)) continue;
        if (supervised && name === 'run-crew.cmd') continue; // that script is running right now
        fs.cpSync(path.join(src, name), path.join(root, name), { recursive: true, force: true });
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }

  async function apply() {
    if (info.busy) throw new Error('an update is already running');
    await check();
    if (!info.available) throw new Error(info.error ? `can't reach GitHub (${info.error})` : 'already up to date');
    info.busy = true;
    const tag = `v${info.latest}`;
    try {
      if (isGit()) await viaGit(tag); else await viaZip(tag);
      info.updatedTo = info.latest;
      info.available = false;
      info.current = readVersion();
      log(`Updated to ${info.latest}`);
      return { ok: true, version: info.latest, restarting: !!supervised };
    } finally {
      info.busy = false;
    }
  }

  // Worker auto-update: take a zip of the hub's code, check it, keep the old files, overlay, and leave a
  // "pending" note. The caller restarts. confirm() (first good check-in) drops the backup; a bad start rolls back.
  async function applyZip(buf) {
    if (info.busy) throw new Error('an update is already running');
    info.busy = true;
    const tmp = path.join(dataDir, 'update-tmp');
    try {
      fs.rmSync(tmp, { recursive: true, force: true });
      fs.mkdirSync(tmp, { recursive: true });
      const zipFile = path.join(tmp, 'hub.zip');
      fs.writeFileSync(zipFile, buf);
      const src = path.join(tmp, 'out');
      await extract(zipFile, src);
      if (!fs.existsSync(path.join(src, 'server.js'))) throw new Error('the download did not look like Claude Crew');
      const to = JSON.parse(fs.readFileSync(path.join(src, 'package.json'), 'utf8')).version;
      const from = readVersion();
      if (!newer(to, from)) throw new Error(`hub code is ${to}, not newer than ${from}`);
      // The checks: every script in the new code must at least parse before anything is touched.
      const scripts = ['server.js', ...['lib', 'tools'].flatMap((d) => (fs.existsSync(path.join(src, d)) ? fs.readdirSync(path.join(src, d)).filter((f) => f.endsWith('.js')).map((f) => `${d}/${f}`) : []))];
      for (const f of scripts) await run(process.execPath, ['--check', path.join(src, f)]);
      const names = fs.readdirSync(src).filter((n) => !KEEP(n) && n !== 'run-crew.cmd');
      const prev = path.join(dataDir, 'update-prev');
      fs.rmSync(prev, { recursive: true, force: true });
      fs.mkdirSync(prev, { recursive: true });
      const had = names.filter((n) => fs.existsSync(path.join(root, n)));
      for (const n of had) fs.cpSync(path.join(root, n), path.join(prev, n), { recursive: true });
      const oldPkg = fs.readFileSync(path.join(root, 'package.json'), 'utf8');
      fs.writeFileSync(pendingFile, JSON.stringify({ from, to, at: Date.now(), names, had, tries: 0 }));
      try {
        for (const n of names) fs.cpSync(path.join(src, n), path.join(root, n), { recursive: true, force: true });
        const deps = (s) => { try { const j = JSON.parse(s); return JSON.stringify([j.dependencies, j.devDependencies]); } catch { return s; } };
        if (deps(oldPkg) !== deps(fs.readFileSync(path.join(root, 'package.json'), 'utf8'))) await run(process.platform === 'win32' ? 'npm.cmd' : 'npm', ['install', '--omit=dev'], { cwd: root, shell: process.platform === 'win32' });
      } catch (e) { rollback(); throw e; }
      log(`Auto-update: files for ${from} -> ${to} installed; restarting to check in`);
      return { from, to };
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
      info.busy = false;
    }
  }

  const pendingFile = path.join(dataDir, 'update-pending.json');
  const doneFile = path.join(dataDir, 'update-done.json');
  function rollback() {
    let p; try { p = JSON.parse(fs.readFileSync(pendingFile, 'utf8')); } catch { return false; }
    const prev = path.join(dataDir, 'update-prev');
    for (const n of p.names) {
      fs.rmSync(path.join(root, n), { recursive: true, force: true });
      if (p.had.includes(n)) fs.cpSync(path.join(prev, n), path.join(root, n), { recursive: true });
    }
    fs.rmSync(pendingFile, { force: true });
    fs.rmSync(prev, { recursive: true, force: true });
    fs.writeFileSync(doneFile, JSON.stringify({ rolledBack: true, from: p.from, to: p.to, at: Date.now() }));
    log(`Auto-update to ${p.to} did not check in; rolled back to ${p.from}`);
    return true;
  }
  // First good check-in on the new version: keep it, drop the backup, remember it for the Machines panel.
  function confirm() {
    let p; try { p = JSON.parse(fs.readFileSync(pendingFile, 'utf8')); } catch { return; }
    fs.rmSync(pendingFile, { force: true });
    fs.rmSync(path.join(dataDir, 'update-prev'), { recursive: true, force: true });
    fs.writeFileSync(doneFile, JSON.stringify({ from: p.from, to: p.to, at: Date.now() }));
    log(`Auto-update: updated ${p.from} to ${p.to}`);
  }
  const lastUpdate = () => { try { return JSON.parse(fs.readFileSync(doneFile, 'utf8')); } catch { return null; } };
  const pending = () => fs.existsSync(pendingFile);

  return { start, check, apply, applyZip, rollback, confirm, lastUpdate, pending, status: () => ({ ...info }) };
}

// Called at the very top of server.js: a new version that keeps crashing before it can check in is rolled back.
function rollbackIfStuck(root, dataDir) {
  const f = path.join(dataDir, 'update-pending.json');
  let p; try { p = JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return; }
  p.tries = (p.tries || 0) + 1;
  fs.writeFileSync(f, JSON.stringify(p));
  return p.tries > 3 && createUpdater({ root, dataDir, repo: '', log: console.log }).rollback();
}

module.exports = { createUpdater, newer, rollbackIfStuck };
