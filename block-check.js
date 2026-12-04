#!/usr/bin/env node
/*
 * What each ```open-items``` block of a note selects, by the code a vault runs.
 *
 *   node block-check.js NOTE [--core MAIN.JS] [--records FOLDER] [--now YYYY-MM-DD] [--ids]
 *
 * --core     the plugin's main.js (the vault's own .obsidian/plugins/open-items/main.js by default)
 * --records  the folder of records (an open-items folder in the note's vault by default)
 * --now      the day it is (today by default)
 * --ids      also print the ids, not only how many
 *
 * Prints each block's lines and how many items it selects, and nothing else the records or the note
 * say. It reads the note's blocks and the records' properties, and writes nothing.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const Module = require('module');

const YAML = require(path.join(__dirname, '..', '_data-layer', 'vendor', 'yaml-2.9.1'));

// The core's own main.js needs Obsidian only for its classes.
function loadCore(file) {
  const real = Module._load;
  Module._load = function (request, ...rest) {
    if (request === 'obsidian') return new Proxy({}, { get: (t, n) => (typeof n !== 'string' || n === '__esModule' || n === 'then' ? undefined : (t[n] = t[n] || class {})) });
    return real.call(this, request, ...rest);
  };
  try { return require(path.resolve(file)).core; } finally { Module._load = real; }
}

function vaultOf(note) {
  for (let d = path.dirname(path.resolve(note)); ; d = path.dirname(d)) {
    if (fs.existsSync(path.join(d, '.obsidian'))) return d;
    if (path.dirname(d) === d) return null;
  }
}

// The open-items folder under a root: its own, else the first found a few levels down.
function findRecords(root) {
  const direct = path.join(root, 'open-items');
  if (fs.existsSync(direct)) return direct;
  const todo = [[root, 0]];
  while (todo.length) {
    const [dir, depth] = todo.shift();
    if (depth > 3) continue;
    for (const d of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!d.isDirectory() || d.name.startsWith('.') || d.name === 'node_modules') continue;
      if (d.name === 'open-items') return path.join(dir, d.name);
      todo.push([path.join(dir, d.name), depth + 1]);
    }
  }
  return null;
}

function readRecords(folder) {
  const files = [];
  for (const name of fs.readdirSync(folder).sort()) {
    if (!name.endsWith('.md')) continue;
    const full = path.join(folder, name);
    const raw = fs.readFileSync(full, 'utf8');
    const m = /^---\r?\n([\s\S]*?)\r?\n---/.exec(raw);
    let fm = null;
    try { fm = m ? YAML.parse(m[1]) : null; } catch (e) { fm = null; }
    const basename = name.slice(0, -3);
    files.push({ path: `open-items/${name}`, folder: 'open-items', basename, fm: fm && typeof fm === 'object' ? fm : null, issues: fm ? [] : [{ rule: 'unreadable', line: 1 }], mtime: 0, real: full });
  }
  return files;
}

// The blocks of a note: the lines inside each ```open-items fence.
function blocksOf(text) {
  const out = [];
  const lines = String(text).replace(/\r\n/g, '\n').split('\n');
  for (let i = 0; i < lines.length; i++) {
    const f = /^(\s*)(`{3,}|~{3,})\s*open-items\b/.exec(lines[i]);
    if (!f) continue;
    const body = [];
    for (i += 1; i < lines.length && !new RegExp(`^\\s*\\${f[2][0]}{${f[2].length},}\\s*$`).test(lines[i]); i++) body.push(lines[i]);
    out.push(body.join('\n'));
  }
  return out;
}

// The items a block selects, by the core's own block code where it has it, else as the code before
// it did (its sections, groups and kinds; other lines ignored).
function selected(core, out, source) {
  if (core.parseBlock && core.blockItems) {
    const { want, unknown } = core.parseBlock(source);
    return unknown.length ? { items: [], unknown } : { items: core.blockItems(want, out).items, unknown: [] };
  }
  const want = {};
  for (const line of source.split('\n')) {
    const m = /^\s*(group|section|kind)\s*:\s*(.+?)\s*$/.exec(line);
    if (m) want[m[1]] = m[2];
  }
  const sec = want.section ? out.data.sections.find((s) => s.name.toLowerCase() === want.section.toLowerCase()) : null;
  const closed = new Set(['done', 'dropped']);
  const items = want.section && !sec ? [] : out.data.items.filter((it) => !closed.has(it.status)).filter((it) =>
    (!want.group || (it.group === want.group && (want.kind || it.kind === 'deliverable'))) && (!want.kind || it.kind === want.kind) &&
    (!sec || sec.groups.some((g) => g.items.includes(it))));
  return { items, unknown: [] };
}

function check(note, { core, records, now } = {}) {
  const c = loadCore(core);
  const files = readRecords(records);
  const out = c.read({ files, resolveLink: () => null, now });
  return blocksOf(fs.readFileSync(note, 'utf8')).map((source) => {
    const { items, unknown } = selected(c, out, source);
    return { options: source.split('\n').map((l) => l.trim()).filter(Boolean), unknown, ids: items.map((i) => i.id).sort() };
  });
}

function main(argv) {
  const note = argv.find((a) => !a.startsWith('--') && argv[argv.indexOf(a) - 1] !== '--core' && argv[argv.indexOf(a) - 1] !== '--records' && argv[argv.indexOf(a) - 1] !== '--now');
  const opt = (n) => { const i = argv.indexOf(n); return i === -1 ? undefined : argv[i + 1]; };
  const usage = () => { console.error('usage: block-check.js NOTE [--core MAIN.JS] [--records FOLDER] [--now YYYY-MM-DD] [--ids]'); return 2; };
  if (!note) return usage();
  const vault = vaultOf(note);
  const core = opt('--core') || (vault && path.join(vault, '.obsidian', 'plugins', 'open-items', 'main.js'));
  const records = opt('--records') || (vault && findRecords(vault));
  const day = /^(\d{4})-(\d{2})-(\d{2})$/.exec(opt('--now') || '');
  const now = day ? new Date(Number(day[1]), Number(day[2]) - 1, Number(day[3]), 12).getTime() : Date.now();
  if (!core || !fs.existsSync(core)) { console.error('no plugin to run: give --core'); return 2; }
  if (!records || !fs.existsSync(records)) { console.error('no records: give --records'); return 2; }
  let blocks;
  try { blocks = check(note, { core, records, now }); } catch (e) { console.error(`couldn't run: ${e.message}`); return 2; }
  if (!blocks.length) console.log('no open-items blocks in this note');
  blocks.forEach((b, i) => {
    const label = b.options.length ? b.options.join(' · ') : '(no options: everything open)';
    console.log(`${i + 1}. ${label} → ${b.unknown.length ? `unknown: ${b.unknown.join(', ')}` : b.ids.length}${argv.includes('--ids') && b.ids.length ? '  ' + b.ids.join(' ') : ''}`);
  });
  return 0;
}

module.exports = { check, blocksOf, selected, vaultOf, findRecords };
if (require.main === module) process.exitCode = main(process.argv.slice(2));
