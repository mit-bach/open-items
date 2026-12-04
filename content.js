'use strict';
/*
 * A rewritten record's content, from the data owner's own file (Work Journal's form, 2026-11-25): one entry per record,
 * { id, stands: [day, text], what, steps: [[mark, who, what, note]], evidence: [{ who, when, where, quote, ref|url, read }],
 * folded: [[id, words]], records: [[label, path]] }. Pure: it reads no file. Every quote goes through cite's own check,
 * and its day is read from its source, so `when` isn't taken. What has no place in schema 2 is answered as History's words.
 */

const W = require('../_data-layer/writer.js');
const F = require('../_data-layer/frame.js');
const S2 = require('./schema2.js');

const { usage } = F;
const { refused } = S2;
const KEYS = ['id', 'stands', 'what', 'steps', 'evidence', 'folded', 'records'];
const EVIDENCE = ['who', 'when', 'where', 'quote', 'ref', 'url', 'read'];
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

// Every entry of one content file, by id: a list of entries, or an object keyed by id.
function entriesOf(json, name) {
  const bad = (why) => { throw usage(`The content file ${name} ${why}.`, 'Write [{"id": "OI-0123", …}], or {"OI-0123": {…}}.'); };
  if (!json || typeof json !== 'object') bad('is a list of entries, or an object keyed by id');
  const list = Array.isArray(json) ? json : Object.entries(json).map(([id, e]) => { if (!e || typeof e !== 'object' || Array.isArray(e)) bad(`has no entry at ${id}`); if (e.id !== undefined && e.id !== id) bad(`has ${e.id} under ${id}`); return Object.assign({ id }, e); });
  for (const e of list) if (!e || typeof e !== 'object' || Array.isArray(e) || typeof e.id !== 'string' || !/^OI-\d{4,}$/.test(e.id)) bad('holds an entry with no id');
  return list;
}

const dayOf = (v, core) => {
  const t = String(v === undefined || v === null ? '' : v).trim();
  const m = /^(\d{1,2}) ([A-Z][a-z]{2})[a-z]* (\d{4})$/.exec(t);
  const iso = m && MONTHS.includes(m[2]) ? `${m[3]}-${String(MONTHS.indexOf(m[2]) + 1).padStart(2, '0')}-${m[1].padStart(2, '0')}` : t;
  return /^\d{4}-\d{2}-\d{2}$/.test(iso) && core.DataCore.parseDate(iso) !== null ? iso : null;
};
const text = (v) => (typeof v === 'string' ? v : '');
const shows = (id, what, line) => { const why = W.lineWhy(line); if (why) throw refused(`${id}: a line of its ${what} ${why}.`); return line; };

// "you → Ana, Ben": who, and who to.
function whoOf(id, v, core, known, classes) {
  const parts = text(v).split(/\s*(?:→|->)\s*/);
  if (parts.length > 2) throw usage(`${id}: a step's who has more than one arrow.`, 'Write "you → Ana".');
  const names = (t) => [...new Set(text(t).split(',').map((x) => x.trim()).filter(Boolean).map((x) => (/^you$/i.test(x) ? core.YOU : x)))];
  const [who, to] = [names(parts[0]), names(parts[1])];
  if (!who.length) throw usage(`${id}: a step has no who.`, 'Every step is with someone.');
  S2.noConcept(classes, [...who, ...to].filter((n) => !known.has(n)));
  for (const n of [...who, ...to]) if (n !== core.YOU && !known.has(n)) throw usage(`${id}: a step names ${n}, who is in neither people nor agents.`, 'Supply the name in one of them, or write names apart with commas.');
  return { who, to };
}

/** What one entry gives: { lead, what, steps, notes, evidence, folded, sources: { transcripts, slack, entries }, links, records, quotes }. */
function contentOf(entry, { id, core, date, vault, people, agents, classes, items, stands, quoteIt }) {
  const strange = Object.keys(entry).filter((k) => !KEYS.includes(k));
  if (strange.length) throw usage(`${id}'s content has ${strange.join(', ')}, which an entry doesn't.`, `It has: ${KEYS.join(', ')}.`);
  const list = (k) => { if (entry[k] === undefined || entry[k] === null) return []; if (!Array.isArray(entry[k])) throw usage(`${id}'s content: ${k} is a list.`, `Write "${k}": […].`); return entry[k]; };
  const notes = [];
  const note = (line) => notes.push(shows(id, 'History', line));

  // The summary, stamped with the day it was written.
  let lead = null;
  if (entry.stands !== undefined && entry.stands !== null) {
    if (!Array.isArray(entry.stands) || entry.stands.length !== 2) throw usage(`${id}'s content: stands is [day, text].`, 'Write "stands": ["2026-11-25", "…"].');
    const day = dayOf(entry.stands[0], core);
    if (!day) throw usage(`${id}'s content: stands has no day ("${text(entry.stands[0])}").`, 'Write it as 2026-11-25, or 25 Nov 2026.');
    if (day > date) throw usage(`${id}'s content: stands is dated ${day}, later than today.`, 'Nothing was written.');
    lead = stands(entry.stands[1], day).value.map((l) => shows(id, 'summary', l));
  }

  // What it is, a paragraph or more.
  const what = text(entry.what).split('\n').map((l) => l.replace(/\s+$/, ''));
  while (what.length && !what[0]) what.shift();
  while (what.length && !what[what.length - 1]) what.pop();
  if (!what.length) throw usage(`${id}'s content has no what.`, 'Write "what": "…".');
  for (const l of what) if (l) shows(id, 'What it is (what)', l);

  // Its steps, in order: s1, s2, …
  const known = new Set([...people, ...agents]);
  const states = core.v2.steps.STATES;
  const steps = [];
  for (const [i, row] of list('steps').entries()) {
    if (!Array.isArray(row) || row.length < 3 || row.length > 4) throw usage(`${id}'s content: step ${i + 1} is [mark, who, what, note].`, 'Write ["todo", "you", "…", ""].');
    const [mark, who, words, extra] = row;
    if (!states.includes(mark)) throw usage(`${id}'s content: step ${i + 1} has the mark "${text(mark)}".`, `A mark is ${states.join(', ')}.`);
    if (!text(words).trim()) throw usage(`${id}'s content: step ${i + 1} has no words (what).`, 'Write what the step is.');
    const w = whoOf(id, who, core, known, classes);
    const more = extra && typeof extra === 'object' && !Array.isArray(extra) ? extra : { note: extra === undefined || extra === null ? '' : extra };
    const odd = Object.keys(more).filter((k) => !['to', 'after', 'by', 'moved', 'note'].includes(k));
    if (odd.length) throw usage(`${id}'s content: step ${i + 1} has ${odd.join(', ')}.`, 'The fourth is text, or { to, after, by, moved, note }.');
    // Who to: by the arrow, or by `to`; given both ways, they have to agree.
    if (more.to !== undefined) {
      const given = [...new Set([].concat(more.to).map((x) => text(x).trim()).filter(Boolean).map((x) => (/^you$/i.test(x) ? core.YOU : x)))];
      for (const n of given) if (n !== core.YOU && !known.has(n)) throw usage(`${id}'s content: step ${i + 1} is to ${n}, who is in neither people nor agents.`, 'Supply the name in one of them.');
      if (w.to.length && (w.to.length !== given.length || w.to.some((x) => !given.includes(x)))) throw usage(`${id}'s content: step ${i + 1} says who to twice, and not the same.`, 'Keep the arrow or to.');
      w.to = given;
    }
    const by = more.by === undefined || more.by === '' ? '' : dayOf(more.by, core);
    if (by === null) throw usage(`${id}'s content: step ${i + 1}'s by is "${text(more.by)}", which is no date.`, 'Write it as 2026-12-01.');
    // The day it last moved, from the data owner's own source: at the move to schema 2 only (the writer stamps it after).
    const moved = more.moved === undefined || more.moved === '' ? '' : dayOf(more.moved, core);
    if (moved === null) throw usage(`${id}'s content: step ${i + 1}'s moved is "${text(more.moved)}", which is no date.`, 'Write it as 2026-11-20.');
    if (moved && !['sent', 'doing', 'done', 'dropped'].includes(mark)) throw usage(`${id}'s content: step ${i + 1} is ${mark}, and one that hasn't started hasn't moved.`, 'Leave moved out, or mark it sent, doing, done or dropped.');
    if (moved > date) throw usage(`${id}'s content: step ${i + 1}'s moved is ${moved}, later than today.`, 'Nothing was written.');
    const after = [].concat(more.after === undefined ? [] : more.after).map((x) => String(x).trim()).filter(Boolean);
    steps.push({ id: `s${i + 1}`, state: mark, who: w.who, to: w.to, what: text(words), after, by, moved, extra: [] });
    if (text(more.note).trim()) note(`  - s${i + 1}: ${text(more.note).replace(/\s+/g, ' ').trim()}`);
    else if (more.note !== undefined && typeof more.note !== 'string') throw usage(`${id}'s content: step ${i + 1}'s note is text.`, 'Write it as text.');
  }
  if (!steps.length) throw usage(`${id}'s content has no step.`, 'Write "steps": [["todo", "you", "…", ""]].');
  for (const s of steps) S2.checkNew(steps, s);

  // Its evidence: a quote that stands, a source without its words, or a link or a file.
  const sources = { transcripts: [], slack: [], entries: [] };
  const links = []; const records = []; const evidence = [];
  const add = (l, v) => { if (!l.includes(v)) l.push(v); };
  let quotes = 0;
  for (const e of list('evidence')) {
    if (!e || typeof e !== 'object' || Array.isArray(e)) throw usage(`${id}'s content: an evidence entry is an object.`, 'Write {"who": "…", "quote": "…", "ref": "…"}.');
    const odd = Object.keys(e).filter((k) => !EVIDENCE.includes(k));
    if (odd.length) throw usage(`${id}'s content: an evidence entry has ${odd.join(', ')}.`, `It has: ${EVIDENCE.join(', ')}.`);
    const ref = text(e.ref).trim(); const url = text(e.url).trim();
    if (!ref === !url) throw usage(`${id}'s content: an evidence entry has ${ref ? 'both a ref and a url, and takes one' : 'no ref or a url'}.`, 'Give the one it stands on.');
    const who = /^you$/i.test(text(e.who).trim()) ? core.YOU : text(e.who).trim();
    const quote = text(e.quote);
    let kind = null; let at = null;
    if (url) {
      if (!/^https:\/\/\S+$/.test(url)) throw usage(`${id}'s content: an evidence url is https, and "${url}" isn't.`, 'Nothing was written.');
      if (new Map(core.CONTRACTS[2]).get('slack').pattern.test(url)) { kind = 'slack'; at = url; }
    } else if (ref.startsWith('journal/')) { kind = 'entries'; at = `${vault}:${ref}`; } else {
      const p = core.v2.refs.parse(ref);
      if (p) { kind = p.vault === vault && p.path.startsWith('journal/') ? 'entries' : 'transcripts'; at = ref; } else if (!/^[^\s:#]+\/[^\s:#]+\.[A-Za-z0-9]+$/.test(ref)) throw usage(`${id}'s content: the evidence ref "${ref}" isn't a source ref or a file.`, 'Write <vault>:<path>#L<line>, journal/…#L<line>, or a file\'s path.');
    }
    if (kind && quote.trim()) {
      const q = quoteIt({ kind, ref: at, words: quote, who });
      if (evidence.length) evidence.push('');
      evidence.push(...q.section.value.map((l) => shows(id, 'Evidence', l)));
      quotes += 1;
    } else if (!kind && quote.trim()) note(`  - evidence: ${[who, text(e.when).trim(), text(e.where).trim()].filter(Boolean).join(' · ')}: ${quote.replace(/\s+/g, ' ').trim()} (${url || ref})`);
    if (kind) add(sources[kind], at); else if (url) add(links, url); else add(records, ref);
  }

  // What was folded in, and the files it names.
  const folded = list('folded').map((row) => {
    if (!Array.isArray(row) || row.length !== 2) throw usage(`${id}'s content: folded is [id, words].`, 'Write ["OI-0123", "…"].');
    const hit = items.find((x) => x.id === row[0]);
    if (!hit) throw usage(`${id}'s content: folded names ${text(row[0])}, which no record is.`, 'Nothing was written.');
    return shows(id, 'Folded in and related', `- [[${hit.basename}|${hit.id}]]${text(row[1]).trim() ? ` · ${text(row[1]).replace(/\s+/g, ' ').trim()}` : ''}`);
  });
  for (const row of list('records')) {
    const p = Array.isArray(row) ? text(row[1]).trim() : '';
    if (!p) throw usage(`${id}'s content: records is [label, path].`, 'Write ["…", "agent/notes/plan.md"].');
    if (/^https?:/i.test(p)) throw usage(`${id}'s content: a record is a file, and "${p}" is a URL.`, 'Put it in evidence as a url: it goes to links.');
    add(records, p);
  }
  return { lead, what, steps, notes, evidence, folded, sources, links, records, quotes };
}

module.exports = { entriesOf, contentOf };
