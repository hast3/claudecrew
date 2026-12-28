'use strict';
// A small file toolset for kind "api" agents that set "tools": "files" in crew.config.json.
// read_file, list_folder, write_file, edit_file. No shell, no delete.
// Reads: anywhere inside the Claude Code folder (the parent of the Crew folder), except secrets.
// Writes: also go through the same guard other agents use (lib/guard.js).
const fs = require('fs');
const path = require('path');
const guard = require('./guard');

const MAX_READ = 200 * 1024;
const MAX_WRITE = 1024 * 1024;

const DEFS = [
  { name: 'list_folder', description: 'List the files and folders in a folder.', parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } },
  { name: 'read_file', description: 'Read a text file (first 200 KB).', parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } },
  { name: 'write_file', description: 'Create or overwrite a text file with the given content.', parameters: { type: 'object', properties: { path: { type: 'string' }, content: { type: 'string' } }, required: ['path', 'content'] } },
  { name: 'edit_file', description: 'Replace one exact piece of text in a file. old_text must appear exactly once.', parameters: { type: 'object', properties: { path: { type: 'string' }, old_text: { type: 'string' }, new_text: { type: 'string' } }, required: ['path', 'old_text', 'new_text'] } },
].map((f) => ({ type: 'function', function: f }));

const lower = (p) => path.resolve(p).toLowerCase();
function inside(p, base) { const a = lower(p), b = lower(base); return a === b || a.startsWith(b + path.sep); }

function makeTools(root, cwd) {
  const base = path.dirname(root); // C:\Claude Code
  const secrets = path.join(root, 'secrets');
  const abs = (p) => path.resolve(base, String(p || '')); // relative paths start at C:\Claude Code, not the agent's notes folder
  function readable(full) {
    if (!inside(full, base)) return `Not allowed: ${full} is outside ${base}.`;
    let real = full;
    try { real = fs.realpathSync(full); } catch {}
    if (!inside(real, base)) return 'Not allowed: that path leads outside the Claude Code folder.';
    if (inside(full, secrets) || inside(real, secrets) || /(^|[\\/])\.env(\.|$)/i.test(full)) return 'Not allowed: that is a secrets file.';
    return null;
  }
  function writable(full, tool) {
    const bad = readable(full);
    if (bad) return bad;
    const why = guard.check('Write', { file_path: full }, cwd);
    return why ? `Refused by the guard: ${why}` : null;
  }
  return {
    defs: DEFS,
    run(name, a) {
      try {
        if (!a || typeof a.path !== 'string' || !a.path.trim()) return `Error: the "path" argument is missing. Call ${name} again with a full path, e.g. ${base}\\...`;
        const full = abs(a.path);
        if (name === 'list_folder') {
          const bad = readable(full); if (bad) return bad;
          return fs.readdirSync(full, { withFileTypes: true }).slice(0, 500).map((d) => d.name + (d.isDirectory() ? '/' : '')).join('\n') || '(empty)';
        }
        if (name === 'read_file') {
          const bad = readable(full); if (bad) return bad;
          const buf = fs.readFileSync(full);
          return buf.subarray(0, MAX_READ).toString('utf8') + (buf.length > MAX_READ ? `\n[cut: file is ${buf.length} bytes]` : '');
        }
        if (name === 'write_file') {
          const bad = writable(full); if (bad) return bad;
          const text = String(a.content ?? '');
          if (text.length > MAX_WRITE) return 'Refused: content is over 1 MB.';
          fs.mkdirSync(path.dirname(full), { recursive: true });
          fs.writeFileSync(full, text);
          return `Wrote ${text.length} characters to ${full}`;
        }
        if (name === 'edit_file') {
          const bad = writable(full); if (bad) return bad;
          const old = String(a.old_text ?? '');
          if (!old) return 'old_text is empty.';
          const cur = fs.readFileSync(full, 'utf8');
          const n = cur.split(old).length - 1;
          if (n !== 1) return n ? `old_text appears ${n} times; give a longer, unique piece.` : 'old_text was not found.';
          fs.writeFileSync(full, cur.replace(old, () => String(a.new_text ?? '')));
          return `Edited ${full}`;
        }
        return `Unknown tool ${name}.`;
      } catch (e) { return `Error: ${e.message}`; }
    },
  };
}

module.exports = { makeTools };
