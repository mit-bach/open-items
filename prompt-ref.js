'use strict';
/*
 * A quote from his own prompt, in his root's own prompt store (Work Journal's ask, 2026-11-29; HYPHENATE Orch's terms:
 * path and line, `whose: his` only, read only in that root's own sessions, and never on a team-facing record).
 *
 * The ref is root-relative, in the transcript ref's own form:
 *   <Root>:<store>/<YYYY-MM-DD>/<HHMMSS>-<kind>-<unit>-<session8>[-n].md#L<line>
 * The file is the one prompt capture writes (~/FORGE/tools/claude-code/prompt-capture/capture.py, save): line 2 is its
 * header, ending "· whose: <whose>"; his words are under the "---" rule.
 *
 * parse, label and check are pure. read opens the one file a ref names, by its exact path, and never lists or searches
 * the store. No answer here holds the file's words: a refusal names the mark or the line, never what is on it.
 */
const fs = require('fs');
const path = require('path');

const STORES = Object.freeze({ HYPHENATE: '.prod-data/prompts', SYSTEM: '.data/prompts', MIT: '.data/prompts', PERSONAL: '_orchestrator/prompts' });
const MAX_BYTES = 1 << 20;
const REF = /^([A-Z][A-Z0-9-]*):([^\n#]+)#L(\d+)$/;
const NAME = /^\d{6}-([a-z]+)-(.+)-[0-9a-f]{8}(?:-\d+)?\.md$/;
const DAY = /^(\d{4})-(\d{2})-(\d{2})$/;
const HEAD = /^session \S+ · entry \S+ · /;
const WHOSE = ' · whose: ';

const isDay = (s) => { const m = DAY.exec(s); if (!m) return false; const t = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3])); return t.getUTCFullYear() === +m[1] && t.getUTCMonth() === +m[2] - 1 && t.getUTCDate() === +m[3]; };

// The root a vault lives in: the first folder under his home, or null.
function rootOf(vaultRoot, home) {
  if (!vaultRoot || !home) return null;
  const rel = path.relative(path.resolve(home), path.resolve(vaultRoot));
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return null;
  return rel.split(path.sep)[0];
}

// What a prompt ref names: { root, rel, day, file, kind, unit, line }, or { why }. Only the vault's own root's store.
function parse(ref, root) {
  const m = REF.exec(String(ref === undefined || ref === null ? '' : ref).normalize('NFC').trim());
  if (!m) return { why: "it isn't a prompt ref: <Root>:<store>/<YYYY-MM-DD>/<file>.md#L<line>" };
  const [, r, rel, l] = m;
  if (!root || !STORES[root]) return { why: "this vault isn't in a root with a prompt store" };
  if (r !== root) return { why: `a card here cites only ${root}'s own prompt store` };
  const parts = rel.split('/');
  if (rel.startsWith('/') || parts.some((x) => x === '..' || x === '.' || x === '')) return { why: 'its path climbs or is empty' };
  const store = STORES[r].split('/');
  if (parts.length !== store.length + 2 || store.some((x, i) => parts[i] !== x)) return { why: `it isn't a file in ${r}'s prompt store, by day (${STORES[r]}/<YYYY-MM-DD>/<file>.md)` };
  const [day, file] = parts.slice(-2);
  if (!isDay(day)) return { why: 'its folder is no day' };
  const n = NAME.exec(file);
  if (!n) return { why: "its file isn't named as prompt capture names one" };
  const line = Number(l);
  if (!Number.isSafeInteger(line) || line < 1) return { why: 'it names no line' };
  return { root: r, rel, day, file, kind: n[1], unit: n[2].replace(/-/g, ' '), line };
}

// How the card names it: "prompt to Work Journal", "answers to Work Journal".
const label = (p) => `${p.kind} to ${p.unit}`;

// Only his own words: "his", or "his edit of …". Any other mark is named by its kind alone.
function markOf(whose) {
  const w = String(whose || '').trim();
  if (w === 'his' || /^his edit of \S/.test(w)) return { his: true };
  const kind = /^placed by\b/.test(w) ? 'placed by an agent' : /^not his\b/.test(w) ? 'not his' : /^draft\b/.test(w) ? 'a draft' : /^unchecked\b/.test(w) ? 'unchecked' : w ? 'another mark' : 'no mark';
  return { his: false, kind };
}

// The file's own checks, on its text: its header marks it his, and the words are on the cited line, under the rule.
// True, or why not.
function check(text, line, words) {
  const lines = String(text).split(/\r?\n/);
  const head = lines[1] || '';
  const at = head.lastIndexOf(WHOSE);
  if (!HEAD.test(head) || at < 0) return 'the file has no prompt header';
  const mark = markOf(head.slice(at + WHOSE.length));
  if (!mark.his) return `its header marks it ${mark.kind}, and only his own words are quoted`;
  const rule = lines.indexOf('---', 2);
  if (rule < 0) return 'the file has no rule under its header';
  // The rule and the blank line under it are the capture's frame; his words begin after them.
  if (line <= rule + 2) return `line ${line} is in the file's header, above his words`;
  if (line > lines.length) return `the file has no line ${line}`;
  const flat = (s) => String(s).replace(/\s+/g, ' ').trim();
  const want = flat(words);
  if (!want || !flat(lines[line - 1]).includes(want)) return `the words aren't on line ${line}`;
  return true;
}

// The one file a ref names, by its exact path under his home: its text, or { why }. A link or anything but a small
// file is refused, and no error here holds its words.
function read(home, p) {
  const file = path.join(home, p.root, ...p.rel.split('/'));
  let st;
  try { st = fs.lstatSync(file); } catch (e) { return { why: e.code === 'ENOENT' ? 'the file is not there' : `the file can't be read (${e.code || 'error'})` }; }
  if (st.isSymbolicLink()) return { why: 'the file is a link' };
  if (!st.isFile()) return { why: "it isn't a file" };
  if (st.size > MAX_BYTES) return { why: 'the file is over 1 MB' };
  try { return { text: fs.readFileSync(file, 'utf8') }; } catch (e) { return { why: `the file can't be read (${e.code || 'error'})` }; }
}

// A ref as a caller may see it. Its file name carries its unit, and some units are named for a customer, so a caller
// outside its root sees only the root, the day and the kind: "HYPHENATE:prompts/2026-11-28 · prompt" (HYPHENATE Orch's
// term, 2026-11-29). A caller in its root sees it whole.
function shown(ref, caller) {
  const text = String(ref === undefined || ref === null ? '' : ref);
  const root = (/^([A-Z][A-Z0-9-]*):/.exec(text) || [])[1] || null;
  if (root && caller === root) return text;
  const p = root ? parse(text, root) : { why: 'no root' };
  return p.why ? `${root || 'unknown'}:prompts` : `${root}:prompts/${p.day} · ${p.kind}`;
}

module.exports = { STORES, rootOf, parse, label, markOf, check, read, shown };
