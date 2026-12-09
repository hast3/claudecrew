// Per-agent progress (a percent and a plain step name) for long jobs such as a publish.
// One small file per agent in data/progress/. Stale after MAX_AGE_MS of silence.
const fs = require('fs');
const path = require('path');

const MAX_AGE_MS = 90 * 60 * 1000;

function dirOf(dataDir) { return path.join(dataDir, 'progress'); }
function fileOf(dataDir, id) { return path.join(dirOf(dataDir), String(id).replace(/[^a-z0-9_-]/gi, '') + '.json'); }

function set(dataDir, id, pct, step) {
  const p = Math.max(0, Math.min(100, Math.round(Number(pct))));
  if (!Number.isFinite(p)) throw new Error('percent must be a number 0-100');
  fs.mkdirSync(dirOf(dataDir), { recursive: true });
  const rec = { pct: p, step: String(step || '').replace(/[\r\n]+/g, ' ').slice(0, 80), ts: Date.now() };
  fs.writeFileSync(fileOf(dataDir, id), JSON.stringify(rec));
  return rec;
}

function clear(dataDir, id) { try { fs.unlinkSync(fileOf(dataDir, id)); } catch {} }

// Current progress or null (missing, unreadable or older than MAX_AGE_MS).
function get(dataDir, id, now = Date.now()) {
  try {
    const rec = JSON.parse(fs.readFileSync(fileOf(dataDir, id), 'utf8'));
    if (!rec || !Number.isFinite(rec.pct) || now - rec.ts > MAX_AGE_MS) return null;
    return { pct: rec.pct, step: rec.step || '' };
  } catch { return null; }
}

module.exports = { set, clear, get, dirOf, MAX_AGE_MS };
