#!/usr/bin/env node
// Blender helper for Crew agents. Usage:
//   node tools/blender.js check <file.blend> <outdir>   one-shot: fixed 4-facing render + checks -> contact.png, report.json (exit 1 on fail)
//   node tools/blender.js start [file.blend]            open a live Blender (headless) you can send Python to
//   node tools/blender.js run "<python>" | --file x.py  run Python in the live Blender (shared state; `result = ...` is returned)
//   node tools/blender.js shot <out.png> [sw|se|ne|nw] [size]   render the live scene with the standard rig
//   node tools/blender.js review <outdir>               same as check, on the live scene
//   node tools/blender.js stop
//   node tools/blender.js taste <accepted|rejected> "<what>" "<why>"   add a line to docs/blender-taste.md
// All paths must be full paths (Blender output rule).
const fs = require('fs'), path = require('path'), net = require('net'), os = require('os');
const { spawn, spawnSync } = require('child_process');
const BLENDER = 'C:\\Program Files\\Blender Foundation\\Blender 4.5\\blender.exe';
const DIR = path.join(__dirname, 'blender');
const STATE = path.join(os.tmpdir(), 'crew-blender-live.json'); // token file, deleted on stop
const die = (m) => { console.error(m); process.exit(1); };
const full = (p) => (path.isAbsolute(p) ? p : die('Use a full path, not "' + p + '"'));
const py = (s) => JSON.stringify(s); // JSON string literal is a valid Python string literal for our paths

function send(msg) {
  return new Promise((resolve, reject) => {
    let st;
    try { st = JSON.parse(fs.readFileSync(STATE, 'utf8')); } catch { return reject(new Error('No live Blender. Run: node tools/blender.js start')); }
    const s = net.connect(st.port, '127.0.0.1', () => s.write(JSON.stringify({ ...msg, token: st.token }) + '\n'));
    let buf = '';
    s.on('data', (d) => (buf += d));
    s.on('end', () => { try { resolve(JSON.parse(buf)); } catch { reject(new Error('Bad reply: ' + buf)); } });
    s.on('error', () => reject(new Error('Live Blender not answering (start it again).')));
  });
}
async function run(code) {
  const r = await send({ code });
  if (r.out) process.stdout.write(r.out);
  if (!r.ok) die(r.error);
  if (r.result && r.result !== 'None') console.log('result:', r.result);
}

(async () => {
  const [cmd, ...a] = process.argv.slice(2);
  if (cmd === 'check') {
    const [blend, out] = [full(a[0] || ''), full(a[1] || '')];
    const r = spawnSync(BLENDER, ['-b', blend, '--python', path.join(DIR, 'review.py'), '--', out], { encoding: 'utf8' });
    const line = (r.stdout || '').split('\n').find((l) => l.startsWith('REVIEW'));
    if (!line) die('Blender failed:\n' + (r.stdout || '').slice(-1500) + (r.stderr || '').slice(-500));
    console.log(line + '\n' + fs.readFileSync(path.join(out, 'report.json'), 'utf8'));
    process.exit(line.includes('PASS') ? 0 : 1);
  } else if (cmd === 'start') {
    try { fs.unlinkSync(STATE); } catch {}
    const args = ['-b']; if (a[0]) args.push(full(a[0]));
    args.push('--python', path.join(DIR, 'live.py'), '--', STATE);
    spawn(BLENDER, args, { detached: true, stdio: 'ignore' }).unref();
    for (let i = 0; i < 60; i++) {
      await new Promise((r) => setTimeout(r, 500));
      if (fs.existsSync(STATE)) { try { await send({ code: 'pass' }); return console.log('live Blender ready'); } catch {} }
    }
    die('Blender did not start in 30 seconds.');
  } else if (cmd === 'run') {
    await run(a[0] === '--file' ? fs.readFileSync(full(a[1] || ''), 'utf8') : a[0] || die('give Python code or --file'));
  } else if (cmd === 'shot') {
    await run(`shot(${py(full(a[0] || ''))}, ${py(a[1] || 'se')}, ${+a[2] || 512})\nprint("saved")`);
  } else if (cmd === 'review') {
    await run(`import json\nr = review(${py(full(a[0] || ''))})\nprint(json.dumps(r, indent=1))`);
  } else if (cmd === 'stop') {
    await send({ stop: true }).catch(() => {}); console.log('stopped');
  } else if (cmd === 'taste') {
    if (!/^(accepted|rejected)$/.test(a[0] || '') || !a[1]) die('taste accepted|rejected "<what>" "<why>"');
    const day = new Date().toISOString().slice(0, 10);
    fs.appendFileSync(path.join(__dirname, '..', 'docs', 'blender-taste.md'), `- ${day} ${a[0].toUpperCase()}: ${a[1]}${a[2] ? ' (' + a[2] + ')' : ''}\n`);
    console.log('recorded');
  } else die(fs.readFileSync(__filename, 'utf8').split('\n').slice(1, 11).join('\n').replace(/^\/\/ ?/gm, ''));
})().catch((e) => die(e.message));
