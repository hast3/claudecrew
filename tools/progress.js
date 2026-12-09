#!/usr/bin/env node
// Show a live percent next to an agent in Crew while a long job runs.
//   node tools/progress.js <your-id> <percent 0-100> "<plain step>"
//   node tools/progress.js <your-id> clear
// Clears by itself when your run ends, when you add a STATUS line, or after 90 minutes of silence.
const path = require('path');
const progress = require('../lib/progress');
const DATA = path.join(__dirname, '..', 'data');
const [id, pct, ...step] = process.argv.slice(2);
if (!id || pct === undefined) {
  console.error('usage: node progress.js <id> <percent> "<step>"  |  node progress.js <id> clear');
  process.exit(1);
}
if (pct === 'clear') { progress.clear(DATA, id.replace(/^@/, '')); console.log('cleared'); process.exit(0); }
try {
  const r = progress.set(DATA, id.replace(/^@/, ''), pct, step.join(' '));
  console.log(`${r.pct}% ${r.step}`.trim());
} catch (e) { console.error(e.message); process.exit(1); }
