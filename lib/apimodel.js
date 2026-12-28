'use strict';
// Agents that are an AI model reached over an OpenAI-compatible chat API (kind "api").
// Covers OpenAI, Google Gemini, xAI Grok, Mistral, OpenRouter, local Ollama, and more.
// They answer in chat only, unless "tools": "files" is set: then read/list/write/edit files (lib/apitools.js). Never a shell.
//
// crew.config.json entry:
//   { "id": "gpt", "name": "GPT", "kind": "api", "provider": "openai", "model": "gpt-4o",
//     "description": "...", "cwd": "workspace/gpt" }
// Optional: "baseUrl" (overrides the provider preset), "replyTimeoutMin", "contextMessages".
// Key lives in secrets/<id>.json (gitignored): { "apiKey": "..." }. Ollama needs no key.

const fs = require('fs');
const path = require('path');

const PROVIDERS = {
  openai:     { name: 'ChatGPT / OpenAI', baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o', keyUrl: 'https://platform.openai.com/api-keys' },
  gemini:     { name: 'Google Gemini', baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai', model: 'gemini-2.5-flash', keyUrl: 'https://aistudio.google.com/apikey' },
  xai:        { name: 'xAI Grok', baseUrl: 'https://api.x.ai/v1', model: 'grok-4', keyUrl: 'https://console.x.ai' },
  mistral:    { name: 'Mistral', baseUrl: 'https://api.mistral.ai/v1', model: 'mistral-large-latest', keyUrl: 'https://console.mistral.ai/api-keys' },
  openrouter: { name: 'OpenRouter (hundreds of models)', baseUrl: 'https://openrouter.ai/api/v1', model: 'openai/gpt-4o', keyUrl: 'https://openrouter.ai/keys' },
  grok:       { name: 'Grok (SuperGrok subscription, no key)', baseUrl: 'https://api.x.ai/v1', model: 'grok-3-mini', keyUrl: '', noKey: true, oauth: true },
  ollama:     { name: 'Ollama (local, no key)', baseUrl: 'http://localhost:11434/v1', model: 'llama3.1', keyUrl: '', noKey: true },
};

function readKey(root, id) {
  try { return JSON.parse(fs.readFileSync(path.join(root, 'secrets', `${id}.json`), 'utf8')).apiKey || ''; } catch { return ''; }
}

function settingsFor(a) {
  const p = PROVIDERS[a.provider] || {};
  return { baseUrl: String(a.baseUrl || p.baseUrl || '').replace(/\/+$/, ''), model: a.model || p.model, noKey: !!p.noKey };
}

function validate(a) {
  const s = settingsFor(a);
  if (!s.baseUrl) throw new Error(`Agent "${a.id}" is kind "api" and needs a "provider" (${Object.keys(PROVIDERS).join(', ')}) or a "baseUrl"`);
  if (!s.model) throw new Error(`Agent "${a.id}" is kind "api" and needs a "model"`);
}

// What the model is told. It keeps no memory between runs, so recent chat rides along.
function projectNotes(agent) {
  const dir = path.resolve(__dirname, '..', agent.cwd || '.');
  return ['CLAUDE.md', 'HANDOFF.md'].map((f) => {
    try { return `--- ${f} (in ${dir}) ---\n${fs.readFileSync(path.join(dir, f), 'utf8').slice(0, 8000)}`; } catch { return ''; }
  }).filter(Boolean).join('\n\n');
}

function buildSystem({ agent, userName, team }) {
  return [
    `You are "${agent.name}" (id: ${agent.id}) in Claude Crew, a team chat ${userName} uses. ${agent.description || ''}${agent.goal ? ` Goal: ${agent.goal}` : ''}`,
    agent.tools === 'files'
      ? 'You have file tools: list_folder, read_file, write_file, edit_file. Reads work anywhere inside C:\\Claude Code (not secrets); writes are limited by the Crew guard. You cannot run commands or delete files. Use full paths. Reply in plain words, outcome first, short (the reader is often on a phone).'
      : 'You can only chat: you cannot edit files or run commands. Reply in plain words, outcome first, short (the reader is often on a phone).',
    'To hand work to a teammate, end your text with:\n<<<crew to=THEIR-ID\nwhat they must do\n>>>',
    agent.tools === 'files' ? 'Every file tool needs a "path" argument. If a tool answers with an error, fix the arguments and call it again; do not just report the error. Your own notes folder is your working folder; relative paths start at C:\\Claude Code, so prefer full paths. Look at the files yourself before asking the user to restate anything.' : '',
    agent.instructions || '',
    agent.tools === 'files' ? projectNotes(agent) : '',
    team ? `Teammates:\n${team}` : '',
  ].filter(Boolean).join('\n\n');
}

async function chat(a, root, system, user, signal) {
  const s = settingsFor(a);
  const key = PROVIDERS[a.provider]?.oauth ? await require('./xaioauth').accessToken(root, a.id) : readKey(root, a.id);
  if (!key && !s.noKey) throw new Error(`no API key yet. Run: node tools/ai-connect.js ${a.id} <key>`);
  const headers = { 'Content-Type': 'application/json' };
  if (key) headers.Authorization = `Bearer ${key}`;
  const tools = a.tools === 'files' ? require('./apitools').makeTools(root, path.resolve(root, a.cwd || '.')) : null;
  const messages = [{ role: 'system', content: system }, { role: 'user', content: user }];
  for (let round = 0; round < 25; round++) {
    const req = { model: s.model, messages };
    if (tools) req.tools = tools.defs;
    const r = await fetch(`${s.baseUrl}/chat/completions`, { method: 'POST', headers, signal, body: JSON.stringify(req) });
    const body = await r.json().catch(() => ({}));
    if (!r.ok) {
      const why = body?.error?.message || (Array.isArray(body) && body[0]?.error?.message) || '';
      throw new Error(`${PROVIDERS[a.provider]?.name || 'the provider'} answered HTTP ${r.status}${why ? `: ${String(why).slice(0, 200)}` : ''}`);
    }
    const msg = body?.choices?.[0]?.message || {};
    if (tools && Array.isArray(msg.tool_calls) && msg.tool_calls.length) {
      messages.push({ role: 'assistant', content: msg.content || null, tool_calls: msg.tool_calls });
      for (const tc of msg.tool_calls) {
        let args = {};
        try { args = JSON.parse(tc.function?.arguments || '{}'); } catch {}
        messages.push({ role: 'tool', tool_call_id: tc.id, content: String(tools.run(tc.function?.name, args)).slice(0, 100000) });
      }
      continue;
    }
    if (!msg.content) throw new Error('the model sent back an empty answer');
    return String(msg.content);
  }
  throw new Error('the model kept calling tools without finishing');
}

const MODELS = {
  grok: ['grok-3-mini', 'grok-4-fast', 'grok-4', 'grok-3'],
  xai: ['grok-3-mini', 'grok-4-fast', 'grok-4', 'grok-3'],
  openai: ['gpt-4o', 'gpt-4o-mini', 'gpt-4.1', 'o4-mini'],
  gemini: ['gemini-2.5-flash', 'gemini-2.5-pro', 'gemini-2.5-flash-lite'],
  mistral: ['mistral-large-latest', 'mistral-small-latest'],
  openrouter: ['openai/gpt-4o', 'anthropic/claude-sonnet-4', 'google/gemini-2.5-flash'],
  ollama: ['llama3.1'],
};
// Ask the provider which models this login can actually use; remembered per agent.
const live = {};
const modelsFor = (a) => live[a.id] || MODELS[a.provider] || [];
async function refreshModels(a, root) {
  try {
    const s = settingsFor(a);
    const key = PROVIDERS[a.provider]?.oauth ? await require('./xaioauth').accessToken(root, a.id) : readKey(root, a.id);
    const headers = key ? { Authorization: `Bearer ${key}` } : {};
    const r = await fetch(`${s.baseUrl}/models`, { headers, signal: AbortSignal.timeout(15000) });
    if (!r.ok) return false;
    const body = await r.json();
    const ids = (body.data || body.models || []).map((m) => String(m.id || m.name || '').replace(/^models\//, ''))
      .filter((id) => id && !/image|imagine|video|embed|whisper|tts|moderation|vision/i.test(id));
    if (!ids.length) return false;
    live[a.id] = ids;
    return true;
  } catch { return false; }
}

module.exports = { refreshModels, modelsFor, PROVIDERS, validate, buildSystem, chat, readKey };
