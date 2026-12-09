'use strict';
// Connect an AI model as a chat agent: used by tools/ai-connect.js and the web app.
const fs = require('fs');
const path = require('path');
const { PROVIDERS } = require('./apimodel');

function connect(root, { provider, key, id, name, model }) {
  const p = PROVIDERS[provider];
  if (!p) throw new Error('Unknown AI provider.');
  if (!key && !p.noKey) throw new Error(`${p.name} needs a key. Get one at ${p.keyUrl}`);
  const agentId = String(id || provider).toLowerCase();
  if (!/^[a-z0-9][a-z0-9-]*$/.test(agentId) || agentId === 'all') throw new Error('Use lowercase letters, digits and dashes for the id.');
  const cfg = path.join(root, 'crew.config.json');
  const raw = JSON.parse(fs.readFileSync(cfg, 'utf8'));
  if (raw.agents.some((a) => a.id === agentId && a.kind !== 'api')) throw new Error(`@${agentId} already exists and is not an AI model agent. Pick another id.`);
  const entry = {
    id: agentId, name: name || p.name.split(/[ (]/)[0], kind: 'api', provider, model: model || p.model,
    description: `Chat-only ${p.name} assistant. Answers questions and drafts text; cannot edit files or run commands.`,
    cwd: `workspace/${agentId}`,
  };
  const at = raw.agents.findIndex((a) => a.id === agentId);
  if (at >= 0) raw.agents[at] = { ...raw.agents[at], ...entry }; else raw.agents.push(entry);
  fs.writeFileSync(cfg, JSON.stringify(raw, null, 2) + '\n');
  fs.mkdirSync(path.join(root, 'workspace', agentId), { recursive: true });
  if (key) {
    const sp = path.join(root, 'secrets', `${agentId}.json`);
    let s = {}; try { s = JSON.parse(fs.readFileSync(sp, 'utf8')); } catch {}
    s.apiKey = key;
    fs.mkdirSync(path.dirname(sp), { recursive: true });
    fs.writeFileSync(sp, JSON.stringify(s, null, 2));
  }
  return { id: agentId, name: entry.name, model: entry.model, oauth: !!p.oauth, provider: p.name };
}

// Web sign-in state per agent id: { state: 'waiting'|'done'|'error', url, code, error }
const logins = new Map();
function startLogin(root, id) {
  const cur = logins.get(id);
  if (cur && cur.state === 'waiting') return cur;
  const st = { state: 'waiting', url: '', code: '', error: '' };
  logins.set(id, st);
  require('./xaioauth').login(root, id, () => {}, (c) => { st.url = c.url; st.code = c.code; })
    .then(() => { st.state = 'done'; }, (e) => { st.state = 'error'; st.error = e.message; });
  return st;
}
const loginState = (id) => logins.get(id) || { state: 'none' };

function list() {
  return Object.entries(PROVIDERS).map(([k, p]) => ({ key: k, name: p.name, model: p.model, keyUrl: p.keyUrl || '', noKey: !!p.noKey, oauth: !!p.oauth }));
}

module.exports = { connect, startLogin, loginState, list };
