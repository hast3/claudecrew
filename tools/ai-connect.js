#!/usr/bin/env node
// Connect an AI model to Crew as a chat agent (restart Crew afterwards).
//   node tools/ai-connect.js <provider> <key> [--id gpt] [--name "GPT"] [--model gpt-4o]
//   node tools/ai-connect.js list
// Providers: openai, gemini, xai, mistral, openrouter, ollama (ollama needs no key).
//   node tools/ai-connect.js grok --id grok2   signs in with your SuperGrok subscription (browser approval, no key).
//   Run it again any time to sign in again.
// The key goes in secrets/<id>.json (gitignored) and never into crew.config.json.
const path = require('path');
const { PROVIDERS } = require('../lib/apimodel');

const ROOT = path.join(__dirname, '..');
const args = process.argv.slice(2);
const flag = (n) => { const i = args.indexOf('--' + n); return i >= 0 ? args.splice(i, 2)[1] : null; };
const id = flag('id'), name = flag('name'), model = flag('model');
const [provider, key] = args;

if (!provider || provider === 'list' || !PROVIDERS[provider]) {
  console.log('Providers:');
  for (const [k, p] of Object.entries(PROVIDERS)) console.log(`  ${k.padEnd(11)} ${p.name}${p.keyUrl ? `   (get a key: ${p.keyUrl})` : ''}`);
  process.exit(provider && provider !== 'list' ? 1 : 0);
}
const p = PROVIDERS[provider];
if (!key && !p.noKey) { console.error(`${p.name} needs a key. Get one at ${p.keyUrl}`); process.exit(1); }

let r;
try { r = require('../lib/aiconnect').connect(ROOT, { provider, key, id, name, model }); } catch (e) { console.error(e.message); process.exit(1); }
console.log(`Connected @${r.id} (${r.provider}, model ${r.model}). Restart Crew to use it.`);
if (r.oauth) {
  require('../lib/xaioauth').login(ROOT, r.id).then(() => console.log('Signed in to Grok.'), (e) => { console.error(e.message); process.exit(1); });
}
