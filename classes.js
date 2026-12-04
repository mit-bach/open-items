'use strict';
/*
 * The classes an item is tagged by (urgency, difficulty, scope, …), as the core read them from the data owner's file:
 * [{ id, label, property (null when worked out), many, max, required, number: { min, max } | null, values: [{ id, label }],
 * worked }]. Pure: what a filter asks, whether a value may be stored, and an order. A class or a value added to the
 * file needs nothing here.
 */

const F = require('../_data-layer/frame.js');
const { usage } = F;

// The listed word nearest to one that isn't: the fewest letters apart.
function nearest(word, list) {
  const apart = (a, b) => { const d = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)]); for (let j = 1; j <= b.length; j++) d[0][j] = j; for (let i = 1; i <= a.length; i++) for (let j = 1; j <= b.length; j++) d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1)); return d[a.length][b.length]; };
  return list.slice().sort((x, y) => apart(word.toLowerCase(), x.toLowerCase()) - apart(word.toLowerCase(), y.toLowerCase()))[0];
}
const same = (a, b) => String(a).trim().toLowerCase() === String(b).trim().toLowerCase();
const near = (word, list) => (list.length ? ` The nearest is "${nearest(word, list)}".` : '');
const range = (c) => `${c.number.min} to ${c.number.max}`;

function classNamed(text, classes) {
  const t = String(text || '').trim();
  if (!classes.length) throw usage('This vault has no classes to ask by.', 'Its TAGS.md lists them, once its records are on schema 2.');
  const hit = classes.find((c) => c.id === t) || classes.find((c) => same(c.id, t) || same(c.label, t));
  if (!hit) throw usage(`No class "${t}".${near(t, classes.map((c) => c.id))}`, `Classes: ${classes.map((c) => c.id).join(', ')}.`);
  return hit;
}
// A value by its id, or by its label, in any case.
const valueNamed = (c, t) => c.values.find((x) => x.id === t) || c.values.find((x) => same(x.id, t) || same(x.label, t)) || null;

/** What --is asks: "urgency=high,extreme", "difficulty=1-2", "scope=none" → { id, label, test(values) }. */
function parseIs(text, classes) {
  const t = String(text === undefined || text === null ? '' : text);
  const at = t.indexOf('=');
  if (at < 1) throw usage(`--is wants <class>=<value>, not "${t}".`, 'Write --is urgency=high, or --is difficulty=1-2. class list names them.');
  const c = classNamed(t.slice(0, at), classes);
  const asked = t.slice(at + 1).split(',').map((x) => x.trim()).filter(Boolean);
  if (!asked.length) throw usage(`--is ${c.id} names no value.`, `Values: ${c.values.map((x) => x.id).join(', ')}, or none.`);
  const ids = new Set();
  const spans = [];
  let none = false;
  for (const x of asked) {
    if (same(x, 'none')) { none = true; continue; }
    const hit = valueNamed(c, x);
    if (hit) { ids.add(hit.id); continue; }
    const m = c.number && /^(\d+)(?:-(\d+))?$/.exec(x);
    if (c.number) {
      const [a, b] = m ? [Number(m[1]), Number(m[2] === undefined ? m[1] : m[2])] : [NaN, NaN];
      if (!m || a > b || a < c.number.min || b > c.number.max) throw usage(`${c.id} is a whole number, ${range(c)}, or a range like ${c.number.min}-${c.number.min + 1}, not "${x}".`, `Write --is ${c.id}=${c.number.min}-${c.number.min + 1}.`);
      spans.push([a, b]);
      continue;
    }
    throw usage(`${c.id} has no value "${x}".${near(x, c.values.map((y) => y.id))}`, `Values: ${c.values.map((y) => y.id).join(', ')}, or none.`);
  }
  const test = (values) => (values.length ? values.some((v) => ids.has(String(v)) || spans.some(([a, b]) => Number(v) >= a && Number(v) <= b)) : none);
  return { id: c.id, label: c.label, test };
}

/** A value of a class as it's stored, or why it can't be. had: what the record has already, which is left. */
function checkClass(c, value, had = []) {
  const bad = (why, hint) => { throw usage(`${c.id}: ${why}.`, hint || `${c.label}: ${c.values.map((x) => x.id).join(', ')}.`); };
  if (c.worked || !c.property) bad("it's worked out, so it's never typed", 'Leave it out.');
  const empty = value === null || value === undefined || value === '' || (Array.isArray(value) && !value.length);
  if (c.number) {
    if (empty) { if (c.required) bad(`it's required: a whole number, ${range(c)}`); return null; }
    const t = typeof value === 'number' ? String(value) : value;
    if (typeof t !== 'string' || !/^\d+$/.test(t.trim()) || Number(t) < c.number.min || Number(t) > c.number.max) bad(`it's a whole number, ${range(c)}, not ${JSON.stringify(value)}`);
    return Number(t);
  }
  if (empty) { if (c.required) bad("it's required"); return c.many ? [] : null; }
  if (!c.many && Array.isArray(value)) bad('it holds one value');
  const list = Array.isArray(value) ? value : [value];
  for (const x of list) {
    if (typeof x !== 'string') bad(`each value is text, not ${JSON.stringify(x)}`);
    if (had.includes(x)) continue;
    if (!c.values.some((y) => y.id === x)) { const label = valueNamed(c, x); bad(label ? `a record holds a value's id: "${label.id}", not "${x}"` : `"${x}" isn't one of its values.${near(x, c.values.map((y) => y.id))}`.replace(/\.$/, '')); }
  }
  const out = [...new Set(list)];
  if (c.many && c.max && out.length > c.max) bad(`it holds ${c.max} at most, and this is ${out.length}`);
  return c.many ? out : out[0];
}

/** An order by a class: "urgency", or "-urgency" for the other way. What has none, or an unlisted value, is last both ways. */
function parseSort(text, classes) {
  const t = String(text || '').trim();
  const down = t.startsWith('-');
  const c = classNamed(down ? t.slice(1) : t, classes);
  const rankOf = new Map(c.values.map((x, i) => [x.id, i]));
  const rank = (values) => { const r = values.map((v) => (c.number ? Number(v) : rankOf.has(String(v)) ? rankOf.get(String(v)) : NaN)).filter((n) => Number.isFinite(n)); return r.length ? Math.min(...r) : null; };
  const compare = (of) => (a, b) => { const [x, y] = [rank(of(a)), rank(of(b))]; if (x === null || y === null) return x === y ? 0 : x === null ? 1 : -1; return down ? y - x : x - y; };
  return { id: c.id, down, compare };
}

/** Each value with how many items have it, in the class's order; how many have none, and how many an unlisted one. */
function countsOf(c, all) {
  const n = new Map(c.values.map((x) => [x.id, 0]));
  let none = 0; let unlisted = 0;
  for (const values of all) {
    if (!values.length) none += 1;
    for (const v of values) if (n.has(String(v))) n.set(String(v), n.get(String(v)) + 1); else unlisted += 1;
  }
  return { values: c.values.map((x) => ({ id: x.id, label: x.label, count: n.get(x.id) })), none, unlisted };
}

module.exports = { parseIs, parseSort, checkClass, countsOf, classNamed, nearest };
