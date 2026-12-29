'use strict';
// Machines + presence: which computers run Crew, and whether they are online right now.
// One Crew install is the hub. Other installs pair once with a short code, then send a
// small signed-in heartbeat every 30 s. A machine is "online" if the hub heard from it
// in the last 90 s. Stored in data/presence.json (hub) and data/presence-client.json (client).

const fs = require('fs');
const os = require('os');
const crypto = require('crypto');

const ONLINE_MS = 90e3;
const BEAT_MS = 30e3;
const PAIR_TTL = 10 * 60e3;
const sha = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');
const clean = (s, n = 80) => String(s || '').replace(/[^\w.\-@ ()]+/g, '').trim().slice(0, n);

function createPresence({ file, selfId, selfName, version }) {
  let db = { machines: {} };
  try { db = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { /* none yet */ }
  db.machines = db.machines || {};
  const save = () => fs.writeFileSync(file, JSON.stringify(db, null, 2));
  let pairing = null; // { code, exp }  (memory only: a restart cancels it)
  let fails = { n: 0, until: 0 };
  const hubInfo = { activity: '' };

  function newPairCode() {
    pairing = { code: crypto.randomBytes(4).toString('hex').toUpperCase(), exp: Date.now() + PAIR_TTL };
    return { code: pairing.code, expiresAt: pairing.exp };
  }

  function pair({ code, name, os: osName, version: v }) {
    if (Date.now() < fails.until) throw new Error('Too many wrong codes. Try again in a few minutes.');
    const ok = pairing && Date.now() < pairing.exp && String(code || '').toUpperCase() === pairing.code;
    if (!ok) {
      if (++fails.n >= 5) fails = { n: 0, until: Date.now() + 10 * 60e3 };
      throw new Error('That pairing code is wrong or expired.');
    }
    fails.n = 0;
    pairing = null; // one use
    const id = crypto.randomUUID();
    const secret = crypto.randomBytes(24).toString('base64url');
    db.machines[id] = {
      name: clean(name) || 'Computer', os: clean(osName), version: clean(v, 20), activity: '',
      pairedAt: Date.now(), lastSeen: Date.now(), secretHash: sha(secret),
    };
    save();
    return { id, secret };
  }

  function beat({ id, secret, name, os: osName, version: v, activity, dirs, updated }) {
    const m = db.machines[String(id)];
    const a = Buffer.from(sha(secret)), b = Buffer.from(m ? m.secretHash : sha('x'));
    if (!m || !crypto.timingSafeEqual(a, b)) throw new Error('unknown machine');
    m.lastSeen = Date.now();
    if (name) m.name = clean(name) || m.name;
    m.os = clean(osName) || m.os;
    m.version = clean(v, 20) || m.version;
    m.activity = clean(activity, 60);
    // Old workers send no dirs: stays undefined, which the panel reads as "too old to have the setting".
    if (Array.isArray(dirs)) m.dirs = dirs.slice(0, 50).map((d) => String(d).slice(0, 260));
    if (updated && updated.to) m.updated = { from: clean(updated.from, 20), to: clean(updated.to, 20), at: Number(updated.at) || 0, rolledBack: !!updated.rolledBack };
    save();
  }

  const remove =(id) => { delete db.machines[id]; save(); };

  // Remote jobs: the hub queues, a paired machine pulls (outbound only), runs, and posts the result.
  db.jobs = db.jobs || [];
  const auth = (id, secret) => {
    const m = db.machines[String(id)];
    if (!m || !crypto.timingSafeEqual(Buffer.from(sha(secret)), Buffer.from(m.secretHash))) throw new Error('unknown machine');
    return m;
  };
  function queueJob({ machineId, agent, dir, task, prompt }) {
    if (!db.machines[machineId]) throw new Error('Unknown machine.');
    if (!String(dir || '').trim() || !String(task || '').trim()) throw new Error('Pick a folder and write the task.');
    const j = { id: crypto.randomUUID(), machineId, agent: String(agent), dir: String(dir).trim(), task: String(task).slice(0, 8000),
      prompt: String(prompt || '').slice(0, 60000), state: 'queued', at: Date.now() };
    db.jobs.push(j);
    db.jobs = db.jobs.slice(-100);
    save();
    return j;
  }
  function claim({ id, secret }) {
    auth(id, secret);
    const j = db.jobs.find((x) => x.machineId === id && x.state === 'queued');
    if (!j) return { job: null };
    j.state = 'running'; j.startedAt = Date.now(); save();
    return { job: { id: j.id, agent: j.agent, dir: j.dir, task: j.task, prompt: j.prompt } };
  }
  function finish({ id, secret, jobId, ok, text }) {
    auth(id, secret);
    const j = db.jobs.find((x) => x.id === jobId && x.machineId === id && x.state === 'running');
    if (!j) throw new Error('unknown job');
    Object.assign(j, { state: ok ? 'done' : 'failed', result: String(text || '').slice(0, 20000), endedAt: Date.now() });
    save();
    return { ...j, machine: db.machines[id].name };
  }
  const jobs = () => db.jobs.map(({ prompt, ...j }) => j).reverse();

  function list() {
    const now = Date.now();
    const rows = Object.entries(db.machines).map(([id, m]) => ({
      id, name: m.name, os: m.os, version: m.version, activity: m.activity, dirs: m.dirs, updated: m.updated,
      lastSeen: m.lastSeen, online: now - m.lastSeen < ONLINE_MS, hub: false,
    }));
    rows.sort((a, b) => b.online - a.online || a.name.localeCompare(b.name));
    return [{
      id: selfId, name: selfName, os: `${os.type()} ${os.release()}`, version, activity: hubInfo.activity,
      lastSeen: now, online: true, hub: true,
    }, ...rows];
  }

  return { newPairCode, pair, beat, auth, remove, list, queueJob, claim, finish, jobs, setActivity: (t) => { hubInfo.activity = clean(t, 60); } };
}

// Client side: send heartbeats to the hub. Pairs itself the first time using the code.
// Talk to the hub. Turns the confusing failures (Cloudflare pages, dead addresses) into plain sentences.
async function hubPost(hubUrl, hdr, p, body) {
  let r;
  try {
    r = await fetch(hubUrl + p, { method: 'POST', headers: hdr, body: JSON.stringify(body), redirect: 'manual', signal: AbortSignal.timeout(8000) });
  } catch { throw Object.assign(new Error(`Can't reach ${hubUrl}. Check the address includes the port (like http://192.168.1.20:7777), the hub is running, and on the hub Settings > "Allow other devices on this network" is on (then restart Crew).`), { status: 0 }); }
  const j = (r.headers.get('content-type') || '').includes('json') ? await r.json().catch(() => ({})) : null;
  if (j && r.ok) return j;
  if (j) throw Object.assign(new Error(j.error || `HTTP ${r.status}`), { status: r.status });
  const cf = 'Cloudflare is blocking this machine. On the hub, add a Cloudflare Access application for path api/presence/* with a Bypass policy (see docs/MACHINES.md).';
  throw Object.assign(new Error(r.status >= 300 && r.status < 400 ? 'Cloudflare is asking for a login. ' + cf.slice(cf.indexOf('On the hub')) : r.status === 403 ? cf : `The hub answered HTTP ${r.status}, which doesn't look like Crew.`), { status: r.status });
}
const hubHeaders = (cfClientId, cfClientSecret) => {
  const hdr = { 'Content-Type': 'application/json', 'X-Crew': '1' };
  // Only for hubs behind a Cloudflare Access service token; a Bypass rule on api/presence/* needs none of this.
  if (cfClientId && cfClientSecret) { hdr['CF-Access-Client-Id'] = cfClientId; hdr['CF-Access-Client-Secret'] = cfClientSecret; }
  return hdr;
};
const cleanUrl = (u) => {
  let s = String(u || '').trim().replace(/[/]+$/, '');
  if (s && !/^https?:[/][/]/i.test(s)) s = (/^(localhost|127[.]|192[.]168[.]|10[.])/.test(s) ? 'http://' : 'https://') + s;
  return s;
};

// One-shot pairing (used by the "Connect to a hub" box). Saves the credentials; throws a plain-language error.
async function pairOnce({ hubUrl, pairCode, cfClientId, cfClientSecret, file, name, version, activity }) {
  hubUrl = cleanUrl(hubUrl);
  if (!hubUrl) throw new Error('Enter the hub address.');
  if (!/^[0-9a-f]{8}$/i.test(String(pairCode || '').trim())) throw new Error('The pairing code is 8 letters and numbers, like 3ACA9B73.');
  const creds = await hubPost(hubUrl, hubHeaders(cfClientId, cfClientSecret), '/api/presence/pair',
    { code: String(pairCode).trim(), name, os: `${os.type()} ${os.release()}`, version, activity: activity() });
  fs.writeFileSync(file, JSON.stringify(creds));
  return hubUrl;
}

// Client side: send heartbeats to the hub. Pairs itself the first time using the code.
function startClient({ hubUrl, pairCode, cfClientId, cfClientSecret, file, name, version, activity, log, runJob, dirs, autoUpdate, onBeatOk, updated }) {
  hubUrl = cleanUrl(hubUrl);
  let working = false;
  let triedFor = null;
  let creds = null;
  try { creds = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { /* not paired yet */ }
  const hdr = hubHeaders(cfClientId, cfClientSecret);
  const info = () => ({ name, os: `${os.type()} ${os.release()}`, version, activity: working ? 'running a remote job' : activity(), dirs: dirs ? dirs() : undefined, updated: updated ? updated() : undefined });
  const post = (p, body) => hubPost(hubUrl, hdr, p, body);

  async function tick() {
    try {
      if (!creds) {
        if (!pairCode) return;
        creds = await post('/api/presence/pair', { code: pairCode, ...info() });
        fs.writeFileSync(file, JSON.stringify(creds));
        log(`  Paired with the Crew hub at ${hubUrl}`);
      }
      const r = await post('/api/presence/beat', { ...creds, ...info() });
      if (onBeatOk) onBeatOk();
      if (autoUpdate && r.hubVersion && !working && triedFor !== r.hubVersion && autoUpdate.wanted(r.hubVersion)) {
        triedFor = r.hubVersion; // one try per hub version, so a failing update doesn't re-download every 30 s
        const res = await fetch(hubUrl + '/api/presence/code', { method: 'POST', headers: hdr, body: JSON.stringify(creds), redirect: 'manual', signal: AbortSignal.timeout(300e3) });
        if (!res.ok) throw new Error(`the hub would not send its code (HTTP ${res.status})`);
        await autoUpdate.apply(Buffer.from(await res.arrayBuffer()));
      }
      if (runJob && !working) {
        const { job } = await post('/api/presence/poll', { ...creds });
        if (job) {
          working = true;
          runJob(job).catch((e) => ({ ok: false, text: e.message })).then((r) =>
            post('/api/presence/result', { ...creds, jobId: job.id, ...r })).catch((e) => log(`  Job result: ${e.message}`)).finally(() => { working = false; });
        }
      }
    } catch (e) {
      if (e.status === 401 && creds) { creds = null; try { fs.unlinkSync(file); } catch { /* gone */ } }
      log(`  Presence: ${e.message}`);
    }
  }
  tick();
  return setInterval(tick, BEAT_MS).unref();
}

module.exports = { createPresence, startClient, pairOnce };
