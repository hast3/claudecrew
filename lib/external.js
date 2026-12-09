'use strict';
// Agents that are not Claude Code: a bot (for example a Grok bot) woken by a webhook,
// which answers by POSTing back to Crew's /api/inbound.
//
// crew.config.json entry:
//   { "id": "grok", "name": "Grok", "kind": "external", "description": "...",
//     "webhookUrl": "https://...", "cwd": "workspace/grok" }
// Optional: "webhookHeader" (default "Authorization", sent as "Bearer <key>"),
//           "webhookField" (JSON field that carries the message, default "message"),
//           "replyTimeoutMin" (default 20), "contextMessages" (recent chat lines sent along, default 12).
// Secrets live in secrets/<id>.json (gitignored): { "webhookKey": "...", "inboundToken": "..." }.
// inboundToken is made on first start; the bot sends it back as "Authorization: Bearer <token>".

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

function secretsPath(root, id) { return path.join(root, 'secrets', `${id}.json`); }

// Reads the agent's secrets, creating the inbound token the first time.
function loadSecrets(root, id) {
  const p = secretsPath(root, id);
  let s = {};
  try { s = JSON.parse(fs.readFileSync(p, 'utf8')); } catch { /* none yet */ }
  if (!s.inboundToken) {
    s.inboundToken = crypto.randomBytes(24).toString('base64url');
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, JSON.stringify(s, null, 2));
  }
  return s;
}

function tokenMatches(given, expected) {
  const a = Buffer.from(String(given || ''));
  const b = Buffer.from(String(expected || ''));
  return a.length === b.length && a.length > 0 && crypto.timingSafeEqual(a, b);
}

// Bearer token out of an Authorization header.
function bearer(req) {
  const m = /^Bearer\s+(.+)$/i.exec(String(req.headers.authorization || ''));
  return m ? m[1].trim() : '';
}

// Too many wrong tokens in a minute and the endpoint stops answering for a while.
function createLimiter(max = 20, windowMs = 60e3) {
  let fails = [];
  return {
    blocked() { const t = Date.now(); fails = fails.filter((x) => t - x < windowMs); return fails.length >= max; },
    fail() { fails.push(Date.now()); },
  };
}

// The text the bot receives: who is asking, recent chat (it keeps no memory between runs), the task, how to answer.
function buildMessage({ agent, userName, header, text, recent, team, callbackUrl, runId }) {
  const lines = [
    `runId: ${runId} callbackUrl: ${callbackUrl}`,
    `Reply: POST {"text":"<your short answer>","runId":"${runId}"} to the callbackUrl with header "Authorization: Bearer <your Crew token>". One POST per message.`,
    `Message ${header}:\n${text}`,
    `You are "${agent.name}" (id: ${agent.id}) in Claude Crew, a team chat ${userName} uses. ${agent.description || ''}${agent.goal ? ` Goal: ${agent.goal}` : ''} Reply in plain words, outcome first. To hand work to a teammate, end your text with:\n<<<crew to=THEIR-ID\nwhat they must do\n>>>`,
    agent.instructions || '',
    team ? `Teammates:\n${team}` : '',
    recent ? `Recent chat, oldest first (you do not remember earlier runs):\n${recent}` : '',
  ];
  return lines.filter(Boolean).join('\n\n');
}

async function callWebhook(a, secrets, payload) {
  const headers = { 'Content-Type': 'application/json' };
  const name = a.webhookHeader || 'Authorization';
  if (secrets.webhookKey) headers[name] = /^authorization$/i.test(name) ? `Bearer ${secrets.webhookKey}` : secrets.webhookKey;
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 30e3);
  try {
    const r = await fetch(a.webhookUrl, { method: 'POST', headers, body: JSON.stringify(payload), signal: ctl.signal });
    if (!r.ok) throw new Error(`the webhook answered HTTP ${r.status}`);
  } finally { clearTimeout(timer); }
}

module.exports = { loadSecrets, tokenMatches, bearer, createLimiter, buildMessage, callWebhook };
