'use strict';
/*
 * Open Items — his open items as a dashboard: what's on him, what's high, what's overdue, what
 * he's waiting on and what he's owed, his four focus groups first, every item one click away.
 *
 * Work Journal writes one Markdown file per item into open-items/ (its agent/FORMAT.md, "The
 * open-item records (schema 1)"), with the item in its properties and the context in its body.
 * This view reads those properties live from Obsidian's cache. It never writes an item: when he
 * acts, the act goes to Work Journal. Groups, their sections and their order come from
 * open-items/GROUPS.md, his vault's data, never from this code.
 *
 * No build step: this file is the plugin. Its engine block is the data layer's one engine
 * (plugins-src/_data-core/core.js), held identical by tests/data-core.test.js.
 * Tests: node --test tests/open-items.test.js
 */

const obsidian = require('obsidian');
const { ItemView, Plugin, Notice, setIcon, MarkdownRenderChild, Keymap, Menu, Modal } = obsidian;

const VIEW_TYPE = 'open-items';
// What his screen calls them (his word, 2026-11-28: "'items' is not a correct object noun"; the Operations Ledger's own noun).
// Record names, `type: open-item`, the folder, the block's name and the CLI keep theirs until the ledger migration.
const SCREEN_NAME = 'Open operations';
const UI_KEY = 'open-items-ui';

/* data-core:begin
 * The data layer's engine, shared by every dashboard plugin (DATA.md, "Agents see what he sees").
 * Its one source is plugins-src/_data-core/core.js. Each plugin carries this block byte for byte,
 * and tests/data-core.test.js holds every copy identical to the source. Edit the source, then run
 *   node obsidian/plugins-src/_data-core/sync-core.js
 * Pure functions only: no Obsidian, no file system, no clock (callers pass `today`).
 */
const DataCore = (() => {
  'use strict';

  const ENGINE = 1;
  const DAY = 86400000;
  const has = (o, k) => o !== null && o !== undefined && Object.prototype.hasOwnProperty.call(o, k);

  /* ── Text ─────────────────────────────────────────────────────────────── */

  const text = (v) => (v === null || v === undefined ? '' : String(v).trim());
  const asList = (v) => (Array.isArray(v) ? v : v === null || v === undefined || v === '' ? [] : [v]);
  const plural = (n, one, many) => n + ' ' + (n === 1 ? one : many || one + 's');
  const words = (s) => text(s).split(/\s+/).filter(Boolean).length;
  // The number in an id ("T07" → 7, "OI-0123" → 123); an id with none sorts last.
  const idNumber = (id) => {
    const m = /(\d+)/.exec(String(id));
    return m ? Number(m[1]) : Number.MAX_SAFE_INTEGER;
  };

  /* ── Dates: local days, as his screen shows them ──────────────────────── */

  function startOfDay(ms) {
    const d = new Date(ms);
    d.setHours(0, 0, 0, 0);
    return d.getTime();
  }

  // A date property: "YYYY-MM-DD", a datetime, a Date or a moment, as local midnight; else null.
  function parseDate(v) {
    if (v === null || v === undefined || v === '') return null;
    if (typeof v === 'number') return isNaN(v) ? null : startOfDay(v);
    if (v instanceof Date) return isNaN(v.getTime()) ? null : startOfDay(v.getTime());
    const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(v).trim());
    if (m) return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])).getTime();
    if (typeof v === 'object' && typeof v.valueOf === 'function') {
      const n = Number(v.valueOf());
      return isNaN(n) ? null : startOfDay(n);
    }
    return null;
  }

  // A real calendar date written YYYY-MM-DD (2026-02-30 is not one).
  function isIsoDate(v) {
    if (v instanceof Date) return !isNaN(v.getTime());
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(typeof v === 'string' ? v : '');
    if (!m) return false;
    const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
    return d.getFullYear() === Number(m[1]) && d.getMonth() === Number(m[2]) - 1 && d.getDate() === Number(m[3]);
  }

  function dayLabel(ms, today) {
    if (ms === null || ms === undefined) return '';
    const diff = Math.round((ms - today) / DAY);
    if (diff === 0) return 'today';
    if (diff === 1) return 'tomorrow';
    if (diff === -1) return 'yesterday';
    if (diff < 0 && diff > -7) return `${-diff} days ago`;
    if (diff > 0 && diff < 7) return `in ${diff} days`;
    const d = new Date(ms);
    const sameYear = d.getFullYear() === new Date(today).getFullYear();
    return d.toLocaleDateString(undefined, sameYear ? { month: 'short', day: 'numeric' } : { month: 'short', day: 'numeric', year: 'numeric' });
  }

  /* ── Links: Obsidian's own resolution (1.15.1, metadataCache.getLinkpathDest) ── */

  const WIKILINK = /^\[\[[^\]]+\]\]$/;
  const URL_FORM = /^https?:\/\/\S+$/;

  // "[[a/b/T02-x#Job|alias]]" → "a/b/T02-x"; anything else is kept as written (trimmed).
  function linkTarget(v) {
    let s = text(v);
    if (!s) return null;
    const wiki = /^!?\[\[([^\]]+)\]\]$/.exec(s);
    if (wiki) s = wiki[1].split('|')[0].split('#')[0].trim();
    return s || null;
  }

  const baseName = (p) => { const i = p.lastIndexOf('/'); return i === -1 ? p : p.slice(i + 1); };
  const dirName = (p) => { const i = p.lastIndexOf('/'); return i === -1 ? '' : p.slice(0, i); };

  // Every vault path, by lowercased file name, for resolving links.
  function linkIndex(paths) {
    const byName = new Map();
    for (const p of paths) {
      const k = baseName(p).toLowerCase();
      if (!byName.has(k)) byName.set(k, []);
      byName.get(k).push(p);
    }
    return byName;
  }

  /*
   * Resolve a link as Obsidian does, and say whether the answer was a choice among several:
   * { path, ambiguous }. Ambiguous means Obsidian picked one of several files by its own rule
   * (the source's folder, then the shortest path), so the same link can reach another file in
   * another vault. A unique name, an exact path or a relative path is never ambiguous.
   */
  function resolveLink(linkpath, sourcePath, index) {
    const none = { path: null, ambiguous: false };
    if (!linkpath) return none;
    let r = linkpath.toLowerCase();
    let n = baseName(r);
    let a = null;
    if (n.includes('.')) a = index.get(n) || null;
    if (!a) {
      r = (linkpath + '.md').toLowerCase();
      n = baseName(r);
      a = index.get(n) || null;
    }
    if (!a) return none;
    if (n === r && a.length === 1) return { path: a[0], ambiguous: false };
    let s = dirName(sourcePath || '').toLowerCase();
    if (r.startsWith('./') || r.startsWith('../')) {
      if (r.startsWith('./../')) r = r.substr(2);
      if (r.startsWith('./')) {
        if (s !== '') s += '/';
        r = s + r.substring(2);
      } else {
        while (r.startsWith('../')) { r = r.substr(3); s = dirName(s); }
        if (s !== '') s += '/';
        r = s + r;
      }
      for (const d of a) if (d.toLowerCase() === r) return { path: d, ambiguous: false };
    }
    if (r.startsWith('/')) r = r.substr(1);
    // A bare name that matches a file at the root wins there, but other files share the name:
    // in another vault the same link may reach one of them.
    for (const d of a) if (d.toLowerCase() === r) return { path: d, ambiguous: !linkpath.includes('/') && a.length > 1 };
    if (linkpath.startsWith('/')) return none;
    const near = [];
    const far = [];
    for (const d of a) {
      const h = d.toLowerCase();
      if (h.endsWith(r)) (h.startsWith(s) ? near : far).push(d);
    }
    const byLength = (x, y) => x.length - y.length;
    near.sort(byLength);
    far.sort(byLength);
    const hits = near.concat(far);
    // One match in the link's own folder (or below it) wins in every vault, since that relation
    // travels with the files; Obsidian chose only when several were near, or none and several far.
    return { path: hits[0] || null, ambiguous: near.length > 1 || (near.length === 0 && far.length > 1) };
  }
  const resolveLinkpath = (linkpath, sourcePath, index) => resolveLink(linkpath, sourcePath, index).path;

  /* ── The contract engine ──────────────────────────────────────────────── */

  // The rules every set shares; a set adds its own (state, …) and may reword one ("says").
  // An error hides or misstates an item; a warning doesn't.
  const RULES = {
    unreadable: { level: 'error', says: "a file whose properties Obsidian can't read (no frontmatter, or YAML it rejects), so it's invisible on his screen too" },
    missing: { level: 'error', says: 'a property is missing' },
    empty: { level: 'error', says: 'a required property is empty' },
    value: { level: 'error', says: 'a value outside its fixed set' },
    date: { level: 'error', says: 'a date that is not YYYY-MM-DD' },
    id: { level: 'error', says: "an id not in the set's form" },
    'id-name': { level: 'error', says: "the id doesn't match the file name" },
    text: { level: 'error', says: 'a text property holding a list, number or true/false' },
    bool: { level: 'error', says: 'a true/false property holding something else' },
    'link-form': { level: 'error', says: 'a link that is not a quoted wikilink (or, where allowed, a URL)' },
    'ref-form': { level: 'error', says: "a reference not in its set's form" },
    list: { level: 'error', says: 'a list property holding something other than a list of text' },
    schema: { level: 'error', says: 'a schema number this reader does not know' },
    'duplicate-id': { level: 'error', says: 'two files with the same id' },
    'link-unresolved': { level: 'error', says: "a link that doesn't resolve" },
    'link-not-item': { level: 'error', says: "a link to a file that isn't one of the set's items" },
    'link-cycle': { level: 'error', says: 'live items whose links wait on each other in a ring, so none of them can move' },
    'no-schema': { level: 'warning', says: 'no schema number (read as schema 1)' },
    'unknown-key': { level: 'warning', says: 'properties the contract does not list (counted, never named)' },
    style: { level: 'warning', says: 'YAML Obsidian reads but the contract avoids (comments, single quotes, block text, tags, blank lines)' },
    'future-date': { level: 'warning', says: 'a date after today where only a past date makes sense' },
    length: { level: 'warning', says: 'text longer than its word limit' },
    'link-ambiguous': { level: 'warning', says: 'a link whose name matches several files, so Obsidian picks one by its own rules' },
    step: { level: 'error', says: 'a steps property that is not a list of steps, or an entry that is not one' },
    'step-id': { level: 'error', says: "a step whose id is missing, or isn't s and digits" },
    'step-dup': { level: 'error', says: 'two steps with one id' },
    'step-state': { level: 'error', says: 'a step in a state outside todo, doing, sent, scheduled, done and dropped' },
    'step-text': { level: 'error', says: 'a step whose words are missing, are not text, or hold a line break' },
    'step-who': { level: 'error', says: 'a step that nobody does, or whose names are not text' },
    'step-to': { level: 'error', says: "a sent step with nobody it's sent to, or whose names are not text" },
    'step-after': { level: 'error', says: "a step that waits on one the item doesn't have" },
    'step-ring': { level: 'error', says: 'steps that wait on each other in a ring, so none of them can start' },
    'step-by': { level: 'error', says: 'a scheduled step with no day' },
    'step-date': { level: 'error', says: "a step's by or moved that is not YYYY-MM-DD" },
  };
  // Text that's only spaces is blank: his screen shows nothing for it either.
  const blank = (v) => v === null || v === undefined || (typeof v === 'string' && v.trim() === '') || (Array.isArray(v) && v.length === 0);

  /*
   * One file's properties against a contract: [[key, spec], …] in the set's order.
   * spec: { kind, required, optional, values, pattern, maxWords, notAfterToday, known, strict }.
   *   kind 'fixed'   a value from spec.values
   *        'schema'  a number in spec.known
   *        'date'    YYYY-MM-DD (notAfterToday: a later one is a warning)
   *        'id'      a string matching spec.pattern
   *        'text'    a string (maxWords: a longer one is a warning)
   *        'bool'    true or false
   *        'links'   a list of quoted wikilinks
   *        'sources' a list of quoted wikilinks or URLs
   *        'link'    one quoted wikilink or URL
   *        'refs'    a list of strings matching spec.pattern
   *        'texts'   a list of non-empty strings
   *        'steps'   a list of step objects (below), its problems named once each
   * A property is expected unless spec.optional; a required one may not be empty.
   * Properties the contract doesn't list are counted, never named (a stray line's key can be content).
   * Returns [{ rule, key, count? }]: names, never values.
   */
  function validate(fm, contract, { today } = {}) {
    const problems = [];
    const add = (rule, key) => problems.push({ rule, key });
    const listOf = (v, ok) => Array.isArray(v) && v.every((x) => typeof x === 'string' && ok(x));
    for (const [key, spec] of contract) {
      const present = has(fm, key);
      const v = present ? fm[key] : undefined;
      if (spec.kind === 'schema') {
        // strict: the set requires its schema number; otherwise a missing one reads as the first.
        if (!present || blank(v)) add(spec.strict ? (present ? 'empty' : 'missing') : 'no-schema', key);
        else if (!(spec.known || [1]).includes(v)) add('schema', key);
        continue;
      }
      if (!present) { if (!spec.optional) add('missing', key); continue; }
      if (blank(v)) { if (spec.required) add('empty', key); continue; }
      switch (spec.kind) {
        case 'fixed': if (!spec.values.includes(v)) add('value', key); break;
        case 'date':
          if (!isIsoDate(v)) add('date', key);
          else if (spec.notAfterToday && today !== undefined && parseDate(v) > today) add('future-date', key);
          break;
        case 'id': if (typeof v !== 'string' || !spec.pattern.test(v)) add('id', key); break;
        case 'text':
          if (typeof v !== 'string') add('text', key);
          else if (spec.maxWords && words(v) > spec.maxWords) add('length', key);
          break;
        case 'bool': if (typeof v !== 'boolean') add('bool', key); break;
        case 'links': if (!listOf(v, (x) => WIKILINK.test(x))) add('link-form', key); break;
        case 'sources': if (!listOf(v, (x) => WIKILINK.test(x) || URL_FORM.test(x))) add('link-form', key); break;
        case 'link': if (typeof v !== 'string' || !(WIKILINK.test(v) || URL_FORM.test(v))) add('link-form', key); break;
        case 'refs': if (!listOf(v, (x) => spec.pattern.test(x))) add('ref-form', key); break;
        case 'texts': if (!listOf(v, (x) => x.trim() !== '')) add('list', key); break;
        case 'steps': for (const rule of new Set(parseSteps(v).problems.map((p) => p.rule))) add(rule, key); break;
        default: break;
      }
    }
    const known = new Set(contract.map(([k]) => k));
    const unknown = Object.keys(fm || {}).filter((k) => !known.has(k)).length;
    if (unknown) problems.push({ rule: 'unknown-key', key: null, count: unknown });
    return problems;
  }

  // The id against the file name: `prefix` captures the id at the start of the basename.
  function idName(fm, basename, prefix, key = 'id') {
    const v = fm && fm[key];
    if (typeof v !== 'string') return [];
    const m = prefix.exec(basename || '');
    return m && m[1] === v ? [] : [{ rule: 'id-name', key }];
  }

  /* ── Steps: an item's steps, a list of objects ────────────────────────── */

  // { id, state, who, to, what, after, by, moved }: the one reading of it, and the one writing.
  // The property holds one flow mapping per step, one per line, in STEP_KEYS' order.
  const STEP_KEYS = ['id', 'state', 'who', 'to', 'what', 'after', 'by', 'moved'];
  const STEP_STATES = ['todo', 'doing', 'sent', 'scheduled', 'done', 'dropped'];
  const STEP_ID = /^s\d+$/;
  // A step stays on one line: the characters text in it can't hold.
  const LINE_BREAK = /[\n\r\u0085\u2028\u2029]/;

  // A list of steps as the cache gives it (or undefined): the steps, and what is wrong with them,
  // each with the index of its step. Nothing is dropped: a bad one is named, then read as it stands.
  function parseSteps(value) {
    const problems = [];
    const bad = (rule, index) => problems.push({ rule, index });
    if (value === null || value === undefined) return { steps: [], problems };
    if (!Array.isArray(value)) { bad('step', -1); return { steps: [], problems }; }
    const names = (v, i, rule) => {
      const out = [];
      for (const n of v === null || v === undefined ? [] : asList(v)) {
        if (typeof n === 'string' && n.trim() !== '' && !LINE_BREAK.test(n)) out.push(n.trim());
        else bad(rule, i);
      }
      return out;
    };
    const day = (v, i) => {
      if (v === null || v === undefined || v === '') return '';
      if (isIsoDate(v)) return v instanceof Date ? isoDay(v) : v;
      bad('step-date', i);
      return '';
    };
    const steps = [];
    const at = [];
    const ids = new Set();
    value.forEach((raw, i) => {
      if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) { bad('step', i); return; }
      const id = typeof raw.id === 'string' ? raw.id.trim() : '';
      if (!STEP_ID.test(id)) bad('step-id', i);
      else if (ids.has(id)) bad('step-dup', i);
      ids.add(id);
      const state = typeof raw.state === 'string' ? raw.state.trim() : '';
      if (!STEP_STATES.includes(state)) bad('step-state', i);
      // His words as written, spaces and all; only spaces are none.
      const what = typeof raw.what === 'string' ? raw.what : text(raw.what);
      if (typeof raw.what !== 'string' || what.trim() === '' || LINE_BREAK.test(what)) bad('step-text', i);
      const who = names(raw.who, i, 'step-who');
      if (!who.length && !problems.some((p) => p.rule === 'step-who' && p.index === i)) bad('step-who', i);
      const to = names(raw.to, i, 'step-to');
      if (state === 'sent' && !to.length && !problems.some((p) => p.rule === 'step-to' && p.index === i)) bad('step-to', i);
      const by = day(raw.by, i);
      const moved = day(raw.moved, i);
      if (state === 'scheduled' && by === '' && (raw.by === undefined || raw.by === null || raw.by === '')) bad('step-by', i);
      const after = names(raw.after, i, 'step-after');
      steps.push({ id, state, who, to, what, after, by, moved, extra: Object.entries(raw).filter(([k]) => !STEP_KEYS.includes(k)) });
      at.push(i);
    });
    // Across them: a step waits only on steps the item has, and never in a ring.
    const byId = new Map(steps.map((s) => [s.id, s]));
    steps.forEach((s, n) => { if (s.after.some((a) => !byId.has(a))) bad('step-after', at[n]); });
    const ring = inRings(steps, (s) => s.after.map((a) => byId.get(a)).filter(Boolean));
    steps.forEach((s, n) => { if (ring.includes(s)) bad('step-ring', at[n]); });
    problems.sort((a, b) => (a.index - b.index) || 0);
    return { steps, problems };
  }

  // A Date is a YAML timestamp, which is UTC midnight: its day is the UTC day.
  const isoDay = (d) => d.toISOString().slice(0, 10);

  // Text as a double-quoted YAML value: JSON, with the controls YAML won't take unescaped.
  const quoted = (v) => JSON.stringify(v).replace(/[\u007f-\u009f\ufeff\u2028\u2029]/g, (c) => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'));

  // The canonical lines for a list of steps. Throws rather than write what can't be read back.
  function formatSteps(steps) {
    return steps.map((s, i) => {
      const fail = (why) => { throw new Error(`step ${i + 1}: ${why}`); };
      const names = (v) => asList(v === undefined ? null : v);
      const safe = (t) => { if (typeof t !== 'string') fail('a text that is not a text'); if (LINE_BREAK.test(t)) fail('a line break in it'); return t; };
      if (!STEP_ID.test(s.id || '')) fail('its id is not s and digits');
      if (!STEP_STATES.includes(s.state)) fail('its state is not one of the six');
      const parts = [`id: ${s.id}`, `state: ${s.state}`];
      if (names(s.who).length) parts.push(`who: [${names(s.who).map((n) => quoted(safe(n))).join(', ')}]`);
      if (names(s.to).length) parts.push(`to: [${names(s.to).map((n) => quoted(safe(n))).join(', ')}]`);
      parts.push(`what: ${quoted(safe(s.what || ''))}`);
      const after = names(s.after);
      for (const a of after) if (!STEP_ID.test(a)) fail('a step it waits on is not an id');
      if (after.length) parts.push(`after: [${after.join(', ')}]`);
      for (const key of ['by', 'moved']) {
        if (!s[key]) continue;
        if (!isIsoDate(s[key])) fail(`its ${key} is not a date`);
        parts.push(`${key}: ${s[key] instanceof Date ? isoDay(s[key]) : s[key]}`);
      }
      for (const [k, v] of s.extra || []) parts.push(`${quoted(k)}: ${JSON.stringify(v)}`); // quoted, or "null" reads as a blank key
      return `- {${parts.join(', ')}}`;
    });
  }

  // The first ready step that isn't scheduled for a later day; if all are, the first of them.
  function nextOf(ready, today) {
    const later = (s) => s.state === 'scheduled' && (() => { const by = parseDate(s.by); return by !== null && by > today; })();
    return ready.find((s) => !later(s)) || ready[0] || null;
  }

  // What a list of steps says: what's next, who it waits on, how far along, when it last moved.
  // you: the name his own steps carry; today: local midnight.
  function deriveSteps(steps, { you, today }) {
    const closed = (s) => s.state === 'done' || s.state === 'dropped';
    const byId = new Map(steps.map((s) => [s.id, s]));
    const open = steps.filter((s) => !closed(s));
    const blocked = (s) => s.after.some((a) => { const b = byId.get(a); return !b || !closed(b); });
    const ready = open.filter((s) => !blocked(s));
    const waits = [];
    const add = (names) => { for (const n of names) if (!waits.includes(n)) waits.push(n); };
    for (const s of ready) {
      if (s.state === 'sent') add(s.to);
      else if (s.state === 'scheduled') { const by = parseDate(s.by); if (by !== null && by <= today) add(s.who); } else add(s.who);
    }
    const waitingOn = [...waits.filter((n) => n === you), ...waits.filter((n) => n !== you)];
    let newestMoved = null;
    for (const s of steps) { const m = parseDate(s.moved); if (m !== null && (newestMoved === null || m > newestMoved)) newestMoved = m; }
    return {
      open, next: nextOf(ready, today), waitingOn,
      done: steps.filter((s) => s.state === 'done').length,
      total: steps.filter((s) => s.state !== 'dropped').length,
      blockedIds: open.filter(blocked).map((s) => s.id),
      newestMoved, movedDays: newestMoved === null ? null : Math.round((today - newestMoved) / DAY),
    };
  }

  const steps = Object.freeze({ KEYS: STEP_KEYS, STATES: STEP_STATES, lineBreak: LINE_BREAK, parse: parseSteps, format: formatSteps, derive: deriveSteps });

  /* ── Across files ─────────────────────────────────────────────────────── */

  // One item per real file: a file reached by two paths (a symlinked folder) counts once,
  // by its shortest path. `entries` carry `real` (the file's real path) and `path`.
  function onePerFile(entries) {
    const byReal = new Map();
    for (const e of entries) {
      const real = e.real || e.path;
      const prev = byReal.get(real);
      if (!prev || e.path.length < prev.path.length) byReal.set(real, e);
    }
    return [...byReal.values()];
  }

  // Two items with one key both show, and both are named. keyOf(item) → the uniqueness key.
  function duplicates(items, keyOf, key = 'id') {
    const groups = new Map();
    for (const it of items) {
      const k = keyOf(it);
      if (!groups.has(k)) groups.set(k, []);
      groups.get(k).push(it);
    }
    const problems = [];
    for (const g of groups.values()) if (g.length > 1) for (const it of g) problems.push({ rule: 'duplicate-id', path: it.path, key });
    return problems;
  }

  /*
   * Each wikilink in `raws` (URLs are skipped) against the vault: unresolved, ambiguous, or,
   * when mustBeItem, reaching a file that isn't one of the set's items.
   * resolve(target, sourcePath) → { path, ambiguous } | null; isItem(path) → boolean.
   */
  function checkLinks(path, key, raws, { resolve, isItem, mustBeItem = false }) {
    const problems = [];
    for (const raw of asList(raws)) {
      if (typeof raw !== 'string' || !WIKILINK.test(raw.trim())) continue;
      // "[[#Heading]]", "[[ ]]", "[[|alias]]" name no file: unresolved, and Obsidian's resolver
      // is never asked about nothing (it throws on a null link).
      const target = linkTarget(raw);
      if (!target) { problems.push({ rule: 'link-unresolved', path, key }); continue; }
      const hit = resolve(target, path);
      if (!hit || !hit.path) problems.push({ rule: 'link-unresolved', path, key });
      else {
        if (hit.ambiguous) problems.push({ rule: 'link-ambiguous', path, key });
        if (mustBeItem && !isItem(hit.path)) problems.push({ rule: 'link-not-item', path, key });
      }
    }
    return problems;
  }

  // The items that wait on themselves round a ring: edgesOf(item) → the live items it waits on.
  function inRings(items, edgesOf) {
    const index = new Map();
    const low = new Map();
    const stack = [];
    const on = new Set();
    const out = new Set();
    let n = 0;
    const visit = (t) => {
      index.set(t, n); low.set(t, n); n++;
      stack.push(t); on.add(t);
      for (const u of edgesOf(t)) {
        if (!index.has(u)) { visit(u); low.set(t, Math.min(low.get(t), low.get(u))); }
        else if (on.has(u)) low.set(t, Math.min(low.get(t), index.get(u)));
      }
      if (low.get(t) === index.get(t)) {
        const group = [];
        let u;
        do { u = stack.pop(); on.delete(u); group.push(u); } while (u !== t);
        if (group.length > 1 || edgesOf(t).includes(t)) group.forEach((x) => out.add(x));
      }
    };
    for (const t of items) if (!index.has(t)) visit(t);
    return items.filter((t) => out.has(t));
  }

  // The check's answer: each problem once, by rule, and how many files have errors and warnings.
  function summarize(problems, rules) {
    const seen = new Set();
    const once = problems.filter((p) => { const k = [p.rule, p.path, p.key, p.line].join('\u0000'); return !seen.has(k) && seen.add(k); });
    const level = (rule) => (has(rules, rule) ? rules[rule].level : 'error');
    const byRule = {};
    for (const p of once) {
      const r = byRule[p.rule] || (byRule[p.rule] = { level: level(p.rule), says: has(rules, p.rule) ? rules[p.rule].says : p.rule, files: [] });
      if (!r.files.includes(p.path)) r.files.push(p.path);
    }
    const errorFiles = new Set(once.filter((p) => level(p.rule) !== 'warning').map((p) => p.path)).size;
    const warningFiles = new Set(once.filter((p) => level(p.rule) === 'warning').map((p) => p.path)).size;
    return { problems: once, byRule, errorFiles, warningFiles };
  }

  // The check on his screen: the count of files with errors, at the top of Needs You.
  // say(n) is the set's sentence for n files.
  function withCheck(data, check, rules, say) {
    data.check = check;
    if (check.errorFiles) {
      const first = check.problems.find((x) => !has(rules, x.rule) || rules[x.rule].level !== 'warning');
      data.brief = data.brief || [];
      data.brief.unshift({ tone: 'warn', icon: 'file-warning', path: first && first.path, text: say(check.errorFiles) });
    }
    return data;
  }

  /* ── Colours: each name keeps one hue everywhere ──────────────────────── */

  const HUES = [35, 65, 95, 135, 165, 195, 220, 245, 270, 295, 320];
  function fnv(s) {
    let h = 0x811c9dc5;
    for (const c of String(s || '')) {
      h ^= c.charCodeAt(0);
      h = Math.imul(h, 0x01000193) >>> 0;
    }
    return h;
  }
  const hueOf = (name) => HUES[fnv(name) % HUES.length];
  // Hues for the names on screen: each keeps its own unless another took it first.
  function assignHues(names) {
    const out = {};
    const taken = new Set();
    for (const name of [...new Set(names)].sort()) {
      let i = fnv(name) % HUES.length;
      for (let k = 0; k < HUES.length && taken.has(HUES[i]); k++) i = (i + 1) % HUES.length;
      out[name] = HUES[i];
      taken.add(HUES[i]);
    }
    return out;
  }

  return Object.freeze({
    ENGINE, DAY, has, text, asList, plural, words, idNumber,
    startOfDay, parseDate, isIsoDate, dayLabel,
    WIKILINK, URL_FORM, linkTarget, linkIndex, resolveLink, resolveLinkpath,
    RULES, blank, validate, idName, steps,
    onePerFile, duplicates, checkLinks, inRings, summarize, withCheck,
    HUES, hueOf, assignHues,
  });
})();
/* data-core:end */

/* ────────────────────────────────────────────────────────────────────────
   The open-item set, schema 1 (DATA.md; the schema's home is Work Journal's agent/FORMAT.md,
   "The open-item records"). Pure functions over properties, shared by his screen and the
   open-items CLI, so an agent asking "what's waiting on him?" gets his screen's answer.
   Groups are data (open-items/GROUPS.md), never values in this code.
   ──────────────────────────────────────────────────────────────────────── */

const SCHEMAS = [1, 2];
const ITEM_TYPE = 'open-item';
const GROUPS_TYPE = 'open-item-groups';
const LISTS = {
  workstreams: { type: 'open-item-workstreams', file: 'WORKSTREAMS', key: 'workstreams' },
  tags: { type: 'open-item-tags', file: 'TAGS', key: 'allowed' },
  systems: { type: 'open-item-systems', file: 'SYSTEMS', key: 'systems' },
};
// One flat folder named open-items, wherever the vault holds it (DATA.md rule 5).
const ITEM_FILE = /(^|\/)open-items\/[^/]+\.md$/;
const YOU = 'Dom';
const CLOSED = new Set(['done', 'dropped']);
const STATUSES = ['not-started', 'in-progress', 'waiting', 'done', 'dropped'];
const KINDS = ['project', 'task', 'ask', 'owed'];
const ROLES = ['doing', 'driving', 'aware', 'handed-off'];
const HORIZONS = ['now', 'next', 'later', 'tabled'];
const PRIORITIES = ['high', 'medium', 'low'];
// States the core works out; a typed one is an error (TAGS.md).
const COMPUTED_TAGS = ['stalled', 'scheduled', 'sent-awaiting-reply', 'no-source'];
const STALL_DAYS = 7;
const UNMIGRATED = 'Not yet migrated';
const SILENT_DAYS = 14;
const CLASS = 'open-item-record';

/* ── References: a transcript's or an entry's line, a Slack permalink ───── */

const REF = /^([^:#\n]+):([^\n]+?)(?:#L(\d+)(?:@([A-Za-z0-9._-]+))?)?$/;
const SLACK = /^https:\/\/[^\s/]+\.slack\.com\/archives\/([A-Z0-9]+)\/\S+$/;
const HTTPS = /^https:\/\/\S+$/;
const LINEAR = /^[A-Z][A-Z0-9]*(-[A-Z][A-Z0-9]*)*-\d+$/;

// encodeURIComponent leaves these, and a parenthesis ends a Markdown link early.
const encode = (v) => encodeURIComponent(v).replace(/[()!*']/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase());

const refs = Object.freeze({
  // "<vault>:<path>#L<line>@<chunk>" → { kind, vault, path, line, chunk }, or null.
  parse(ref) {
    const m = REF.exec(typeof ref === 'string' ? ref.normalize('NFC') : '');
    // A URL isn't a ref, and a path never climbs out of its vault.
    if (!m || m[2].startsWith('/') || m[2].split('/').includes('..')) return null;
    return m ? { kind: 'transcript', vault: m[1], path: m[2], line: m[3] ? Number(m[3]) : null, chunk: m[4] || '' } : null;
  },
  url(ref) {
    const r = refs.parse(ref);
    if (!r) return null;
    return `obsidian://open-at-line?vault=${encode(r.vault)}&file=${encode(r.path)}${r.line ? `&line=${r.line}` : ''}`;
  },
  isDm: (permalink) => { const m = SLACK.exec(typeof permalink === 'string' ? permalink : ''); return !!m && m[1].startsWith('D'); },
});

/* ── The lists beside the records: workstreams, tags, systems ───────────── */

// A list of strings a file's properties hold, checked for shape: { values, found, path, problems }.
function readList(files, spec, folder) {
  const hits = files.filter((f) => f.fm && f.fm.type === spec.type);
  const named = files.filter((f) => f.basename === spec.file);
  const problems = [];
  const bad = (path) => problems.push({ rule: 'lists', path, key: spec.key });
  if (!hits.length) {
    bad(named[0] ? named[0].path : `${folder}/${spec.file}.md`);
    return { values: [], found: false, path: named[0] ? named[0].path : null, problems };
  }
  for (const extra of hits.slice(1)) bad(extra.path);
  const f = hits[0];
  const raw = f.fm[spec.key];
  const values = [];
  if (!Array.isArray(raw)) bad(f.path);
  for (const v of Array.isArray(raw) ? raw : []) {
    if (typeof v !== 'string' || v.trim() === '' || values.includes(v.trim())) { bad(f.path); continue; }
    values.push(v.trim());
  }
  return { values, found: true, path: f.path, problems };
}

// "Heading / Workstream" entries, as the tree shows them: headings in order, each with its workstreams.
function readWorkstreams(list) {
  const headings = [];
  const of = new Map();
  for (const v of list.values) {
    const at = v.indexOf(' / ');
    const heading = at === -1 ? v : v.slice(0, at).trim();
    const name = at === -1 ? v : v.slice(at + 3).trim();
    if (!heading || !name) { list.problems.push({ rule: 'lists', path: list.path, key: 'workstreams' }); continue; }
    if (of.has(name)) { list.problems.push({ rule: 'lists', path: list.path, key: 'workstreams' }); continue; }
    let h = headings.find((x) => x.name === heading);
    if (!h) { h = { name: heading, workstreams: [] }; headings.push(h); }
    h.workstreams.push({ name });
    of.set(name, heading);
  }
  return { headings, of };
}

/* ── Contracts: schema 1 (closed records, and open ones not migrated yet) and schema 2 ─── */

const REF_OK = { test: (x) => refs.parse(x) !== null };

const CONTRACT1 = [
  ['type', { kind: 'fixed', values: [ITEM_TYPE], required: true }],
  ['schema', { kind: 'schema', known: [1], required: true, strict: true }],
  ['id', { kind: 'id', pattern: /^OI-\d{4,}$/, required: true }],
  ['title', { kind: 'text', required: true, maxWords: 12 }],
  ['group', { kind: 'text', required: true }],
  ['kind', { kind: 'fixed', values: ['deliverable', 'ask', 'owed', 'practice'], required: true }],
  ['priority', { kind: 'fixed', values: ['high', 'medium', 'low', 'long-term'], required: true }],
  ['status', { kind: 'fixed', values: STATUSES, required: true }],
  ['needs', { kind: 'text', required: true }],
  ['next', { kind: 'text', optional: true, maxWords: 10 }],
  ['due', { kind: 'date', optional: true }],
  ['owner', { kind: 'text', optional: true }],
  ['team_facing', { kind: 'bool', required: true }],
  ['linear', { kind: 'refs', optional: true, pattern: LINEAR }],
  ['from', { kind: 'link', optional: true }],
  ['sources', { kind: 'sources', optional: true }],
  ['routes', { kind: 'refs', optional: true, pattern: /^[^#\s][^#]*#T\d{2,}$/ }],
  ['related', { kind: 'links', optional: true }],
  ['created', { kind: 'date', required: true, notAfterToday: true }],
  ['updated', { kind: 'date', required: true, notAfterToday: true }],
  ['closed', { kind: 'date', optional: true, notAfterToday: true }],
  ['his_word', { kind: 'text', optional: true }],
];

const CONTRACT2 = [
  ['type', { kind: 'fixed', values: [ITEM_TYPE], required: true }],
  ['schema', { kind: 'schema', known: [2], required: true, strict: true }],
  ['cssclasses', { kind: 'texts', optional: true }],
  ['id', { kind: 'id', pattern: /^OI-\d{4,}$/, required: true }],
  ['title', { kind: 'text', required: true, maxWords: 12 }],
  ['one_line', { kind: 'text', required: true, maxWords: 25 }],
  ['workstream', { kind: 'text', required: true }],
  ['systems', { kind: 'texts', optional: true }],
  ['parent', { kind: 'link', optional: true }],
  ['kind', { kind: 'fixed', values: KINDS, required: true }],
  ['role', { kind: 'fixed', values: ROLES, required: true }],
  ['horizon', { kind: 'fixed', values: HORIZONS, required: true }],
  ['estimated', { kind: 'texts', optional: true }],
  ['status', { kind: 'fixed', values: STATUSES, required: true }],
  ['waiting_on', { kind: 'texts' }],
  ['people', { kind: 'texts', optional: true }],
  ['agents', { kind: 'texts', optional: true }],
  // Work Journal's rank for Featured (his 19:34 correction, 2026-11-28): set by the writer's score verb, never typed.
  ['score', { kind: 'int', min: 0, max: 1000, optional: true }],
  ['score_why', { kind: 'text', optional: true, maxWords: 40 }],
  ['steps', { kind: 'steps', optional: true }],
  ['transcripts', { kind: 'refs', optional: true, pattern: REF_OK }],
  ['slack', { kind: 'refs', optional: true, pattern: SLACK }],
  ['entries', { kind: 'refs', optional: true, pattern: REF_OK }],
  // His own prompt, in his root's prompt store, by path and line (the CLI developer's `prompt` source, 2026-11-29).
  ['prompts', { kind: 'refs', optional: true, pattern: REF_OK }],
  ['records', { kind: 'texts', optional: true }],
  ['links', { kind: 'refs', optional: true, pattern: HTTPS }],
  ['due', { kind: 'date', optional: true }],
  ['team_facing', { kind: 'bool', required: true }],
  ['linear', { kind: 'refs', optional: true, pattern: LINEAR }],
  ['from', { kind: 'link', optional: true }],
  ['routes', { kind: 'refs', optional: true, pattern: /^[^#\s][^#]*#T\d{2,}$/ }],
  ['related', { kind: 'links', optional: true }],
  ['his_word', { kind: 'text', optional: true }],
  ['created', { kind: 'date', required: true, notAfterToday: true }],
  ['updated', { kind: 'date', required: true, notAfterToday: true }],
  // Stamped by the writer (Work Journal's contract, 2026-11-28): changed by every write but a review, reviewed by a review.
  ['changed', { kind: 'text', optional: true }],
  ['reviewed', { kind: 'text', optional: true }],
  ['closed', { kind: 'date', optional: true, notAfterToday: true }],
];

// Schema 2's contract with the classes the file has: each stored class is a property, checked by this
// set's own rules (class-…), so a new class needs no release.
function contract2(classes, linkKinds = DEFAULT_LINK_KINDS) {
  const own = (classes || []).filter((c) => c.property).map((c) => [c.property, { kind: 'class', optional: true, class: c.id, many: c.many, max: c.max, number: c.number, required: c.required, values: c.values.map((v) => v.id) }]);
  // In the record's own order: what's required beside its horizon, the rest after who it's with.
  const out = [];
  for (const entry of CONTRACT2) {
    if (entry[0] === 'estimated') out.push(...own.filter((x) => x[1].required));
    out.push(entry);
    if (entry[0] === 'agents') out.push(...own.filter((x) => !x[1].required));
    if (entry[0] === 'related') out.push(...(linkKinds || []).map((k) => [k.property, { kind: 'links', optional: true }]));
  }
  return out;
}

const RULES = Object.assign({}, DataCore.RULES, {
  'score-form': { level: 'warning', says: 'a score that isn\'t a whole number from 0 to 1000' },
  'score-duplicate': { level: 'warning', says: 'a score another open record has too' },
  'stamp-form': { level: 'warning', says: 'a writer\'s stamp (changed, reviewed) that isn\'t a time with its zone' },
  state: { level: 'error', says: 'closed is set exactly when the status is done or dropped (schema 1 also: waiting exactly when needs names someone)' },
  'date-order': { level: 'error', says: 'updated or closed falls before created' },
  group: { level: 'error', says: "a group GROUPS.md doesn't list" },
  groups: { level: 'error', says: "GROUPS.md is missing, doubled or out of shape, so groups can't be checked" },
  lists: { level: 'error', says: "WORKSTREAMS.md, TAGS.md or SYSTEMS.md is missing, doubled or out of shape, so its names can't be checked" },
  workstream: { level: 'error', says: "a workstream WORKSTREAMS.md doesn't list, so the tree can't place the record" },
  'class-missing': { level: 'error', says: 'a record without one of its required classes' },
  'class-number': { level: 'error', says: 'a number outside its class, or not a whole number' },
  'class-value': { level: 'warning', says: "a value its class doesn't list, more values than it takes, or a label where the id belongs" },
  'concept-person': { level: 'error', says: 'a concept typed as a person' },
  'people-agents': { level: 'error', says: 'a name in both people and agents' },
  system: { level: 'warning', says: "a system SYSTEMS.md doesn't list" },
  'agent-system': { level: 'error', says: 'a name in both agents and systems (an agent is never a system)' },
  'no-steps': { level: 'warning', says: 'an open record with no steps' },
  'no-source': { level: 'warning', says: 'an open record with no transcript, Slack, journal or prompt source' },
  'record-form': { level: 'warning', says: 'a URL or a Linear id in records (links and linear hold those)' },
  'state-contradiction': { level: 'warning', says: 'done with a step still open, tabled with a step in hand, or handed off yet waiting on him' },
  'status-drift': { level: 'warning', says: "a status the steps don't give" },
  'waiting-on-drift': { level: 'warning', says: "a waiting_on the steps don't give" },
  'step-names': { level: 'warning', says: "a step's who or to that is neither in people, in agents, nor him" },
  'schema-old': { level: 'warning', says: 'an open record still on schema 1' },
  class: { level: 'warning', says: `cssclasses without ${CLASS}, so the record shows unstyled` },
  'parent-self': { level: 'error', says: 'a parent that is the record itself' },
  'parent-loop': { level: 'error', says: 'parents that come back round to the record' },
  'parent-deep': { level: 'error', says: 'a record more than six deep (an operation and five levels under it)' },
  'parent-closed': { level: 'warning', says: 'an open record under a closed parent' },
  'link-self': { level: 'error', says: 'a record linked to itself' },
  'link-kind': { level: 'error', says: "a link property LINKS.md doesn't list" },
  'link-kinds': { level: 'error', says: 'LINKS.md is doubled or out of shape, so its kinds of link can\'t all be read' },
  'depends-loop': { level: 'warning', says: 'depends_on links that come back round' },
  'replaced-open': { level: 'warning', says: 'an open record that an open record replaces: a close or a fold is owed' },
  'part-of-chain': { level: 'warning', says: 'a part_of naming its own parent or a record above it: the tree already says it' },
  'project-empty': { level: 'warning', says: 'a project with no sub-items' },
  'link-not-item': { level: 'error', says: 'a link to a file that is not an open item' },
});

const isName = (needs) => !!needs && needs !== YOU && needs !== 'in hand';
const closedStatus = (s) => CLOSED.has(s);

// Schema 1's own GROUPS.md, read as 0.1.5 read it: { groups, known, problems, found, why }.
const GROUP_SECTIONS = ['Focus', 'HYPHENATE', 'The rest'];
const OLD_KINDS = ['deliverable', 'ask', 'owed', 'practice'];
const OLD_PRIORITIES = ['high', 'medium', 'low', 'long-term'];
function readGroups(files, folder) {
  const lists = files.filter((f) => f.fm && f.fm.type === GROUPS_TYPE);
  const named = files.filter((f) => f.basename === 'GROUPS');
  const problems = [];
  const bad = (path, key) => problems.push({ rule: 'groups', path, key });
  if (!lists.length) {
    if (!named[0]) bad(`${folder || 'open-items'}/GROUPS.md`, 'groups');
    else bad(named[0].path, named[0].fm ? 'type' : 'groups');
    return { groups: [], known: new Set(), problems, found: false };
  }
  for (const extra of lists.slice(1)) bad(extra.path, 'type');
  const fm = lists[0].fm;
  const groups = [];
  const seen = new Set();
  if (fm.schema !== 1) bad(lists[0].path, 'schema');
  if (!Array.isArray(fm.groups)) bad(lists[0].path, 'groups');
  for (const g of Array.isArray(fm.groups) ? fm.groups : []) {
    const ok = g && typeof g === 'object' && typeof g.id === 'string' && /^[a-z0-9]+(-[a-z0-9]+)*$/.test(g.id) &&
      typeof g.label === 'string' && g.label.trim() && GROUP_SECTIONS.includes(g.section) && !seen.has(g.id);
    if (!ok) { bad(lists[0].path, 'groups'); continue; }
    seen.add(g.id);
    groups.push({ id: g.id, label: g.label.trim(), section: g.section, heading: DataCore.text(g.heading), workstream: DataCore.text(g.workstream) });
  }
  return { groups, known: new Set(groups.map((g) => g.id)), labels: new Map(groups.map((g) => [g.id, g.label])), problems, found: true };
}

/* ── One record, as both schemas read into one shape ─────────────────────── */

// Only text shows: a malformed entry (a map, from an unquoted colon) is the check's to name.
const texts = (v) => DataCore.asList(v).filter((x) => typeof x === 'string' || typeof x === 'number').map(DataCore.text).filter(Boolean);

function baseItem(entry) {
  const fm = entry.fm || {};
  const t = DataCore.text;
  return {
    path: entry.path, basename: entry.basename || '', mtime: entry.mtime || 0,
    id: t(fm.id) || (/^(OI-\d+)/.exec(entry.basename || '') || [])[1] || entry.basename,
    title: t(fm.title) || entry.basename,
    status: STATUSES.includes(fm.status) ? fm.status : 'not-started', rawStatus: t(fm.status),
    due: DataCore.parseDate(fm.due), teamFacing: fm.team_facing === true,
    linear: texts(fm.linear), from: t(fm.from), routes: texts(fm.routes), related: texts(fm.related),
    created: DataCore.parseDate(fm.created), updated: DataCore.parseDate(fm.updated), closed: DataCore.parseDate(fm.closed), hisWord: t(fm.his_word),
  };
}

/* ── How urgent, how easy, how long: the scales, and VALUES.md for records not migrated ── */

const URGENCY = ['low', 'medium', 'high', 'extreme'];
const EASE = ['super easy', 'easy', 'medium', 'hard', 'very difficult']; // difficulty 1 to 5
const STATES = [['due-soon', 'due soon'], ['overdue', 'overdue'], ['stalled', 'stalled'], ['scheduled', 'scheduled'], ['sent', 'sent'], ['waiting', 'waiting'], ['has-ticket', 'has a ticket'], ['quick-win', 'quick win'], ['has-feedback', 'your feedback']].map(([id, label]) => ({ id, label }));
const TYPES = { task: 'task', project: 'project', ask: 'ask', owed: 'owed to you', practice: 'practice' };
const SCOPES = ['minutes', 'short-term', 'medium-term', 'long-term'];
const VALUES_TYPE = 'open-item-values';
// Every list file beside the records, by type: the core and the vault's scan read the same ones.
const listFileTypes = () => new Set([GROUPS_TYPE, VALUES_TYPE, CLASSES_TYPE, LINKS_TYPE, ...Object.values(LISTS).map((l) => l.type)]);

/* ── Nesting and links: an operation's tree, and its typed links both ways ── */

// How deep a record may sit: an operation and five levels under it (agreed with Work Journal, 2026-11-29).
const MAX_DEPTH = 6;
const LINKS_TYPE = 'open-item-links';
// The kinds of link without LINKS.md; with it, its list. Each is a property of wikilinks to records.
const DEFAULT_LINK_KINDS = Object.freeze([
  Object.freeze({ property: 'depends_on', label: 'depends on', inverse: 'needed by', symmetric: false }),
  Object.freeze({ property: 'part_of', label: 'part of', inverse: 'has part', symmetric: false }),
  Object.freeze({ property: 'replaces', label: 'replaces', inverse: 'replaced by', symmetric: false }),
  Object.freeze({ property: 'same_subject', label: 'same subject', inverse: 'same subject', symmetric: true }),
]);
const RELATED_KIND = Object.freeze({ property: 'related', label: 'related', inverse: 'related', symmetric: true });

// LINKS.md (`open-item-links`): { kinds: [{ property, label, inverse, symmetric }] }. Without it, the four above; out
// of shape, it's named, and its good kinds are read (or the four, when none is good).
function readLinkKinds(files, taken = new Set()) {
  const hits = files.filter((f) => f.fm && f.fm.type === LINKS_TYPE);
  const problems = files.filter((f) => f.basename === 'LINKS' && f.fm?.type !== LINKS_TYPE)
    .map((f) => ({ rule: 'link-kinds', path: f.path, key: 'type' }));
  if (!hits.length) return { kinds: DEFAULT_LINK_KINDS.slice(), listed: false, problems };
  const f = hits[0];
  for (const duplicate of hits.slice(1)) problems.push({ rule: 'link-kinds', path: duplicate.path, key: 'type' });
  const raw = Array.isArray(f.fm.kinds) ? f.fm.kinds : null;
  const kinds = [];
  let bad = !raw;
  for (const k of raw || []) {
    const own = k && typeof k === 'object' && !Array.isArray(k) ? k : {};
    const property = typeof own.property === 'string' ? own.property.trim() : '';
    const label = typeof own.label === 'string' ? own.label.trim() : '';
    const symmetric = own.symmetric === true;
    const inverse = typeof own.inverse === 'string' ? own.inverse.trim() : '';
    const ok = CLASS_KEY.test(property) && !(property in {}) && !takenKey(property) && !taken.has(property) && property !== 'related' && !kinds.some((x) => x.property === property)
      && label !== '' && inverse !== '' && typeof own.symmetric === 'boolean';
    if (ok) kinds.push(Object.freeze({ property, label, inverse: symmetric ? label : inverse, symmetric }));
    else bad = true;
  }
  if (bad) problems.push({ rule: 'link-kinds', path: f.path, key: 'kinds' });
  return kinds.length || !bad ? { kinds, listed: true, problems } : { kinds: DEFAULT_LINK_KINDS.slice(), listed: false, problems };
}

// A record's chain: its parents, top first, ending on a loop or a parent that names no record. { items, depth, loop, why }
function chainOf(it) {
  return it && it.chain ? it.chain : { items: [], depth: it ? 1 : null, loop: null, why: null };
}
const depthOf = (it) => chainOf(it).depth;
const childrenOf = (it) => (it && it.kids ? it.kids.slice().sort(screenOrder) : []);
// Everything under a record, each once, in screen order, depth first; a loop ends it.
function descendantsOf(it) {
  return levelsUnder(it).map(({ item }) => item);
}

// The stored end supplies the kind and its vocabulary at both ends of the relationship.
function incidentLinks(it) {
  if (!it) return [];
  const out = [];
  const seen = new Set();
  for (const [dir, links] of [['out', it.linksOut], ['in', it.linksIn]]) {
    for (const { kind, item } of links || []) {
      const key = [kind.property, kind.symmetric ? '' : dir, item.path].join('\0');
      if (seen.has(key)) continue;
      seen.add(key);
      const label = dir === 'in' && !kind.symmetric ? kind.inverse : kind.label;
      out.push({ kind, label, dir, item });
    }
  }
  return out;
}

function linksOf(it) {
  return incidentLinks(it).map(({ kind, label, dir, item }) => ({ kind: kind.property, label, dir, item }));
}

// Depth-first, in screen order. Already-broken data can exceed the depth limit or loop.
function levelsUnder(it) {
  const rows = [];
  const seen = new Set([it]);
  const pending = childrenOf(it).reverse().map((item) => ({ item, rel: 1 }));
  while (pending.length) {
    const row = pending.pop();
    if (seen.has(row.item)) continue;
    seen.add(row.item);
    rows.push(row);
    for (const child of childrenOf(row.item).reverse()) pending.push({ item: child, rel: row.rel + 1 });
  }
  return rows;
}
// The writer's guard before it sets a parent (null clears it): the record and everything under it, checked whole.
function parentChange(items, id, newParent) {
  const it = items.find((i) => i.id === id);
  if (!it) return { rule: 'parent-missing', why: `no record ${id}` };
  const under = levelsUnder(it);
  const height = under.reduce((m, x) => Math.max(m, x.rel), 0);
  const size = 1 + under.length;
  if (newParent === null || newParent === undefined || newParent === '') {
    // Clearing is also the repair operation for an already over-depth branch.
    return { ok: true, size, deepest: 1 + height };
  }
  const np = items.find((i) => i.id === newParent);
  if (!np) return { rule: 'parent-missing', why: `no record ${newParent}` };
  if (np === it) return { rule: 'parent-self', why: `${id} can't be its own parent` };
  if (under.some((x) => x.item === np)) {
    const up = chainOf(np).items;
    const from = up.indexOf(it);
    return { rule: 'parent-loop', why: `${newParent} is under ${id}`, loop: [...up.slice(from), np].map((x) => x.id) };
  }
  const at = depthOf(np);
  if (at === null && !chainOf(np).loop) return { rule: 'parent-missing', why: chainOf(np).why };
  if (at === null) return { rule: 'parent-loop', why: `${newParent}'s own chain loops`, loop: chainOf(np).loop };
  const deepest = at + 1 + height;
  if (deepest > MAX_DEPTH) return { rule: 'parent-deep', why: `under ${newParent} its subtree would reach ${deepest} deep, past ${MAX_DEPTH}`, tooDeep: [{ item: it, rel: 0 }, ...under].filter((x) => at + 1 + x.rel > MAX_DEPTH).map((x) => ({ id: x.item.id, depth: at + 1 + x.rel })) };
  return { ok: true, size, deepest };
}
// A row's links, one chip per kind and direction: [{ kind, label, dir, items }], in the kinds' order, out before in.
function linkGroups(it) {
  const order = (k) => { const i = DEFAULT_LINK_KINDS.findIndex((x) => x.property === k); return k === 'related' ? 99 : i >= 0 ? i : 50; };
  const groups = [];
  for (const l of linksOf(it)) {
    let g = groups.find((x) => x.kind === l.kind && x.dir === l.dir && x.label === l.label);
    if (!g) groups.push((g = { kind: l.kind, label: l.label, dir: l.dir, items: [] }));
    g.items.push(l.item);
  }
  return groups.sort((a, b) => order(a.kind) - order(b.kind) || (a.dir === b.dir ? 0 : a.dir === 'out' ? -1 : 1));
}
// Held up: the open records it depends on. A fact beside its status; a link moves nothing (the Ledger's rule).
const heldUp = (it) => (it && it.linksOut ? it.linksOut.filter((l) => l.kind.property === 'depends_on' && !closedStatus(l.item.status)).map((l) => l.item) : []);
// What's under a record for its card: every level, depth first in screen order, to a cap. { rows: [{ item, depth }], more }
function underList(it, cap = 40) {
  const all = levelsUnder(it).map((x) => ({ item: x.item, depth: x.rel }));
  return { rows: all.slice(0, cap), more: Math.max(0, all.length - cap) };
}
// The graph of one record, as boxes and edges: its chain above, its children and theirs below, the records its links
// and its children's name to the sides. Pure: { width, height, nodes: [{ item, role, x, y, w, h, label, via }], edges }.
function graphLayout(it) {
  const W = 210, H = 52, GX = 30, EH = H + 14, SIDE = W + 40;
  // The outline cuts invalid loop edges. Use the same verified parents for placement.
  const chain = [];
  for (let parent = it.parentItem; parent; parent = parent.parentItem) chain.push(parent);
  chain.reverse();
  const visibleChildren = (parent) => childrenOf(parent).filter((child) => child.parentItem === parent);
  const kids = visibleChildren(it);
  const grands = kids.map(visibleChildren);
  const drawn = new Set([...chain, it, ...kids, ...grands.flat()]);
  const ext = new Map();
  const relations = new Map();
  for (const source of [it, ...kids]) {
    for (const { item, kind, dir, label } of incidentLinks(source)) {
      const [from, to] = dir === 'out' ? [source, item] : [item, source];
      const pair = [from.path, to.path];
      if (kind.symmetric) pair.sort();
      const key = [kind.property, ...pair].join('\0');
      if (!relations.has(key)) relations.set(key, { from, to, kind });
      if (!drawn.has(item)) {
        if (!ext.has(item)) ext.set(item, { labels: [], sources: new Set(), kind: kind.property });
        const entry = ext.get(item);
        entry.sources.add(source);
        if (!entry.labels.includes(label)) entry.labels.push(label);
      }
    }
  }
  const exts = [...ext];
  const left = exts.filter((_, i) => i % 2 === 0);
  const right = exts.filter((_, i) => i % 2 === 1);
  const row = kids.length * (W + GX) - GX;
  const centerW = Math.max(W + 80, row + 40);
  const cx0 = left.length ? SIDE : 0;
  const width = cx0 + centerW + (right.length ? SIDE : 0);
  const cx = cx0 + centerW / 2;
  const nodes = [];
  let y = 20;
  for (const c of chain) { nodes.push({ item: c, role: 'up', x: cx - W / 2, y, w: W, h: H }); y += H + 34; }
  const meH = H + 8;
  nodes.push({ item: it, role: 'me', x: cx - (W + 30) / 2, y, w: W + 30, h: meH });
  const kidY = y + meH + 64;
  let bottom = y + meH;
  kids.forEach((k, i) => {
    const x = cx0 + (centerW - row) / 2 + i * (W + GX);
    nodes.push({ item: k, role: 'kid', x, y: kidY, w: W, h: H });
    bottom = Math.max(bottom, kidY + H);
    grands[i].forEach((g, j) => { const gy = kidY + H + 26 + j * (H + 6); nodes.push({ item: g, role: 'grand', x: x + 12, y: gy, w: W - 24, h: H - 6 }); bottom = Math.max(bottom, gy + H - 6); });
  });
  const side = (list, x) => list.forEach(([item, e], i) => nodes.push({ item, role: 'ext', x, y: 20 + i * (EH + 22), w: W, h: EH, label: e.labels.join(' · '), via: e.sources.size === 1 && !e.sources.has(it) ? [...e.sources][0] : null, kind: e.kind }));
  side(left, 20);
  side(right, cx0 + centerW + 20);
  for (const n of nodes) bottom = Math.max(bottom, n.y + n.h);
  const at = new Map(nodes.map((n, i) => [n.item, i]));
  const edges = [];
  const all = [...chain, it];
  for (let i = 1; i < all.length; i++) edges.push({ from: at.get(all[i - 1]), to: at.get(all[i]), kind: 'parent' });
  kids.forEach((k, i) => { edges.push({ from: at.get(it), to: at.get(k), kind: 'parent' }); grands[i].forEach((g) => edges.push({ from: at.get(k), to: at.get(g), kind: 'parent' })); });
  // Give parallel relations distinct attachment points, also when they run in opposite directions.
  const pairs = new Map();
  for (const { from, to, kind } of relations.values()) {
    const edge = { from: at.get(from), to: at.get(to), kind: kind.property, label: kind.label, symmetric: kind.symmetric };
    edges.push(edge);
    const pair = [Math.min(edge.from, edge.to), Math.max(edge.from, edge.to)].join('/');
    if (!pairs.has(pair)) pairs.set(pair, []);
    pairs.get(pair).push(edge);
  }
  for (const group of pairs.values()) group.forEach((edge, i) => { edge.port = (i + 1) / (group.length + 1); });
  return { width, height: bottom + 20, nodes, edges };
}

// Before a record is closed: the open records under it, which go first.
function closeCheck(items, id) {
  const it = items.find((i) => i.id === id);
  if (!it) return { rule: 'parent-missing', why: `no record ${id}` };
  const open = descendantsOf(it).filter((x) => !closedStatus(x.status)).map((x) => x.id);
  return open.length ? { rule: 'close-open-children', why: `${open.length} open under it`, open } : { ok: true };
}
const urgencyOf = (v) => { const t = DataCore.text(v).toLowerCase(); return URGENCY.includes(t) ? t : null; };
const easeOf = (v) => (['string', 'number'].includes(typeof v) && /^[1-5]$/.test(String(v).trim()) ? Number(v) : null);
/* ── Classes: what an item is tagged by, as data (TAGS.md, `open-item-classes`) ── */

const CLASSES_TYPE = 'open-item-classes';
const BUILT_IN = ['people', 'agents', 'systems', 'workstreams', 'type'];
const WORKED_OUT = ['state'];
const CLASS_ID = /^[a-z][a-z0-9]*(-[a-z0-9]+)*$/;
const CLASS_KEY = /^[a-z][a-z0-9_]*$/;
const SCALE_IDS = ['urgency', 'difficulty', 'scope'];
// Ids the screen keeps for itself, and properties that mean something already, on either schema.
const TAKEN_IDS = new Set(['q', 'view', 'sort', 'more', 'tags', 'types', 'states', 'we-wait-on', 'waits-on-us']);
const takenKey = (k) => k === 'tags' || CONTRACT1.some(([x]) => x === k) || CONTRACT2.some(([x]) => x === k);
const named = (id) => ({ id: String(id), label: String(id) });
// What stands in when the file is missing or broken: the scales, and no list of values to be wrong about.
const DEFAULT_CLASSES = () => [
  { id: 'urgency', label: 'Urgency', property: 'urgency', panel: 'open', shows: ['row', 'note'], values: URGENCY.map(named) },
  { id: 'difficulty', label: 'Difficulty', property: 'difficulty', number: { min: 1, max: 5 }, panel: 'open', shows: ['row', 'note'], values: EASE.map((label, i) => ({ id: String(i + 1), label })) },
  { id: 'scope', label: 'Scope', property: 'scope', many: true, max: 2, panel: 'open', values: SCOPES.map(named) },
  { id: 'people', label: 'People', builtIn: 'people', panel: 'open' }, { id: 'agents', label: 'Agents', builtIn: 'agents' },
  { id: 'concepts', label: 'Concepts', property: 'concepts', many: true }, { id: 'systems', label: 'Systems', builtIn: 'systems' }, { id: 'workstreams', label: 'Workstreams', builtIn: 'workstreams' }, { id: 'type', label: 'Type', builtIn: 'type' },
  { id: 'state', label: 'State', worked: true, many: true, values: STATES },
].map((c) => Object.assign({ property: null, many: false, max: null, required: false, number: null, worked: false, builtIn: null, shows: ['note'], panel: 'more', values: [] }, c));

// The classes, in the file's order: { classes, found, path, problems, checked }. An entry out of shape is
// left out and the file named once, so one bad edit never turns every record red.
function readClasses(files, folder) {
  const hits = files.filter((f) => f.fm && f.fm.type === CLASSES_TYPE);
  const f = hits[0];
  const raw = f && Array.isArray(f.fm.classes) ? f.fm.classes : [];
  let bad = !f || hits.length > 1 || !Array.isArray(f.fm.classes);
  const classes = [];
  const ids = new Set();
  const keys = new Set();
  for (const c of raw) {
    const own = c && typeof c === 'object' && !Array.isArray(c) ? c : {};
    const id = DataCore.text(own.id);
    const builtIn = DataCore.text(own.built_in) || null;
    const worked = own.worked_out === true;
    const property = builtIn || worked ? null : DataCore.text(own.property);
    const values = [];
    let ok = CLASS_ID.test(id) && !(id in {}) && !TAKEN_IDS.has(id) && !ids.has(id) && DataCore.text(own.label) !== ''
      && (builtIn ? BUILT_IN.includes(id) && builtIn === id : worked ? WORKED_OUT.includes(id) : !BUILT_IN.includes(id) && !WORKED_OUT.includes(id) && CLASS_KEY.test(property) && !(property in {}) && !keys.has(property) && !takenKey(property) && (property === id || !SCALE_IDS.includes(property)));
    const seen = new Set();
    for (const v of Array.isArray(own.values) ? own.values : []) {
      const vid = v && typeof v === 'object' && ['string', 'number'].includes(typeof v.id) ? String(v.id).trim() : '';
      if (!vid || seen.has(vid)) { bad = true; continue; }
      seen.add(vid);
      values.push({ id: vid, label: DataCore.text(v.label) || vid });
    }
    const n = own.number && typeof own.number === 'object' ? { min: Number(own.number.min), max: Number(own.number.max) } : null;
    if (n && !(Number.isInteger(n.min) && Number.isInteger(n.max) && n.min <= n.max)) ok = false;
    if (!builtIn && !worked && !n && !values.length) ok = false;
    // The three scales mean something in the code (what's urgent, what's easy, the order): the file names them and says
    // their labels, and one it changes otherwise is the code's own, said once.
    const scale = SCALE_IDS.includes(id) ? DEFAULT_CLASSES().find((x) => x.id === id) : null;
    if (scale && !ids.has(id)) {
      const alike = ok && property === id && (own.many === true) === scale.many && JSON.stringify(n) === JSON.stringify(scale.number) && JSON.stringify(values.map((v) => v.id).sort()) === JSON.stringify(scale.values.map((v) => v.id).sort());
      if (!alike) { bad = true; ids.add(id); keys.add(id); classes.push(Object.assign(scale, { required: true })); continue; }
      values.splice(0, values.length, ...scale.values.map((v) => ({ id: v.id, label: values.find((x) => x.id === v.id).label })));
    }
    if (!ok) { bad = true; continue; }
    // What's worked out is the code's to say: its values are the code's own, the file giving only their labels.
    if (worked) {
      // One the code doesn't work out is never shown, and no fault: nothing could be wrong on a record for it.
      values.splice(0, values.length, ...STATES.map((x) => ({ id: x.id, label: (values.find((v) => v.id === x.id) || x).label })));
    }
    ids.add(id);
    if (property) keys.add(property);
    classes.push({ id, label: DataCore.text(own.label), property, many: own.many === true, max: Number.isInteger(own.max) && own.max > 0 ? own.max : null, required: own.required === true && !!property, number: n, worked, builtIn,
      shows: own.shows === undefined && builtIn ? ['note'] : DataCore.asList(own.shows).filter((x) => x === 'row' || x === 'note'), panel: own.panel === 'open' ? 'open' : 'more', values });
  }
  const found = classes.length > 0;
  if (!found) bad = true;
  if (found) for (const c of DEFAULT_CLASSES().filter((x) => SCALE_IDS.includes(x.id) && !ids.has(x.id)).reverse()) { bad = true; classes.unshift(Object.assign(c, { required: true })); }
  const named0 = files.find((x) => x.basename === 'TAGS');
  const path = f ? f.path : named0 ? named0.path : `${folder || 'open-items'}/TAGS.md`;
  return { classes: found ? classes : DEFAULT_CLASSES(), found, path, problems: bad ? [{ rule: 'lists', path, key: 'classes' }] : [] };
}

const labelOf = (classes, classId, id) => { const c = (classes || []).find((x) => x.id === classId); const v = c && c.values.find((x) => x.id === String(id)); return v ? v.label : String(id); };

// What a record of schema 2 says in each stored class, as ids, and what's wrong with it.
function storedClasses(fm, classes) {
  const out = {};
  for (const c of classes) {
    if (!c.property) continue;
    const v = DataCore.has(fm, c.property) ? fm[c.property] : undefined;
    const list = DataCore.asList(v).filter((x) => ['string', 'number'].includes(typeof x)).map((x) => String(x).trim()).filter(Boolean);
    out[c.id] = c.many ? [...new Set(list)] : list.slice(0, 1);
  }
  return out;
}
function classRules(fm, classes) {
  const problems = [];
  for (const c of classes) {
    if (!c.property) continue;
    const v = DataCore.has(fm, c.property) ? fm[c.property] : undefined;
    const add = (rule) => problems.push({ rule, key: c.property });
    const empty = DataCore.blank(v) || (Array.isArray(v) && !v.some((x) => !DataCore.blank(x)));
    if (empty) { if (c.required) add('class-missing'); continue; }
    if (c.number) { if (!(typeof v === 'number' && Number.isInteger(v) && v >= c.number.min && v <= c.number.max)) add('class-number'); continue; }
    const list = Array.isArray(v) ? v : [v];
    const ids = new Set(c.values.map((x) => x.id));
    if ((Array.isArray(v) && !c.many) || (c.many && !Array.isArray(v)) || (c.max && list.length > c.max) || (ids.size && list.some((x) => typeof x !== 'string' || !ids.has(x)))) add('class-value');
  }
  // What it says Work Journal estimated is one of its classes.
  if (texts(fm.estimated).some((x) => !classes.some((c) => c.property === x))) problems.push({ rule: 'class-value', key: 'estimated' });
  return problems;
}

const scopesOf = (v) => [...new Set(texts(v).map((x) => x.toLowerCase()).filter((x) => SCOPES.includes(x)))];
const namesOf = (v) => [...new Set(DataCore.asList(v).filter((x) => typeof x === 'string').map((x) => x.trim()).filter(Boolean))];
const FROM_PRIORITY = { high: 'high', medium: 'medium', low: 'low', 'long-term': 'low' };
const easeWords = (it, classes) => (it.difficulty === null ? 'difficulty not set' : `${sayOf(classes, 'difficulty', it.difficulty)} ${it.difficulty}`);

// Work Journal's values for the records still on schema 1, by id: the first line of an id counts, and a
// value out of its scale isn't taken. It's read by the dashboard alone, and goes when the records move.
function readValues(files) {
  const f = files.find((x) => x.fm && x.fm.type === VALUES_TYPE);
  const by = new Map();
  for (const v of f && Array.isArray(f.fm.values) ? f.fm.values : []) {
    const id = v && typeof v === 'object' ? DataCore.text(v.id) : '';
    if (!id || by.has(id)) continue;
    by.set(id, { urgency: urgencyOf(v.urgency), difficulty: easeOf(v.difficulty), scope: scopesOf(v.scope), concepts: namesOf(v.concepts), people: Array.isArray(v.people) ? namesOf(v.people).filter((n) => n !== YOU) : null, setBy: DataCore.text(v.set_by) });
  }
  return { by, concepts: new Set([...(f ? namesOf(f.fm.concepts) : []), ...[...by.values()].flatMap((v) => v.concepts)]) };
}

// Who an old record is with. With a line of its own, a name is a person only if it says so; without one,
// a first name is (one word), and an agent's Berth title (two words or more) is an agent. A concept is neither.
function oldWho(owner, values, id) {
  const own = values && values.by.get(id);
  const names = [...new Set(DataCore.text(owner).split(',').map((n) => n.trim()).filter((n) => n && n !== YOU && !(values && values.concepts.has(n))))];
  if (own && own.people) return { people: own.people, agents: names.filter((n) => !own.people.includes(n)) };
  return { people: names.filter((n) => !/\s/.test(n)), agents: names.filter((n) => /\s/.test(n)) };
}

// What every item says of itself, on either schema: never blank for urgency.
function scalesOf(it, fm, values, classes) {
  const own = (it.schema === 1 && values.by.get(it.id)) || null;
  it.stored = it.schema === 2 ? storedClasses(fm, classes) : {};
  it.urgency = (own && own.urgency) || urgencyOf(fm.urgency) || (it.schema === 2 ? null : FROM_PRIORITY[it.legacy ? it.legacy.priority : DataCore.text(fm.priority)] || 'medium');
  it.difficulty = own ? own.difficulty : easeOf(fm.difficulty);
  const scope = own ? own.scope : scopesOf(fm.scope);
  it.scope = scope.length ? scope : it.legacy && it.legacy.priority === 'long-term' ? ['long-term'] : [];
  it.concepts = own ? own.concepts : namesOf(fm.concepts);
  // Where the file of classes is read, a schema 2 record's priority is what its urgency says (the CLI's old word).
  if (it.schema === 2) it.priority = { extreme: 'high', high: 'high', low: 'low' }[it.urgency] || 'medium';
  // Which of them are Work Journal's estimates: the fields it names, or (schema 1) a line of its own it set.
  it.estimated = new Set(it.schema === 2 ? texts(fm.estimated) : own && own.setBy === 'Work Journal' ? ['difficulty', 'scope'] : []);
  // A name it waits on that's a concept is no one's name.
  const concepts = classes.find((c) => c.id === 'concepts');
  const isConcept = (n) => (concepts ? concepts.values.find((v) => v.id === n || v.label === n) || null : null);
  it.concept = (n) => values.concepts.has(n) || (it.schema === 2 && !!isConcept(n));
  it.conceptId = (n) => { const v = isConcept(n); return v ? v.id : n; };
  it.conceptLabel = (n) => { const v = isConcept(n); return v ? v.label : n; };
  it.nameKind = nameKind(it);
}
// What a name is: him, a concept, an agent or a person. On schema 2 a name is a person only where a record
// lists it, and an agent on every record once one lists it; an unlisted one is neither. An old record's
// other names are people, as they were.
const nameKind = (it, all = null) => (n) => {
  if (n === YOU) return 'you';
  if (it.concept(n)) return 'concept';
  if (it.agents.includes(n)) return 'agent';
  if (it.people.includes(n) || it.schema === 1) return 'person';
  if (all && all.agents.has(n)) return 'agent';
  return all && all.people.has(n) ? 'person' : 'unlisted';
};
const isEstimate = (it, classId) => it.estimated.has(classId);

// Its type and its states, worked out, as ids.
function classesOf(it, today) {
  const days = it.due === null ? null : Math.round((it.due - today) / DataCore.DAY);
  const kind = it.legacy ? it.legacy.kind : it.kind;
  it.type = kind === 'deliverable' ? 'task' : kind;
  it.state = [days !== null && days < 0 && 'overdue', days !== null && days >= 0 && days <= 7 && 'due-soon', it.stalled === true && 'stalled', it.scheduled && 'scheduled', it.sent && 'sent', it.waiting.length > 0 && !it.isYou && 'waiting', it.linear.length > 0 && 'has-ticket', quickWin(it) && 'quick-win'].filter((x) => x && open(it));
  // Waiting for Work Journal, open or closed: he wrote it.
  if (it.feedback === true) it.state.push('has-feedback');
}

// People in three rows: who is in it, who we wait on (they hold an open step nothing blocks), and who
// waits on us (his open step is to them, theirs comes after it, or they sent it to him and wait).
function peopleRows(it) {
  const say = (n) => (n === YOU ? 'You' : n);
  const names = (list, kinds) => [...new Set(list.filter((n) => kinds.includes(it.nameKind(n))).map(say))];
  const openSteps = it.steps.filter((x) => x.state !== 'done' && x.state !== 'dropped');
  // His to move today: not blocked, not scheduled for a later day; one sent to him is his to answer.
  const blocked = it.blocked || new Set();
  const later = (x) => x.state === 'scheduled' && !(DataCore.parseDate(x.by) <= it.today);
  const his = openSteps.filter((x) => !blocked.has(x.id) && !(x.state === 'scheduled' && DataCore.parseDate(x.by) === null) && !later(x) && (x.state === 'sent' ? x.to : x.who).includes(YOU));
  const ids = new Set(his.map((x) => x.id));
  return {
    // Who the record lists stays, whatever else the name is: the check says so.
    involved: [...new Set([...(it.isYou || openSteps.some((x) => x.who.includes(YOU)) ? ['You'] : []), ...it.people.filter((n) => n !== YOU), ...names([...it.waiting, ...it.steps.flatMap((x) => [...x.who, ...x.to])], ['person'])])],
    waitOn: names(it.waiting, ['person', 'unlisted']),
    waitingOnUs: names([...his.flatMap((x) => (x.state === 'sent' ? x.who : x.to)), ...openSteps.filter((x) => x.after.some((id) => ids.has(id))).flatMap((x) => x.who)], ['person', 'unlisted']),
  };
}

// Tags an old record's own facts give it, so its chips filter too. They're worked out, never stored.
const OLD_TAGS = { ask: 'ask', owed: 'owed-to-you', practice: 'practice' };
const QUIET_TAGS = ['has-ticket', 'overdue', 'due-soon']; // in the filters, and not on a row, which says when itself
function oldTags(it, fm, today) {
  const days = it.due === null ? null : Math.round((it.due - today) / DataCore.DAY);
  return [it.legacy.priority === 'high' && 'high', it.legacy.priority === 'long-term' && 'long-term', OLD_TAGS[it.legacy.kind], fm.team_facing === true && 'team-facing',
    it.linear.length && 'has-ticket', open(it) && days !== null && days < 0 && 'overdue', open(it) && days !== null && days >= 0 && days <= 7 && 'due-soon'].filter(Boolean);
}

// Where an old record sits: the workstream its group names, under that workstream's heading (the list's,
// else the group's own); its group under today's section when no group names one.
const UNPLACED = 'Not placed yet';
function placeOld(it, groupList, lists) {
  const g = groupList.groups.find((x) => x.id === it.legacy.group) || null;
  const named = groupList.groups.some((x) => x.heading || x.workstream);
  it.workstream = (g && (g.workstream || g.label)) || it.legacy.group || 'No group';
  it.heading = (g && ((g.workstream && lists.of.get(g.workstream)) || g.heading)) || (named ? UNPLACED : (g && g.section) || UNPLACED);
}

// Schema 1, shown as schema 2 would show it: what it knows, and nothing guessed.
function readOld(entry) {
  const fm = entry.fm || {};
  const t = DataCore.text;
  const needs = t(fm.needs);
  return Object.assign(baseItem(entry), {
    schema: 1, migrated: false, oneLine: t(fm.next), workstream: t(fm.group), heading: UNMIGRATED, systems: [], parent: '',
    kind: ['ask', 'owed'].includes(fm.kind) ? fm.kind : 'task', role: null, horizon: fm.priority === 'long-term' ? 'later' : null,
    priority: fm.priority === 'long-term' ? 'low' : PRIORITIES.includes(fm.priority) ? fm.priority : 'medium',
    storedWaiting: needs === YOU ? [YOU] : isName(needs) ? [needs] : [],
    people: [], agents: [], tags: [], steps: [], stepProblems: [], transcripts: [], slack: [], entries: [], prompts: [], links: [], records: [],
    legacy: { group: t(fm.group), needs, next: t(fm.next), owner: t(fm.owner), priority: OLD_PRIORITIES.includes(fm.priority) ? fm.priority : 'medium', kind: OLD_KINDS.includes(fm.kind) ? fm.kind : 'deliverable', sources: texts(fm.sources) },
    nextText: t(fm.next),
  });
}

// A writer's stamp: an ISO time with its zone, as milliseconds; anything else is none.
const STAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})$/;
const stampOf = (v) => (typeof v === 'string' && STAMP.test(v.trim()) && Number.isFinite(Date.parse(v.trim())) ? Date.parse(v.trim()) : null);
// A score: a whole number from 0 to 1000, or none.
const scoreOf = (v) => (Number.isInteger(v) && v >= 0 && v <= 1000 ? v : null);
function readNew(entry) {
  const fm = entry.fm || {};
  const t = DataCore.text;
  const parsed = DataCore.steps.parse(fm.steps);
  return Object.assign(baseItem(entry), {
    schema: 2, migrated: true, oneLine: t(fm.one_line), workstream: t(fm.workstream), heading: null, systems: texts(fm.systems), parent: t(fm.parent),
    kind: KINDS.includes(fm.kind) ? fm.kind : 'task', role: ROLES.includes(fm.role) ? fm.role : null,
    horizon: HORIZONS.includes(fm.horizon) ? fm.horizon : null, priority: PRIORITIES.includes(fm.priority) ? fm.priority : 'medium',
    storedWaiting: texts(fm.waiting_on), people: texts(fm.people), agents: texts(fm.agents), tags: texts(fm.tags),
    steps: parsed.steps, stepProblems: parsed.problems,
    transcripts: texts(fm.transcripts), slack: texts(fm.slack), entries: texts(fm.entries), prompts: texts(fm.prompts), links: texts(fm.links), records: texts(fm.records),
    legacy: null, nextText: '',
    changedAt: stampOf(fm.changed), reviewedAt: stampOf(fm.reviewed),
    score: scoreOf(fm.score), scoreWhy: t(fm.score_why),
  });
}

// What a record says about now. `status` is the one it carries; `computed` is the one its steps give.
function derive(it, today) {
  const d = DataCore.steps.derive(it.steps, { you: YOU, today });
  const has = it.steps.length > 0;
  it.next = d.next;
  it.blocked = new Set(d.blockedIds);
  it.today = today;
  // Schema 2 with no steps has no one to wait on, whatever is typed; schema 1 says who in \`needs\`.
  it.waiting = has ? d.waitingOn : it.schema === 2 ? [] : it.storedWaiting;
  it.computed = closedStatus(it.status) ? it.status : !has ? (it.status === 'waiting' && it.schema === 2 ? 'in-progress' : it.status)
    : it.steps.every((s) => s.state === 'todo' || s.state === 'dropped') ? 'not-started' : it.waiting.length && !it.waiting.includes(YOU) ? 'waiting' : 'in-progress';
  it.isYou = it.waiting.includes(YOU);
  it.isBoth = it.isYou && it.waiting.length > 1;
  it.done = has ? d.done : null;
  it.total = has ? d.total : null;
  it.movedDays = d.movedDays;
  const open = !closedStatus(it.status);
  const moving = open && it.status === 'in-progress' && it.horizon !== 'tabled';
  it.stalled = !moving ? false : !has ? null : d.newestMoved === null ? null : d.movedDays >= STALL_DAYS;
  it.sent = open && d.open.some((s) => s.state === 'sent');
  it.sentDays = null;
  for (const s of d.open) if (s.state === 'sent') { const m = DataCore.parseDate(s.moved); if (m !== null) { const n = Math.round((today - m) / DataCore.DAY); it.sentDays = it.sentDays === null ? n : Math.max(it.sentDays, n); } }
  it.scheduled = open && d.open.some((s) => s.state === 'scheduled' && DataCore.parseDate(s.by) !== null && DataCore.parseDate(s.by) > today);
  it.scheduledFor = null;
  for (const s of d.open) if (s.state === 'scheduled') { const m = DataCore.parseDate(s.by); if (m !== null && (it.scheduledFor === null || m < it.scheduledFor)) it.scheduledFor = m; }
  it.noSource = it.schema === 2 && open && !it.transcripts.length && !it.slack.length && !it.entries.length && !it.prompts.length;
  it.late = open && it.due !== null && it.due < today;
  it.search = [it.id, it.title, it.oneLine, it.workstream, it.heading, ...it.people, ...it.agents, ...it.tags, ...it.systems, ...it.waiting].filter(Boolean).join(' ').toLowerCase();
  return it;
}

/* ── The rules only this set has, for one schema 2 record ──────────────── */

function setRules2(fm, it, lists, today, kinds) {
  const problems = [];
  const add = (rule, key) => problems.push({ rule, key });
  if (STATUSES.includes(fm.status) && closedStatus(fm.status) !== !DataCore.blank(fm.closed)) add('state', 'closed');
  if (it.created !== null) {
    if (it.updated !== null && it.updated < it.created) add('date-order', 'updated');
    if (it.closed !== null && it.closed < it.created) add('date-order', 'closed');
  }
  const open = !closedStatus(it.status);
  if (!(Array.isArray(fm.cssclasses) && fm.cssclasses.includes(CLASS))) add('class', 'cssclasses');
  if (open && it.workstream && lists.workstreams.found && !lists.of.has(it.workstream)) add('workstream', 'workstream');
  if (kinds.found) problems.push(...classRules(fm, kinds.classes));
  if (it.people.some((n) => it.agents.includes(n))) add('people-agents', 'people');
  if (it.people.some((n) => it.concept(n))) add('concept-person', 'people');
  if (lists.systems.found && it.systems.some((s) => !lists.systems.values.includes(s))) add('system', 'systems');
  if (it.agents.some((a) => it.systems.includes(a))) add('agent-system', 'agents');
  if (open && !it.steps.length) add('no-steps', 'steps');
  if (it.noSource) add('no-source', 'transcripts');
  if (DataCore.has(fm, 'score') && !DataCore.blank(fm.score) && scoreOf(fm.score) === null) add('score-form', 'score');
  for (const k of ['changed', 'reviewed']) if (DataCore.has(fm, k) && !DataCore.blank(fm[k]) && stampOf(fm[k]) === null) add('stamp-form', k);
  if (it.records.some((r) => HTTPS.test(r) || LINEAR.test(r))) add('record-form', 'records');
  const known = new Set([YOU, ...it.people, ...it.agents]);
  if (it.steps.some((s) => [...s.who, ...s.to].some((n) => !known.has(n)))) add('step-names', 'steps');
  if (open) {
    if (it.computed !== it.status) add('status-drift', 'status');
    const a = it.storedWaiting; const b = it.waiting;
    if (a.length !== b.length || a.some((x) => !b.includes(x))) add('waiting-on-drift', 'waiting_on');
  }
  const doing = it.steps.some((s) => s.state === 'doing');
  if (it.status === 'done' && it.steps.some((s) => s.state !== 'done' && s.state !== 'dropped')) add('state-contradiction', 'status');
  else if (it.horizon === 'tabled' && doing) add('state-contradiction', 'horizon');
  else if (it.role === 'handed-off' && it.isYou) add('state-contradiction', 'role');
  return problems;
}

function setRules1(fm, it) {
  const problems = [];
  const add = (rule, key) => problems.push({ rule, key });
  if (STATUSES.includes(fm.status)) {
    if ((fm.status === 'waiting') !== isName(DataCore.text(fm.needs))) add('state', 'needs');
    if (closedStatus(fm.status) !== !DataCore.blank(fm.closed)) add('state', 'closed');
  }
  if (it.created !== null) {
    if (it.updated !== null && it.updated < it.created) add('date-order', 'updated');
    if (it.closed !== null && it.closed < it.created) add('date-order', 'closed');
  }
  return problems;
}

/*
 * The whole set, as both surfaces read it.
 * files: [{ path, folder, basename, fm, issues, mtime }] under open-items/ folders, each real file once.
 * resolveLink(target, sourcePath) → { path, ambiguous } | null (Obsidian's resolution).
 * Returns { items, data, check, lists }.
 */
function read({ files, resolveLink, now }) {
  const today = DataCore.startOfDay(now);
  const first = files.find((f) => /^OI-\d+/.test(f.basename || ''));
  const folder = first ? first.folder : 'open-items';
  const groupList = readGroups(files, folder);
  const values = readValues(files);
  const kinds = readClasses(files, folder);
  const linkKinds = readLinkKinds(files, new Set(kinds.classes.map((c) => c.property).filter(Boolean)));
  const schema2 = contract2(kinds.classes, linkKinds.kinds);
  const known = new Set([...CONTRACT1, ...schema2].map(([property]) => property));
  const lists = { workstreams: readList(files, LISTS.workstreams, folder), tags: Object.assign(readList(files, LISTS.tags, folder), { classes: kinds }), systems: readList(files, LISTS.systems, folder) };
  const tree = readWorkstreams(lists.workstreams);
  lists.headings = tree.headings;
  lists.of = tree.of;
  const problems = [];
  const items = [];
  const entries = [];
  const listTypes = listFileTypes();
  // Every file that is, or is named as, an item: a link to a broken record blames that record.
  const itemish = new Set();
  for (const f of files) {
    const fm = f.fm;
    if (fm && listTypes.has(fm.type)) continue;
    const isItem = !!(fm && fm.type === ITEM_TYPE);
    if (!/^OI-\d+/.test(f.basename || '') && !isItem) continue;
    itemish.add(f.path);
    for (const issue of f.issues || []) if (issue.rule !== 'style') problems.push(Object.assign({ path: f.path }, issue));
    if (fm && !isItem) problems.push({ rule: DataCore.has(fm, 'type') ? 'value' : 'missing', key: 'type', path: f.path });
    if (isItem) entries.push(f);
  }
  let openOld = 0;
  for (const f of entries) {
    const fm = f.fm;
    const closed = closedStatus(fm.status);
    const old = String(fm.schema) === '1' || (fm.schema === undefined && !DataCore.has(fm, 'one_line') && DataCore.has(fm, 'group'));
    let it;
    if (old) {
      it = readOld(f);
      placeOld(it, groupList, lists);
      Object.assign(it, oldWho(fm.owner, values, it.id));
      for (const p of DataCore.validate(fm, CONTRACT1, { today })) problems.push(Object.assign({ path: f.path }, p));
      for (const p of setRules1(fm, it)) problems.push(Object.assign({ path: f.path }, p));
      if (groupList.found && it.legacy.group && !groupList.known.has(it.legacy.group) && !closed) problems.push({ rule: 'group', key: 'group', path: f.path });
      if (!closed) { problems.push({ rule: 'schema-old', key: 'schema', path: f.path }); openOld += 1; }
    } else {
      it = readNew(f);
      for (const p of DataCore.validate(fm, schema2, { today })) problems.push(Object.assign({ path: f.path }, p));
      it.linkRaw = Object.fromEntries(linkKinds.kinds.map((k) => [k.property, texts(fm[k.property])]));
      // A removed kind remains detectable from its wikilinks. Leave ordinary extra metadata alone.
      it.unlisted = linkKinds.listed ? Object.keys(fm).filter((key) => {
        if (known.has(key) || key === 'tags' || DataCore.blank(fm[key])) return false;
        return DEFAULT_LINK_KINDS.some((kind) => kind.property === key)
          || texts(fm[key]).some((raw) => DataCore.WIKILINK.test(raw) && /(^|\/)OI-\d+(?:-|\.|$)/.test(DataCore.linkTarget(raw)));
      }) : [];
      derive(it, today);
      scalesOf(it, fm, values, kinds.classes);
      for (const p of setRules2(fm, it, lists, today, kinds)) problems.push(Object.assign({ path: f.path }, p));
    }
    if (old) it.tags = oldTags(it, fm, today);
    scalesOf(it, fm, values, kinds.classes);
    derive(it, today);
    it.feedback = f.feedback === true ? true : f.feedback === false ? false : null;
    classesOf(it, today);
    for (const p of DataCore.idName(fm, f.basename, /^(OI-\d+)-/)) problems.push(Object.assign({ path: f.path }, p));
    items.push(it);
  }
  // Which workstream each record sits in, and which lists the records need: only once there is
  // one that needs them.
  for (const it of items) if (it.schema === 2) it.heading = lists.of.get(it.workstream) || 'Not listed';
  const all = { people: new Set(items.flatMap((i) => i.people)), agents: new Set(items.flatMap((i) => i.agents)) };
  for (const it of items) it.nameKind = nameKind(it, all);
  for (const it of items) it.search = [it.search, it.heading, ...it.concepts, ...Object.entries(it.stored || {}).flatMap(([id, vs]) => vs.map((v) => labelOf(kinds.classes, id, v)))].filter(Boolean).join(' ').toLowerCase();
  const openNew = items.some((i) => i.schema === 2 && !closedStatus(i.status));
  if (openNew) for (const l of [lists.workstreams, kinds, lists.systems]) problems.push(...l.problems);
  problems.push(...linkKinds.problems);
  if (openOld && !groupList.found) problems.push(...groupList.problems);
  else if (openOld) problems.push(...groupList.problems);
  problems.push(...DataCore.duplicates(items, (i) => i.id));
  // Links: parents and relations resolve to items. Parents make the tree, to MAX_DEPTH; typed links go both ways.
  const resolve = (target, src) => (resolveLink && resolveLink(target, src)) || null;
  const byPath = new Map(items.map((i) => [i.path, i]));
  const itemOf = (raw, src) => { if (typeof raw !== 'string' || !DataCore.WIKILINK.test(raw.trim())) return null; const t = DataCore.linkTarget(raw); const hit = t ? resolve(t, src) : null; return hit ? byPath.get(hit.path) || null : null; };
  for (const it of items) { it.parentRef = null; it.parentItem = null; it.linksOut = []; it.linksIn = []; it.kids = []; }
  for (const it of items) {
    if (it.parent) {
      problems.push(...DataCore.checkLinks(it.path, 'parent', it.parent, { resolve, isItem: (p) => itemish.has(p), mustBeItem: true }));
      const p = itemOf(it.parent, it.path);
      it.parentRef = p;
      if (p === it) problems.push({ rule: 'parent-self', key: 'parent', path: it.path });
    }
    for (const k of [RELATED_KIND, ...linkKinds.kinds]) {
      const raws = k === RELATED_KIND ? it.related : it.linkRaw?.[k.property] || [];
      problems.push(...DataCore.checkLinks(it.path, k.property, raws, { resolve, isItem: (p) => itemish.has(p), mustBeItem: true }));
      const targets = new Set();
      for (const raw of raws) {
        const t = itemOf(raw, it.path);
        if (!t || targets.has(t)) continue;
        targets.add(t);
        if (t === it) {
          if (it.schema === 2) problems.push({ rule: 'link-self', key: k.property, path: it.path });
          continue;
        }
        it.linksOut.push({ kind: k, item: t });
        t.linksIn.push({ kind: k, item: it });
      }
    }
    for (const pr of it.unlisted || []) problems.push({ rule: 'link-kind', key: pr, path: it.path });
    problems.push(...DataCore.checkLinks(it.path, 'from', it.from, { resolve, isItem: () => true }));
    if (it.legacy) problems.push(...DataCore.checkLinks(it.path, 'sources', it.legacy.sources, { resolve, isItem: () => true }));
  }
  // Each record's chain up through its parents, ending on a loop or a parent that names no record.
  const inLoop = new Set();
  for (const it of items) {
    const path = [];
    const at = new Map();
    let cur = it;
    let broken = null;
    while (cur && !at.has(cur)) {
      at.set(cur, path.length);
      path.push(cur);
      if (cur.parent && !cur.parentRef) broken = cur;
      cur = cur.parentRef;
    }
    if (cur) {
      const ring = path.slice(at.get(cur));
      ring.forEach((x) => inLoop.add(x));
      it.chain = { items: path.slice(1).reverse(), depth: null, loop: ring.map((x) => x.id), why: 'its parents come back round' };
    } else if (broken) {
      it.chain = { items: path.slice(1).reverse(), depth: null, loop: null, why: broken === it ? "its parent names no record" : `${broken.id}'s parent names no record` };
    } else it.chain = { items: path.slice(1).reverse(), depth: path.length, loop: null, why: null };
  }
  for (const it of inLoop) if (it.parentRef !== it) problems.push({ rule: 'parent-loop', key: 'parent', path: it.path });
  for (const it of items) {
    if (it.parentRef && it.parentRef !== it) it.parentRef.kids.push(it);
    if (!inLoop.has(it)) it.parentItem = it.parentRef;
    if (it.chain.depth !== null && it.chain.depth > MAX_DEPTH) problems.push({ rule: 'parent-deep', key: 'parent', path: it.path });
    if (it.parentItem && closedStatus(it.parentItem.status) && !closedStatus(it.status)) problems.push({ rule: 'parent-closed', key: 'parent', path: it.path });
  }
  // What's open under each record, and how much of it is on him, all the way down.
  for (const it of items) { const under = descendantsOf(it).filter((x) => !closedStatus(x.status)); it.under = { open: under.length, you: under.filter((x) => x.isYou).length }; }
  // The links' own warnings: a dependency ring; an open record an open record replaces; a part_of its chain already says.
  const dependsOn = (it) => it.linksOut.filter((l) => l.kind.property === 'depends_on').map((l) => l.item);
  for (const it of DataCore.inRings(items, dependsOn)) problems.push({ rule: 'depends-loop', key: 'depends_on', path: it.path });
  for (const it of items) {
    if (!closedStatus(it.status) && it.linksIn.some((l) => l.kind.property === 'replaces' && !closedStatus(l.item.status))) problems.push({ rule: 'replaced-open', key: 'replaces', path: it.path });
    if (it.linksOut.some((l) => l.kind.property === 'part_of' && it.chain.items.includes(l.item))) problems.push({ rule: 'part-of-chain', key: 'part_of', path: it.path });
  }
  for (const it of items) if (it.kind === 'project' && it.schema === 2 && !closedStatus(it.status) && !it.kids.length) problems.push({ rule: 'project-empty', key: 'kind', path: it.path });
  // Featured's ranks: by score, highest first, a tie to the lower id; with nothing scored, the featured flag, in screen order.
  const ranked = rankFeatured(items);
  for (const it of items) it.featuredRank = ranked.has(it) ? ranked.get(it) : null;
  // Two open records with one score: both are said.
  const byScore = new Map();
  for (const it of items) if (open(it) && it.score !== null && it.score !== undefined) byScore.set(it.score, [...(byScore.get(it.score) || []), it]);
  for (const group of byScore.values()) if (group.length > 1) for (const it of group) problems.push({ rule: 'score-duplicate', key: 'score', path: it.path });
  // Saved after his last EOD went out: any write, his, an agent's or the writer's.
  const eod = readEod(files);
  for (const it of items) it.sinceEod = sinceEod(it, eod);
  const check = DataCore.summarize(problems, RULES);
  const data = analyze(items, lists, groupList, now, kinds.classes);
  data.check = check;
  data.eod = eod;
  const errors = check.problems.filter((p) => p.rule !== 'groups' && p.rule !== 'lists' && (!DataCore.has(RULES, p.rule) || RULES[p.rule].level !== 'warning'));
  const n = new Set(errors.map((p) => p.path)).size;
  // The check's line is the CLI's too, so it keeps the file's own name (`open-item`) until the ledger migration.
  data.checkLine = n ? `${DataCore.plural(n, 'open-item file')} ${n === 1 ? "doesn't" : "don't"} follow the schema, so ${n === 1 ? 'it' : 'they'} may show wrong or not at all. Work Journal's check names ${n === 1 ? 'it' : 'them'}.` : null;
  data.listLine = check.byRule.lists ? "WORKSTREAMS.md, TAGS.md or SYSTEMS.md is missing or out of shape, so some names can't be checked. Work Journal's check names it." : null;
  data.checkPath = errors.length ? errors[0].path : null;
  return { items, data, check, lists, groups: groupList, classes: kinds.classes, linkKinds: linkKinds.kinds };
}

/* ── His feedback (2026-11-25): a section of the record he types in, which Work Journal takes at its next wake ── */

const FEEDBACK_HEAD = '## Your feedback';
const FEEDBACK_END = '## What it is';
// A line Obsidian shows as that heading: up to three spaces, ##, spaces or tabs, its words, and a closing run of # or none.
const isLineOf = (l, head) => new RegExp(`^ {0,3}##[ \\t]+${head.slice(3)}(?:[ \\t]+#+)?[ \\t]*\\r?$`).test(String(l));
const blankLine = (l) => !/[^ \t\r]/.test(String(l));
// Where its properties end: the line after their closing fence, or 0 when there are none.
function bodyStart(lines) {
  if (!lines.length || lines[0].replace(/\r$/, '') !== '---') return 0;
  const end = lines.findIndex((l, i) => i > 0 && /^(---|\.\.\.)[ \t]*\r?$/.test(l));
  return end < 0 ? lines.length : end + 1;
}
// The section, by the data owner's rule word for word (agreed with the CLI developer, 2026-11-25): from the first line
// that is exactly its heading to the first line after it that is exactly `## What it is`, trailing spaces allowed, whatever
// is between, the properties not looked at. { head, from, to (exclusive), empty }, or null when there's no such section.
// stop: with no What it is after it, end at the next heading of its level (the box and the cursor); without, at the
// end of the note (whether he has: a card like that is the writer's to refuse, and someone has to read it).
function feedbackSpan(lines, stop = true) {
  for (let i = bodyStart(lines); i < lines.length; i++) {
    if (!isLineOf(lines[i], FEEDBACK_HEAD)) continue;
    let end = lines.findIndex((l, k) => k > i && isLineOf(l, FEEDBACK_END));
    // None after it: then the next heading of its level ends it, so nothing of the card is taken for his.
    if (end < 0 && stop) end = lines.findIndex((l, k) => k > i && /^ {0,3}##[ \t]/.test(l));
    if (end < 0) end = lines.length;
    return { head: i, from: i + 1, to: end, empty: lines.slice(i + 1, end).every(blankLine) };
  }
  return null;
}
// Has he written in it: true, false, or null for a note with no such section. From a file's text, for the CLI.
const feedbackInText = (text) => { const s = feedbackSpan(String(text).split('\n'), false); return s ? !s.empty : null; };
// The same from Obsidian's own index of the note (its headings and where its blocks are), so no words are read.
function feedbackFrom(cache) {
  const hs = cache && Array.isArray(cache.headings) ? cache.headings.filter((h) => h && h.position && h.position.start && Number.isInteger(h.position.start.line)) : [];
  const head = hs.find((h) => h.level === 2 && h.heading === FEEDBACK_HEAD.slice(3));
  if (!head) return null;
  const at = head.position.start.line;
  const end = hs.find((h) => h.level === 2 && h.heading === FEEDBACK_END.slice(3) && h.position.start.line > at);
  const to = end ? end.position.start.line : Infinity;
  const secs = cache && Array.isArray(cache.sections) ? cache.sections : [];
  return secs.some((x) => x && x.position && x.position.start && x.position.start.line > at && x.position.start.line < to);
}
// Where the cursor goes: after what he's typed; else on the blank line (the second of three or more); else at the end
// of the heading. Null where there's no section.
function feedbackSpot(lines) {
  const s = feedbackSpan(lines);
  if (!s) return null;
  const say = (i) => String(lines[i]).replace(/\r$/, '');
  for (let i = s.to - 1; i >= s.from; i--) if (!blankLine(lines[i])) return { line: i, ch: say(i).length };
  if (s.to > s.from) return { line: s.from + (s.to - s.from >= 3 ? 1 : 0), ch: 0 };
  return { line: s.head, ch: say(s.head).length };
}
// A record by where it is: an OI- file in an open-items folder.
const isItemFile = (p) => typeof p === 'string' && ITEM_FILE.test(p) && /^OI-\d+/.test(p.split('/').pop());
// A note whose properties say it's an open item, from its first lines.
function isItemText(lines) {
  if (!lines.length || String(lines[0]).replace(/\r$/, '') !== '---') return false;
  for (let i = 1; i < lines.length; i++) {
    const l = String(lines[i]).replace(/\r$/, '');
    if (/^(---|\.\.\.)[ \t]*$/.test(l)) return false;
    if (/^type:[ \t]*["']?open-item["']?[ \t]*$/.test(l)) return true;
  }
  return false;
}
// On his press only: the note opens for editing, and the cursor goes in the section. The plugin writes nothing.
async function putCursor(view, opened = false) {
  if (!view || !view.editor || typeof view.editor.lineCount !== 'function') return;
  const ed = view.editor;
  const lines = [];
  for (let i = 0; i < ed.lineCount(); i++) lines.push(ed.getLine(i));
  const at = feedbackSpot(lines);
  if (!at) return;
  if (!opened && typeof view.getState === 'function' && view.getState().mode !== 'source') await view.setState(Object.assign({}, view.getState(), { mode: 'source' }), { history: false });
  ed.setCursor(at);
  ed.scrollIntoView({ from: at, to: at }, true);
  ed.focus();
}
async function giveFeedback(app, path, newLeaf) {
  const v = app && app.vault;
  const file = v && (typeof v.getFileByPath === 'function' ? v.getFileByPath(path) : typeof v.getAbstractFileByPath === 'function' ? v.getAbstractFileByPath(path) : null);
  if (!file) return;
  const leaf = app.workspace.getLeaf(newLeaf);
  await leaf.openFile(file, { active: true, state: { mode: 'source' } });
  await putCursor(leaf.view, true);
}
// The box he types in, while he edits: a quiet background on the section's lines, and a prompt drawn by CSS where it's
// empty, never a character in the note. Only in a note whose properties say it's an item; no line moves.
function feedbackBox() {
  let V;
  let St;
  try { V = require('@codemirror/view'); St = require('@codemirror/state'); } catch (e) { return null; }
  const build = (view) => {
    // Where Obsidian says which file this editor holds, it's a record's or nothing.
    let info;
    try { info = obsidian.editorInfoField ? view.state.field(obsidian.editorInfoField, false) : undefined; } catch (e) { info = undefined; }
    if (info && info.file && !isItemFile(info.file.path)) return V.Decoration.none;
    const doc = view.state.doc;
    const first = [];
    for (let i = 1; i <= Math.min(doc.lines, 80); i++) first.push(doc.line(i).text);
    if (!isItemText(first)) return V.Decoration.none;
    const lines = [];
    for (let i = 1; i <= doc.lines; i++) lines.push(doc.line(i).text);
    const s = feedbackSpan(lines);
    if (!s) return V.Decoration.none;
    const b = new St.RangeSetBuilder();
    const mark = (i, cls) => { const l = doc.line(i + 1); b.add(l.from, l.from, V.Decoration.line({ class: cls })); };
    mark(s.head, 'oi-fb-head');
    for (let i = s.from; i < s.to; i++) mark(i, ['oi-fb', i === s.from ? 'is-first' : '', i === s.to - 1 ? 'is-last' : '', s.empty && i === feedbackSpot(lines).line ? 'is-empty' : ''].filter(Boolean).join(' '));
    return b.finish();
  };
  return V.ViewPlugin.fromClass(class { constructor(view) { this.decorations = build(view); } update(u) { if (u.docChanged) this.decorations = build(u.view); } }, { decorations: (x) => x.decorations });
}

/* ── The last EOD post (Work Journal's, 2026-11-28): only its properties are read ── */

const EOD_TYPE = 'eod-post';
// Its posts by month and week under eod/, never the never-posted copies under eod/internal/.
const isEodFile = (p) => typeof p === 'string' && /^eod\/(?!internal\/).+\.md$/.test(p);
// The newest posted one: { posted (ms), path, permalink }, or null. A draft, a time it can't read, or a note of
// another type is none.
function readEod(files) {
  let best = null;
  for (const f of files) {
    const fm = f && f.fm;
    if (!fm || fm.type !== EOD_TYPE || fm.state !== 'posted' || !isEodFile(f.path)) continue;
    const t = typeof fm.posted === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(fm.posted) ? Date.parse(fm.posted) : NaN;
    if (!Number.isFinite(t) || (best && best.posted >= t)) continue;
    const link = typeof fm.permalink === 'string' && /^https:\/\/\S+$/.test(fm.permalink) ? fm.permalink : null;
    best = { posted: t, path: f.path, permalink: link };
  }
  return best;
}

// Changed since the post, by the writer's stamp; or saved by him since, which no stamp of the writer's explains (a
// stamp and its own save are moments apart). A review alone never counts, and nor does a record with no stamp.
const SAVE_SLACK = 10e3;
function sinceEod(it, eod) {
  if (!eod) return false;
  const c = it.changedAt === undefined ? null : it.changedAt;
  const r = it.reviewedAt === undefined ? null : it.reviewedAt;
  if (c !== null && c > eod.posted) return true;
  if (c === null && r === null) return false;
  return Number.isFinite(it.mtime) && it.mtime > eod.posted && it.mtime > Math.max(c || 0, r || 0) + SAVE_SLACK;
}

/* ── Featured: Work Journal's rank, to his cutoff (his 19:34 correction, 2026-11-28) ── */

const FEATURED_PAGE = 12;
const cutoffOf = (v) => (Number.isInteger(Number(v)) && Number(v) >= 1 ? Number(v) : FEATURED_PAGE);
// Every open record that can be featured, ranked: the scored ones, else (while none is) the flagged.
function rankFeatured(items) {
  const live = items.filter((it) => open(it));
  const withScore = live.filter((it) => it.score !== null && it.score !== undefined);
  const list = withScore.length ? withScore.sort((a, b) => b.score - a.score || a.id.localeCompare(b.id)) : live.filter((it) => classOf(it, 'flags').includes('featured')).sort(screenOrder);
  return new Map(list.map((it, i) => [it, i + 1]));
}
// The top `cutoff`, highest first: what Featured shows.
const featured = (items, cutoff = FEATURED_PAGE) => items.filter((it) => it.featuredRank && it.featuredRank <= cutoffOf(cutoff)).sort((a, b) => a.featuredRank - b.featuredRank);

/* ── What the dashboard shows ────────────────────────────────────────────── */

const PRIORITY_RANK = { high: 0, medium: 1, low: 2 };
const open = (it) => !closedStatus(it.status);

// Needs You's own order (priority with long-term last, then status, then due, then id): what it
// was before schema 2, kept so a caller's list doesn't reorder.
const BRIEF_PRIORITY = { high: 0, medium: 1, low: 2, 'long-term': 3 };
const BRIEF_STATUS = { 'in-progress': 0, waiting: 1, 'not-started': 2 };
function briefOrder(a, b) {
  const p = (it) => { const k = it.legacy && it.legacy.priority ? it.legacy.priority : it.priority; return BRIEF_PRIORITY[k] === undefined ? 1 : BRIEF_PRIORITY[k]; };
  return (p(a) - p(b)) || ((BRIEF_STATUS[a.status] ?? 9) - (BRIEF_STATUS[b.status] ?? 9)) ||
    ((a.due === null ? Infinity : a.due) - (b.due === null ? Infinity : b.due)) || (DataCore.idNumber(a.id) - DataCore.idNumber(b.id)) || a.path.localeCompare(b.path);
}

// Needs You, for callers that ask (the open-items CLI): each item once, at its most urgent reason,
// over records of either schema. It isn't on his screen, which leads with what's on him instead.
function brief(items, today) {
  const daysAgo = (ms) => Math.round((today - ms) / DataCore.DAY);
  const dueIn = (it) => Math.round((it.due - today) / DataCore.DAY);
  const now = items.filter(open);
  const silent = (it) => it.updated !== null && daysAgo(it.updated) >= SILENT_DAYS;
  const out = [];
  const said = new Set();
  const say = (it, tone, icon, text) => { if (!said.has(it.path)) { said.add(it.path); out.push({ tone, icon, text, item: it, path: it.path }); } };
  const bySoon = (a, b) => a.due - b.due;
  for (const it of now.filter((x) => x.due !== null && x.due < today).sort(bySoon)) say(it, 'late', 'alarm-clock', `${it.title}: was due ${DataCore.dayLabel(it.due, today)}.`);
  for (const it of now.filter((x) => x.due !== null && dueIn(x) >= 0 && dueIn(x) <= 2).sort(bySoon)) say(it, 'soon', 'calendar-clock', `${it.title}: due ${DataCore.dayLabel(it.due, today)}.`);
  // What he has tabled asks nothing of him until it's back; its date is still said.
  const asking = now.filter((x) => !tabled(x));
  for (const it of asking.filter((x) => x.kind === 'ask' && x.isYou).sort(briefOrder)) say(it, 'you', 'message-circle-question', `${it.title}: an ask waiting on you.`);
  for (const it of asking.filter((x) => x.isYou && x.priority === 'high').sort(briefOrder)) say(it, 'you', 'hand', `${it.title}: high, and it's on you.`);
  for (const it of asking.filter(silent).sort((a, b) => a.updated - b.updated)) say(it, 'quiet', 'moon', `${it.title}: nothing moved ${DataCore.dayLabel(it.updated, today)}.`);
  return out;
}
// His items first, then the more urgent, then due (sooner first), then id.
const urgencyRank = (it) => URGENCY.indexOf(it.urgency);
function screenOrder(a, b) {
  return (Number(b.isYou) - Number(a.isYou)) || (urgencyRank(b) - urgencyRank(a)) || (PRIORITY_RANK[a.priority] - PRIORITY_RANK[b.priority]) ||
    ((a.due === null ? Infinity : a.due) - (b.due === null ? Infinity : b.due)) ||
    (DataCore.idNumber(a.id) - DataCore.idNumber(b.id)) || a.path.localeCompare(b.path);
}
const tabled = (it) => it.horizon === 'tabled';
const easy = (it) => open(it) && !tabled(it) && it.difficulty !== null && it.difficulty <= 2;
// Worked out, never typed: easy, short and not long as well, and his own to move now (a step of his that
// nothing blocks). Work Journal's rule, 2026-11-25.
const quickWin = (it) => easy(it) && it.isYou && it.scope.some((x) => x === 'minutes' || x === 'short-term') && !it.scope.includes('long-term');
// Other orders he can press; what isn't set goes last, and his usual order settles a tie.
const unset = (it, top) => (it.difficulty === null ? top : it.difficulty);
const SORTS = [
  { id: 'easiest', label: 'Easiest first', by: (a, b) => unset(a, 9) - unset(b, 9) || urgencyRank(b) - urgencyRank(a) },
  { id: 'hardest', label: 'Hardest first', by: (a, b) => unset(b, 0) - unset(a, 0) || urgencyRank(b) - urgencyRank(a) },
  { id: 'urgent', label: 'Most urgent first', by: (a, b) => urgencyRank(b) - urgencyRank(a) || unset(a, 9) - unset(b, 9) },
  { id: 'due', label: 'Due first', by: (a, b) => (a.due === null ? Infinity : a.due) - (b.due === null ? Infinity : b.due) || 0 },
];
// A shuffle is the same order until he presses it again: each record's place hashed from the press's seed.
const shuffleKey = (seed, id) => { let h = (Number(seed) | 0) ^ 0x9e3779b9; for (const ch of String(id)) h = Math.imul(h ^ ch.charCodeAt(0), 0x85ebca6b) >>> 0; h ^= h >>> 13; h = Math.imul(h, 0xc2b2ae35) >>> 0; return (h ^ (h >>> 16)) >>> 0; };
const sorted = (list, id, seed = 1) => { if (id === 'shuffle') return list.sort((a, b) => shuffleKey(seed, a.id) - shuffleKey(seed, b.id) || screenOrder(a, b)); const s = SORTS.find((x) => x.id === id); return list.sort(s ? (a, b) => { const n = s.by(a, b); return (Number.isNaN(n) ? 0 : n) || screenOrder(a, b); } : screenOrder); };
const nowish = (it) => it.horizon === 'now' || it.horizon === null;

// His views: saved filters over role, horizon, waiting and state. Five lead; the rest are under More.
const VIEWS = [
  { id: 'me', label: 'On me now', lead: true, test: (it) => open(it) && it.isYou && nowish(it) },
  { id: 'since-eod', label: 'Since the last EOD', lead: true, test: (it) => open(it) && it.sinceEod === true },
  { id: 'featured', label: 'Featured', lead: true, test: (it, f) => !!it.featuredRank && it.featuredRank <= cutoffOf(f && f.cutoff) },
  { id: 'easy', label: 'Easy jobs', lead: true, test: easy },
  { id: 'easy-urgent', label: 'Easy and urgent', lead: true, test: (it) => easy(it) && ['high', 'extreme'].includes(it.urgency) },
  { id: 'quick-win', label: 'Quick wins', lead: true, test: (it) => quickWin(it) },
  { id: 'feedback', label: 'Your feedback', lead: true, test: (it) => it.feedback === true },
  { id: 'others', label: 'Waiting on others', lead: true, test: (it) => open(it) && !tabled(it) && it.waiting.length > 0 && !it.isYou },
  { id: 'both', label: 'Both of us', lead: true, test: (it) => open(it) && !tabled(it) && it.isBoth },
  { id: 'driving', label: 'Driving', lead: true, test: (it) => open(it) && !tabled(it) && it.role === 'driving' },
  { id: 'stalled', label: 'Stalled', lead: true, warn: true, test: (it) => open(it) && it.stalled === true },
  { id: 'aware', label: 'Aware only', lead: false, test: (it) => open(it) && !tabled(it) && it.role === 'aware' },
  { id: 'handed-off', label: 'Handed off', lead: false, test: (it) => open(it) && !tabled(it) && it.role === 'handed-off' },
  { id: 'tabled', label: 'Tabled', lead: false, test: (it) => open(it) && tabled(it) },
  { id: 'all', label: 'Everything open', lead: false, test: (it) => open(it) },
  { id: 'closed', label: 'Closed', lead: false, test: (it) => closedStatus(it.status) },
];
const viewTest = (id) => (VIEWS.find((v) => v.id === id) || VIEWS.find((v) => v.id === 'all')).test;

// Every word of a search in the record's own words.
function matches(it, q) {
  const words = DataCore.text(q).toLowerCase().split(/\s+/).filter(Boolean);
  return words.every((w) => it.search.includes(w));
}

/*
 * A filter narrows by view, and by every chip picked: { view, q, tags, people, agents, systems,
 * workstreams }. "You" is the person who is him.
 */
// What an item says in one class, as ids, stored or worked out, on either schema.
const uniq = (list) => [...new Set(list)];
function classOf(it, id) {
  switch (id) {
    case 'urgency': return it.urgency === null ? [] : [it.urgency];
    case 'difficulty': return it.difficulty === null ? [] : [String(it.difficulty)];
    case 'scope': return it.scope;
    case 'people': return peopleRows(it).involved;
    case 'we-wait-on': return peopleRows(it).waitOn;
    case 'waits-on-us': return peopleRows(it).waitingOnUs;
    case 'agents': return uniq([...it.agents, ...it.waiting.filter((n) => it.nameKind(n) === 'agent')]);
    case 'systems': return it.systems;
    case 'workstreams': return [it.workstream];
    case 'type': return it.type ? [it.type] : [];
    case 'state': return it.state || [];
    case 'concepts': return uniq([...(it.schema === 2 && it.stored.concepts ? it.stored.concepts : it.concepts), ...it.waiting.filter((n) => it.concept(n))].map(it.conceptId));
    default: return it.stored && DataCore.has(it.stored, id) ? it.stored[id] : [];
  }
}
// People, with its two other rows after it: who we wait on, and who waits on us.
const ROWS = [['we-wait-on', 'We wait on'], ['waits-on-us', 'Waiting on us']];
const withRows = (classes) => classes.flatMap((c) => (c.builtIn === 'people' ? [c, ...ROWS.map(([id, label]) => Object.assign({}, c, { id, label, row: true }))] : [c]));
const classIds = (classes) => (classes && classes.length ? classes : DEFAULT_CLASSES()).map((c) => c.id);

// What the old worked-out tags are called now, so a filter he pressed or saved before still says it.
const OLD_TAG = { high: ['urgency', 'high'], 'long-term': ['scope', 'long-term'], ask: ['type', 'ask'], 'owed-to-you': ['type', 'owed'], practice: ['type', 'practice'], 'team-facing': ['state', 'team-facing'], 'has-ticket': ['state', 'has-ticket'], overdue: ['state', 'overdue'], 'due-soon': ['state', 'due-soon'], 'quick-win': ['state', 'quick-win'], stalled: ['state', 'stalled'], scheduled: ['state', 'scheduled'], 'sent-awaiting-reply': ['state', 'sent'] };
// What 0.3 called two classes and their values, before the file named them by id.
const OLD_CLASS = { types: ['type', { 'owed to you': 'owed' }], states: ['state', { 'due soon': 'due-soon', 'has a ticket': 'has-ticket' }] };
const NOT_CLASS = new Set(['view', 'q', 'sort', 'seed', 'cutoff', 'shown', 'more', 'openHeads', 'openItems', 'openStreams', 'allClasses']);
function modern(f) {
  const out = Object.assign({}, f);
  // A class that isn't a list (broken by hand) is none.
  for (const k of Object.keys(out)) if (!NOT_CLASS.has(k) && !Array.isArray(out[k])) out[k] = [];
  for (const [k, [id, names]] of Object.entries(OLD_CLASS)) if (DataCore.has(out, k)) { if (out[k].length) out[id] = uniq([...(DataCore.has(out, id) ? out[id] : []), ...out[k].map((x) => (DataCore.has(names, x) ? names[x] : x))]); delete out[k]; }
  if (!Array.isArray(out.tags)) return out;
  for (const t of out.tags) if (DataCore.has(OLD_TAG, t)) { const [kind, name] = OLD_TAG[t]; out[kind] = uniq([...(DataCore.has(out, kind) ? out[kind] : []), name]); }
  // One with no class now is still asked for, so a view he saved never widens.
  out.tags = out.tags.filter((t) => !DataCore.has(OLD_TAG, t));
  if (!out.tags.length) delete out.tags;
  return out;
}

// Every value an item is tagged by, whatever its class: what a note's block asks for with `tag:`, in the old words too.
const anyTag = (it) => uniq([...it.tags, ...Object.values(it.stored || {}).flat(), ...(it.state || []), it.type, it.type === 'owed' ? 'owed-to-you' : '', ...(it.teamFacing ? ['team-facing'] : [])].filter(Boolean));
// What a pressed or saved value is held against: the class's ids, and what one saved before the classes called them.
const wordsOf = (it, k) => (k === 'tags' ? anyTag(it) : k === 'concepts' ? [...classOf(it, k), ...classOf(it, k).map(it.conceptLabel), ...it.concepts] : k === 'state' && it.teamFacing && open(it) ? [...classOf(it, k), 'team-facing'] : classOf(it, k));

// Within a class, either; across classes, both. Any key that isn't the view, the search or the order is a
// class by id; `tags` still asks schema 1's old worked-out words, for a note's block.
function filter(items, f) {
  const on = Object.keys(f).filter((k) => !NOT_CLASS.has(k) && Array.isArray(f[k]) && f[k].length);
  const test = viewTest(f.view);
  const picked = items.filter((it) => test(it, f) && (!f.q || matches(it, f.q)) && on.every((k) => { const has = new Set(wordsOf(it, k)); return f[k].some((n) => has.has(n)); }));
  // Featured's own order is its rank, unless he picked another.
  if (f.view === 'featured' && !f.sort) return picked.sort((a, b) => a.featuredRank - b.featuredRank);
  return sorted(picked, f.sort, f.seed);
}

// What is in view, by class: { id: [[value id, how many]] }. A class isn't narrowed by its own chips, so a
// number is what pressing it would show. Values read in the class's order (urgency from the top); the rest
// most first, him before anyone.
function facets(items, f = { view: 'all' }, classes = null) {
  const out = {};
  for (const c of withRows(classes && classes.length ? classes : DEFAULT_CLASSES())) {
    const n = new Map();
    for (const it of filter(items, Object.assign({}, f, { [c.id]: [] }))) for (const v of new Set(classOf(it, c.id))) n.set(v, (n.get(v) || 0) + 1);
    const order = c.values.map((v) => v.id);
    if (c.id === 'urgency') order.reverse();
    const at = (v) => { const i = order.indexOf(v); return i === -1 ? order.length : i; };
    const listed = order.length > 0 && !c.worked && (c.number || ['urgency', 'scope'].includes(c.id));
    out[c.id] = [...n].sort((x, y) => (listed ? at(x[0]) - at(y[0]) : c.number ? Number(x[0]) - Number(y[0]) : 0) || Number(y[0] === 'You') - Number(x[0] === 'You') || y[1] - x[1] || x[0].localeCompare(y[0]));
  }
  return out;
}

// The share of a set of items by what they are, for a workstream's bar.
function mix(items) {
  const c = { you: 0, waiting: 0, moving: 0, stalled: 0, done: 0 };
  for (const it of items) {
    if (viewTest('me')(it)) c.you += 1;
    else if (it.stalled === true) c.stalled += 1;
    else if (viewTest('others')(it)) c.waiting += 1;
    else if (open(it)) c.moving += 1;
    else c.done += 1;
  }
  return c;
}
// On him and waiting as his views say them, so a heading's number is what its view lists.
const roll = (items) => ({ items: items.length, you: items.filter(viewTest('me')).length, waiting: items.filter(viewTest('others')).length, stalled: items.filter((i) => i.stalled === true).length,
  done: items.reduce((n, i) => n + (i.done || 0), 0), total: items.reduce((n, i) => n + (i.total || 0), 0), mix: mix(items) });

/*
 * Everything the dashboard shows, worked out once per render: the counts, the tree (heading,
 * workstream, project, sub-item), and the lists. Open records on schema 1 wait in their own heading.
 */
function analyze(items, lists, groupList, now, classes) {
  const today = DataCore.startOfDay(now);
  const openItems = items.filter(open);
  const counts = { all: items.length, open: openItems.length, you: openItems.filter((i) => i.isYou).length, stalled: openItems.filter((i) => i.stalled === true).length, cantTell: openItems.filter((i) => i.stalled === null && i.status === 'in-progress').length,
    closed: items.filter((i) => !open(i)).length, late: openItems.filter((i) => i.late).length, unmigrated: openItems.filter((i) => i.schema === 1).length };
  for (const it of items) it.subs = [];
  for (const it of items) if (it.parentItem) it.parentItem.subs.push(it);
  return { today, items, counts, tree: buildTree(openItems, lists, groupList), facets: facets(items, { view: 'all' }, classes), classes, checkLine: null, listLine: null };
}

// The tree of some open records: heading, workstream, project, sub-item, each with its roll-up. A
// sub-item whose parent isn't among them stands at the top.
// `old: true` places the records not migrated yet beside the others, as his screen shows them; without
// it they wait in a heading of their own, which is what the CLI reads.
function buildTree(openItems, lists, groupList, { old: mixed = false } = {}) {
  const place = (list) => {
    const here = new Set(list);
    const tops = list.filter((i) => !i.parentItem || !here.has(i.parentItem)).sort(screenOrder);
    return tops.map((item) => ({ item, subs: item.subs.filter((s) => here.has(s)).sort(screenOrder) }));
  };
  const stream = (name, here) => ({ name, items: place(here), counts: roll(here), all: here });
  const tree = [];
  const live = openItems.filter((i) => mixed || i.schema === 2);
  const seen = new Set();
  for (const h of lists.headings) {
    const ws = h.workstreams.map((w) => { const here = live.filter((i) => i.workstream === w.name && (i.schema === 2 || i.heading === h.name)); here.forEach((i) => seen.add(i)); return stream(w.name, here); });
    tree.push({ name: h.name, workstreams: ws, counts: roll(ws.flatMap((w) => w.all)) });
  }
  if (mixed) {
    // The headings the groups name, in their order, then today's sections, then what has no place.
    const rest = live.filter((i) => i.schema === 1 && !seen.has(i));
    const order = [...new Set([...groupList.groups.map((g) => g.heading), ...groupList.groups.map((g) => g.section), ...rest.map((i) => i.heading)].filter((n) => n && n !== UNPLACED)), UNPLACED];
    const streams = [...new Set(groupList.groups.map((g) => g.workstream || g.label))];
    for (const name of order) {
      const here = rest.filter((i) => i.heading === name);
      if (!here.length) continue;
      here.forEach((i) => seen.add(i));
      const at = (n) => (streams.includes(n) ? streams.indexOf(n) : streams.length);
      const ws = [...new Set(here.map((i) => i.workstream))].sort((x, y) => at(x) - at(y) || x.localeCompare(y)).map((n) => stream(n, here.filter((i) => i.workstream === n)));
      const there = tree.find((h) => h.name === name);
      if (there) { there.workstreams.push(...ws); there.counts = roll(there.workstreams.flatMap((w) => w.all)); } else tree.push({ name, stray: name === UNPLACED, workstreams: ws, counts: roll(here) });
    }
  }
  const stray = live.filter((i) => i.schema === 2 && !seen.has(i));
  if (stray.length) tree.push({ name: 'Not listed', stray: true, workstreams: [stream('Not listed', stray)], counts: roll(stray) });
  const apart = mixed ? [] : openItems.filter((i) => i.schema === 1);
  if (apart.length) {
    const ws = [...new Set(apart.map((i) => i.workstream))].sort().map((name) => stream(name, apart.filter((i) => i.workstream === name)));
    tree.push({ name: UNMIGRATED, unmigrated: true, workstreams: ws, counts: roll(apart) });
  }
  return tree;
}

/*
 * What a new record might repeat: the items nearest to { title, people, workstream, meeting }, open or
 * closed in the last 30 days, nearest first. Each is { item, score (0 to 1), why, over }; `over` is true
 * from the threshold up, when its words are alike too, and those have to be answered for: a person, a
 * workstream and a meeting in common aren't a repeat. A word few items share counts for more than one
 * they all do, and a title wholly inside a longer one is alike. At most five are over, the nearest: a
 * longer list is answered without reading. The numbers are Work Journal's first fit, to 30 pairs
 * (2026-11-25); a second set it hasn't seen comes after its first batch.
 */
const NEAR = { weights: { title: 0.6, people: 0.15, workstream: 0.1, meeting: 0.15 }, threshold: 0.25, alike: 0.25, inside: 0.6, days: 30, most: 5 };
const NEAR_STOP = new Set('a an and as at be by do for from get has have how in is it its let make new of on or our so that the their them then this to up us we what when with you your'.split(' '));
const nearStem = (w) => (w.length > 4 && w.endsWith('ies') ? w.slice(0, -3) + 'y' : w.length > 3 && w.endsWith('s') && !w.endsWith('ss') ? w.slice(0, -1) : w);
// A title's words: without the common ones, unless they're all it has.
function nearWords(v) {
  const all = DataCore.text(v).normalize('NFKC').toLowerCase().replace(/['’]/g, '').split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  const told = all.filter((w) => !NEAR_STOP.has(w));
  return [...new Set((told.length ? told : all).map(nearStem))];
}
const nearName = (v) => DataCore.text(v).trim().toLowerCase();
// A meeting's path, in whole parts: no vault, line, chunk or brackets.
const nearPath = (v) => nearName(v).replace(/^\[\[|\]\]$/g, '').replace(/[#|].*$/, '').replace(/^[^/:]+:/, '').split('/').map((x) => x.trim()).filter(Boolean);
const nearHeld = (parts, want) => want.length > 0 && parts.some((x, i) => want.every((w, k) => parts[i + k] === w));

function near(items, ask, today) {
  const want = nearWords(ask && ask.title);
  if (!want.length) return [];
  const daysAgo = (ms) => Math.round((today - ms) / DataCore.DAY);
  const pool = items.filter((it) => open(it) || (it.closed !== null && daysAgo(it.closed) <= NEAR.days)).map((it) => ({ it, title: nearWords(it.title), line: nearWords(it.oneLine) }));
  const held = new Map();
  for (const p of pool) for (const w of new Set([...p.title, ...p.line])) held.set(w, (held.get(w) || 0) + 1);
  const worth = (w) => Math.log(1 + (pool.length + 1) / (1 + (held.get(w) || 0)));
  const most = Math.log(1 + (pool.length + 1));
  const sum = (list) => list.reduce((n, w) => n + worth(w), 0);
  // How alike two sets of words are: the share of both they hold in common; or, when one lies wholly
  // inside the other (two words or more), that, for as much as those words are worth.
  const like = (words) => {
    const both = want.filter((w) => words.includes(w));
    if (!both.length) return 0;
    const share = (2 * sum(both)) / (sum(want) + sum(words));
    const within = both.length >= 2 && both.length === Math.min(want.length, words.length);
    return Math.max(share, within ? NEAR.inside * Math.min(1, sum(both) / both.length / (0.6 * most)) : 0);
  };
  const people = [...new Set(DataCore.asList(ask.people).map(nearName).filter((n) => n && n !== nearName(YOU)))];
  const meeting = nearPath(ask.meeting);
  const W = NEAR.weights;
  const out = [];
  for (const { it, title, line } of pool) {
    const why = [];
    const byTitle = like(title);
    const byLine = 0.7 * like(line);
    const words = Math.max(byTitle, byLine);
    if (words) why.push(byTitle >= byLine ? `${want.filter((w) => title.includes(w)).length} of ${want.length} words of the title` : it.legacy ? 'words of its next' : 'words of its one line');
    const met = new Map();
    for (const n of [...it.people, ...it.agents, ...it.waiting, ...(it.legacy ? it.legacy.owner.split(',') : [])]) { const k = nearName(n); if (people.includes(k) && !met.has(k)) met.set(k, DataCore.text(n).trim()); }
    why.push(...met.values());
    const stream = !!DataCore.text(ask.workstream) && nearName(it.workstream) === nearName(ask.workstream);
    if (stream) why.push('the same workstream');
    const heard = [...it.transcripts, ...it.routes, it.from, ...(it.legacy ? it.legacy.sources : [])].some((x) => nearHeld(nearPath(x), meeting));
    if (heard) why.push('the same meeting');
    const score = Math.round((W.title * words + (people.length ? W.people * Math.min(1, met.size / people.length) : 0) + (stream ? W.workstream : 0) + (heard ? W.meeting : 0)) * 1000) / 1000;
    if (score > 0) out.push({ item: it, score, why, over: score >= NEAR.threshold && words >= NEAR.alike });
  }
  out.sort((a, b) => b.score - a.score || Number(open(b.item)) - Number(open(a.item)) || DataCore.idNumber(a.item.id) - DataCore.idNumber(b.item.id) || a.item.path.localeCompare(b.item.path));
  let left = NEAR.most;
  for (const n of out) if (n.over) { n.over = left > 0; left -= 1; }
  return out;
}

// What a step in hand says, in a row's one line: { label, text, tone }.
function nextLine(it, today) {
  if (!open(it)) return { label: it.status === 'done' ? 'done' : 'dropped', text: it.closed === null ? '' : DataCore.dayLabel(it.closed, today), tone: 'quiet' };
  if (it.next) {
    const s = it.next;
    const mine = (s.state === 'sent' ? s.to : s.who).includes(YOU);
    if (s.state === 'scheduled' && DataCore.parseDate(s.by) !== null && DataCore.parseDate(s.by) > today) return { label: 'scheduled', text: s.what, tone: 'quiet' };
    return { label: s.state === 'sent' && mine ? 'reply' : mine ? 'on you' : 'next', text: s.what, tone: mine ? 'you' : 'quiet' };
  }
  if (it.nextText) return { label: it.isYou ? 'on you' : 'next', text: it.nextText, tone: it.isYou ? 'you' : 'quiet' };
  if (it.schema === 1) return { label: it.status.replace('-', ' '), text: '', tone: 'quiet' };
  return { label: it.total ? 'done' : 'no steps', text: it.total ? 'All steps done' : '', tone: 'quiet' };
}

/* ────────────────────────────────────────────────────────────────────────
   Drawing
   ──────────────────────────────────────────────────────────────────────── */

const LINK_COLOURS = {
  depends_on: 'var(--color-orange)', part_of: 'var(--color-blue)', replaces: 'var(--color-purple)',
  same_subject: 'var(--color-green)', related: 'var(--text-muted)',
};
const linkColour = (kind) => Object.hasOwn(LINK_COLOURS, kind) ? LINK_COLOURS[kind] : 'var(--text-accent)';
const icon = (el, name) => { const s = el.createSpan({ cls: 'oi-ico', attr: { 'aria-hidden': 'true' } }); setIcon(s, name); return s; };
function button(parent, { text, icon: ic, title, cls, onClick, pressed }) {
  const b = parent.createEl('button', { cls: 'oi-btn' + (cls ? ' ' + cls : ''), attr: { type: 'button', 'aria-label': title || text || '' } });
  if (title) b.setAttr('title', title);
  if (pressed !== undefined) b.setAttr('aria-pressed', String(!!pressed));
  if (ic) icon(b, ic);
  if (text) b.createSpan({ text });
  b.addEventListener('click', (e) => { e.preventDefault(); e.stopPropagation(); onClick(e, b); });
  return b;
}

// Builds a menu at the pointer. No menu (a stand-in without one) is no menu, never an error.
function menuAt(e, build) {
  const menu = new Menu();
  if (typeof menu.addItem !== 'function') return;
  build(menu);
  menu.showAtMouseEvent(e);
}

const initials = (name) => DataCore.text(name).split(/\s+/).map((w) => w[0]).join('').slice(0, 2).toUpperCase();

// What stands in a row's right-hand column: when, and how long it has sat.
function metaLine(it, today) {
  if (!open(it)) return { text: it.status === 'done' ? (it.closed === null ? 'done' : `done ${DataCore.dayLabel(it.closed, today)}`) : 'dropped', tone: 'quiet' };
  // "today", "tomorrow" and "in 2 days" read with "due"; a date with "by".
  const near = (l) => /^(today|tomorrow|yesterday|in \d)/.test(l) || /ago$/.test(l);
  if (it.late) { const l = DataCore.dayLabel(it.due, today); return { text: `due ${l}`, tone: 'late' }; }
  if (it.due !== null) {
    const n = Math.round((it.due - today) / DataCore.DAY);
    const l = DataCore.dayLabel(it.due, today);
    if (n <= 14) return { text: near(l) ? `due ${l}` : `by ${l}`, tone: n <= 2 ? 'soon' : 'quiet' };
  }
  if (it.stalled === true) return { text: `stalled ${it.movedDays}d`, tone: 'stalled' };
  if (it.sent && it.sentDays !== null) return { text: it.sentDays === 0 ? 'sent today' : `sent ${it.sentDays}d ago`, tone: 'quiet' };
  if (it.scheduled && it.scheduledFor !== null) { const l = DataCore.dayLabel(it.scheduledFor, today); return { text: near(l) ? `scheduled ${l}` : `on ${l}`, tone: 'quiet' }; }
  if (it.movedDays !== null) return { text: it.movedDays === 0 ? 'moved today' : `moved ${it.movedDays}d ago`, tone: 'quiet' };
  return { text: '', tone: 'quiet' };
}

const toneOf = (it) => (!open(it) ? 'done' : it.late ? 'late' : it.isYou ? 'you' : it.stalled === true ? 'stalled' : it.waiting.length ? 'waiting' : 'moving');

// How a value is said: the file's label, else what the code knows, else its id.
const sayOf = (classes, classId, id) => { const c = (classes || []).find((x) => x.id === classId); if (c && c.values.some((v) => v.id === String(id))) return labelOf(classes, classId, id); return classId === 'type' ? TYPES[id] || id : classId === 'state' ? (STATES.find((x) => x.id === id) || { label: id }).label : classId === 'difficulty' ? EASE[Number(id) - 1] || id : id; };

// Difficulty as five bars, 1 to 5 of them on.
function pips(parent, n) {
  const box = parent.createSpan({ cls: 'oi-pips', attr: { 'aria-hidden': 'true' } });
  for (let i = 1; i <= 5; i++) box.createSpan({ cls: i <= n ? 'is-on' : '' });
}

// Draws rows. The view and the ```open-items``` block share it. `on` says what a chip click does.
class ItemPainter {
  constructor(app, today, on, sourcePath, hoverParent) {
    this.app = app;
    this.today = today;
    this.on = on || {};
    this.sourcePath = sourcePath || '';
    this.hoverParent = hoverParent;
  }

  open(path, e) {
    this.app.workspace.openLinkText(path, this.sourcePath, (e && Keymap.isModEvent(e)) || false);
  }

  /** One record as a graph, in his canvas's language: a box opens its note. */
  graph(it) {
    new GraphModal(this.app, it, (target, e) => this.open(target.path, e)).open();
  }

  hover(el, path) {
    el.addEventListener('mouseover', (event) => {
      this.app.workspace.trigger('hover-link', { event, source: VIEW_TYPE, hoverParent: this.hoverParent, targetEl: el, linktext: path, sourcePath: this.sourcePath });
    });
  }

  async copyPath(path, btn) {
    const adapter = this.app.vault.adapter;
    const full = typeof adapter.getFullPath === 'function' ? adapter.getFullPath(path) : path;
    try {
      await navigator.clipboard.writeText(full);
      btn.addClass('is-done');
      btn.empty();
      icon(btn, 'check');
      window.setTimeout(() => { btn.removeClass('is-done'); btn.empty(); icon(btn, 'copy'); }, 1400);
    } catch (err) {
      new Notice('Could not copy the path.');
    }
  }

  ring(parent, it) {
    const total = it.total || 0;
    const pct = total ? Math.round((100 * (it.done || 0)) / total) : 0;
    const r = parent.createSpan({ cls: 'oi-ring is-' + toneOf(it) + (total ? '' : ' is-plain'), attr: { 'aria-label': total ? `${it.done} of ${total} steps done` : it.status.replace('-', ' ') } });
    r.style.setProperty('--p', pct + '%');
    return r;
  }

  chip(parent, { text, cls, kind, name, title }) {
    const b = parent.createEl('button', { cls: 'oi-chip' + (cls ? ' ' + cls : ''), text, attr: { type: 'button', title: title || text } });
    b.addEventListener('click', (e) => { e.preventDefault(); e.stopPropagation(); if (this.on.chip) this.on.chip(kind, name); });
    return b;
  }

  // How urgent and how easy: on every row and every header, always. Pressing one filters by it.
  scales(parent, it) {
    const box = parent.createSpan({ cls: 'oi-scales' });
    const guessed = isEstimate(it, 'urgency');
    const say = sayOf(this.classes, 'urgency', it.urgency);
    if (it.urgency === null) box.createSpan({ cls: 'oi-d is-unset', text: 'urgency not set' });
    else this.chip(box, { text: say, cls: 'oi-u is-u-' + it.urgency + (guessed ? ' is-est' : ''), kind: 'urgency', name: it.urgency, title: `Urgency: ${say}${guessed ? ', estimated by Work Journal' : ''}` });
    // Nobody will set a closed old record's, so nothing is said.
    if (it.difficulty === null && it.schema === 1 && !open(it)) return box;
    if (it.difficulty === null) { box.createSpan({ cls: 'oi-d is-unset', text: 'difficulty not set' }); return box; }
    const est = isEstimate(it, 'difficulty');
    const d = this.chip(box, { text: '', cls: 'oi-d' + (est ? ' is-est' : ''), kind: 'difficulty', name: String(it.difficulty), title: `Difficulty: ${easeWords(it, this.classes)} of 5${est ? ', estimated by Work Journal' : ''}` });
    pips(d, it.difficulty);
    d.createSpan({ text: easeWords(it, this.classes) });
    return box;
  }

  // Who it waits on: him first, agents marked apart, people by their initials.
  waits(parent, it) {
    const box = parent.createDiv({ cls: 'oi-waits' });
    for (const name of it.waiting) {
      // A concept is nobody: no initials, and pressing it filters by the concept.
      if (it.concept && it.concept(name)) {
        const k = box.createEl('button', { cls: 'oi-who is-concept', text: name, attr: { type: 'button', title: `Waiting on ${name}` } });
        k.addEventListener('click', (e) => { e.preventDefault(); e.stopPropagation(); if (this.on.chip) this.on.chip('concepts', it.conceptId(name)); });
        continue;
      }
      const you = name === YOU;
      const kind = it.nameKind(name);
      const agent = kind === 'agent';
      const w = box.createEl('button', { cls: 'oi-who' + (you ? ' is-you' : agent ? ' is-agent' : ''), attr: { type: 'button', title: you ? 'Waiting on you' : `Waiting on ${name}` } });
      w.createSpan({ cls: 'oi-av', text: you ? '' : agent ? '' : initials(name) });
      w.createSpan({ text: you ? 'You' : name });
      w.addEventListener('click', (e) => { e.preventDefault(); e.stopPropagation(); if (this.on.chip) this.on.chip(agent ? 'agents' : kind === 'unlisted' ? 'we-wait-on' : 'people', you ? 'You' : name); });
    }
    // An old record that waits on no one shows who has it in hand.
    if (!it.waiting.length && it.schema === 1) for (const [kind, names] of [['people', it.people], ['agents', it.agents]]) for (const name of names) {
      const w = box.createEl('button', { cls: 'oi-who is-with' + (kind === 'agents' ? ' is-agent' : ''), attr: { type: 'button', title: `With ${name}` } });
      w.createSpan({ cls: 'oi-av', text: kind === 'agents' ? '' : initials(name) });
      w.createSpan({ text: name });
      w.addEventListener('click', (e) => { e.preventDefault(); e.stopPropagation(); if (this.on.chip) this.on.chip(kind, name); });
    }
    return box;
  }

  // One row. opts: { depth, subs, expanded, toggle }.
  renderRow(parent, it, opts = {}) {
    const tone = toneOf(it);
    const row = parent.createDiv({ cls: 'oi-row is-' + tone + (opts.depth ? ' is-sub' : '') + (it.isYou && open(it) ? ' is-mine' : ''), attr: { 'data-id': it.id, 'data-tone': tone } });
    const indent = Math.min(opts.depth || 0, MAX_DEPTH - 1);
    if (indent) row.style.setProperty('--oi-depth', String(indent));
    for (let k = 1; k < indent; k++) { const g = row.createSpan({ cls: 'oi-guide' }); g.style.setProperty('--oi-k', String(k)); }
    if (opts.toggle) {
      const t = button(row, { icon: opts.expanded ? 'chevron-down' : 'chevron-right', title: opts.expanded ? 'Fold its parts' : 'Show its parts', cls: 'oi-toggle', pressed: opts.expanded, onClick: opts.toggle });
      t.setAttr('data-toggle', it.id);
    } else row.createSpan({ cls: 'oi-toggle-gap' });
    this.ring(row, it);
    const body = row.createDiv({ cls: 'oi-body' });
    const top = body.createDiv({ cls: 'oi-top' });
    const title = top.createEl('a', { cls: 'oi-title', text: it.title, attr: { href: '#' } });
    title.addEventListener('click', (e) => { e.preventDefault(); this.open(it.path, e); });
    this.hover(title, it.path);
    this.scales(top, it);
    if (opts.score && it.score !== null && it.score !== undefined) top.createSpan({ cls: 'oi-score', text: String(it.score), attr: { title: `Score ${it.score}${it.scoreWhy ? `: ${it.scoreWhy}` : ''}` } });
    if (it.feedback === true) this.chip(top, { text: sayOf(this.classes, 'state', 'has-feedback'), cls: 'oi-tag oi-fbk', kind: 'state', name: 'has-feedback', title: 'Your feedback is waiting for Work Journal' });
    // What's under it, all the way down: how many are open, and how many of those are on him.
    if (it.under && it.under.open) {
      const r = top.createSpan({ cls: 'oi-roll', attr: { title: `${it.under.open} open under it${it.under.you ? `, ${it.under.you} on you` : ''}` } });
      r.createSpan({ text: `${it.under.open} open under it` });
      if (it.under.you) r.createSpan({ cls: 'oi-roll-you', text: ` · ${it.under.you} on you` });
    }
    // Where it sits, shown where it isn't already under its parent: its whole chain, top first.
    if (it.parentItem && !opts.depth) { const up = chainOf(it).items; const u = top.createSpan({ cls: 'oi-under', text: `in ${up.map((x) => x.title).join(' › ')}` }); u.setAttr('title', `A part of ${up.map((x) => x.title).join(' › ')}`); }
    const n = nextLine(it, this.today);
    const next = body.createDiv({ cls: 'oi-next' });
    next.createSpan({ cls: 'oi-next-l is-' + n.tone, text: n.label });
    next.createSpan({ cls: 'oi-next-t', text: n.text || it.oneLine || '' });
    // Its links, one chip per kind and direction: one record opens, several open its graph.
    for (const g of linkGroups(it)) {
      const c = next.createEl('button', { cls: 'oi-lchip', attr: { type: 'button', title: `${g.label}: ${g.items.map((x) => x.title).join(', ')}` } });
      c.style.setProperty('--oi-lc', linkColour(g.kind));
      c.createSpan({ cls: 'oi-link-sq' });
      c.createSpan({ text: g.items.length > 1 ? `${g.label} ${g.items.length}` : g.label });
      c.addEventListener('click', (e) => { e.preventDefault(); if (g.items.length === 1) this.open(g.items[0].path, e); else this.graph(it); });
    }
    // Who his step is holding up: two by name, the rest by how many.
    const us = open(it) ? peopleRows(it).waitingOnUs : [];
    us.slice(0, 2).forEach((name) => this.chip(next, { text: `${name} waits`, cls: 'oi-us', kind: 'waits-on-us', name, title: `${name} waits on you` }));
    if (us.length > 2) next.createSpan({ cls: 'oi-us', text: `+${us.length - 2}`, attr: { title: `${us.slice(2).join(', ')} ${us.length > 3 ? 'wait' : 'waits'} on you` } });
    this.waits(row, it);
    const m = metaLine(it, this.today);
    const meta = row.createDiv({ cls: 'oi-meta is-' + m.tone });
    meta.createSpan({ cls: 'oi-when', text: m.text });
    if (it.total) meta.createSpan({ cls: 'oi-steps', text: `${it.done}/${it.total}` });
    const actions = row.createDiv({ cls: 'oi-actions' });
    if (it.feedback !== null) button(actions, { icon: 'message-square', title: it.feedback ? 'Add to your feedback for Work Journal' : 'Write feedback for Work Journal', cls: 'oi-icon-btn', onClick: (e) => giveFeedback(this.app, it.path, (e && Keymap.isModEvent(e)) || false) });
    button(actions, { icon: 'copy', title: 'Copy the full path, to hand this operation to an agent', cls: 'oi-icon-btn', onClick: (e, b) => this.copyPath(it.path, b) });
    button(actions, { icon: 'arrow-up-right', title: 'Open the operation', cls: 'oi-icon-btn', onClick: (e) => this.open(it.path, e) });
    row.addEventListener('click', (e) => { if (!e.target.closest('a, button')) this.open(it.path, e); });
    return row;
  }
}

// What a saved view or a chip sets: the filters, never his folds.
const BLANK_FILTER = Object.assign({ view: 'me', q: '', sort: '' }, ...classIds().map((k) => ({ [k]: [] })));
// No class pressed, whatever classes the file or a saved view knows.
const noClasses = (ui) => Object.assign({}, ...Object.keys(ui).filter((k) => !NOT_CLASS.has(k) && Array.isArray(ui[k])).map((k) => ({ [k]: [] })));
/* ── The ```open-items``` block ─────────────────────────────────────────── */

// A block's options, one per line. section, group and kind are schema 1's, and select over the
// records not migrated yet (kind also selects by schema 2's kinds).
const BLOCK_OPTIONS = ['view', 'workstream', 'heading', 'tag', 'person', 'agent', 'system', 'section', 'group', 'kind'];
const BLOCK_HELP = 'view, workstream, heading, tag, person, agent, system (and section, group, kind)';
const BLOCK_SECTIONS = { asks: 'ask', 'owed to you': 'owed', practices: 'practice' };
const LEGACY_KINDS = new Set(OLD_KINDS);
const STRAYS = 'not in groups.md';

function parseBlock(source) {
  const want = {};
  const unknown = [];
  for (const line of String(source || '').split('\n')) {
    const text = line.trim();
    if (!text || text.startsWith('%%')) continue;
    const m = /^([A-Za-z_-]+)\s*:\s*(\S.*?)\s*$/.exec(text);
    if (!m || !BLOCK_OPTIONS.includes(m[1].toLowerCase())) { unknown.push(m ? m[1] : text); continue; }
    const key = m[1].toLowerCase();
    if (key === 'view' && !VIEWS.some((v) => v.id === m[2].toLowerCase())) { unknown.push(`view: ${m[2]}`); continue; }
    if (key === 'kind' && !LEGACY_KINDS.has(m[2].toLowerCase()) && !KINDS.includes(m[2].toLowerCase())) { unknown.push(`kind: ${m[2]}`); continue; }
    want[key] = m[2];
  }
  return { want, unknown };
}

const isLegacy = (it) => it.schema === 1 && it.legacy;
const kindOf = (it) => (isLegacy(it) ? it.legacy.kind : it.kind);

// The items a block shows: { items }.
function blockItems(want, out) {
  const lower = (v) => DataCore.text(v).toLowerCase();
  const view = want.view ? want.view.toLowerCase() : 'all';
  const f = { view, tags: want.tag ? [want.tag] : [], people: want.person ? [want.person] : [], agents: want.agent ? [want.agent] : [], systems: want.system ? [want.system] : [], workstreams: [] };
  // A name nothing has, in no list and on no record, is a typo: said, like a line it doesn't know.
  const named = (list, get) => new Set([...list, ...out.items.flatMap(get)].map(lower));
  const streams = out.lists.headings.flatMap((h) => h.workstreams.map((w) => w.name));
  const unknown = [];
  const check = (key, list, get) => { if (want[key] && !named(list, get).has(lower(want[key]))) unknown.push(`${key}: ${want[key]}`); };
  check('workstream', streams, (i) => [i.workstream]);
  check('heading', out.lists.headings.map((h) => h.name), (i) => [i.heading || '']);
  if (unknown.length) return { items: [], unknown, moved: 0, unmoved: 0 };
  let items = filter(out.items, f);
  if (want.workstream) items = items.filter((i) => lower(i.workstream) === lower(want.workstream));
  if (want.heading) items = items.filter((i) => lower(i.heading) === lower(want.heading));
  if (want.section) {
    const name = lower(want.section);
    const kind = BLOCK_SECTIONS[name];
    const groups = new Set(out.groups.groups.filter((g) => lower(g.section) === name).map((g) => g.id));
    const there = name === STRAYS ? (i) => !out.groups.known.has(i.legacy.group) : (i) => groups.has(i.legacy.group);
    items = items.filter(kind ? (i) => kindOf(i) === kind : (i) => isLegacy(i) && kindOf(i) === 'deliverable' && there(i));
  }
  if (want.group) items = items.filter((i) => isLegacy(i) && i.legacy.group === want.group && (want.kind || kindOf(i) === 'deliverable'));
  if (want.kind) items = items.filter((i) => kindOf(i) === lower(want.kind));
  // What it can't tell, counted over what's open: a section or a group knows nothing of a record that
  // has moved, and what only schema 2 says leaves out one that hasn't.
  const live = out.items.filter(open);
  const oldOnly = (want.section && !BLOCK_SECTIONS[lower(want.section)]) || want.group || lower(want.kind) === 'deliverable';
  const newOnly = ['tag', 'system'].some((k) => want[k]) || ['project', 'task'].includes(lower(want.kind));
  return { items, moved: oldOnly ? live.filter((i) => i.schema === 2).length : 0, unmoved: newOnly ? live.filter(isLegacy).length : 0 };
}

// The block's note about what it can't tell, or ''.
function blockNote({ items, moved, unmoved }) {
  const some = (n, has, have) => `${n} open ${n === 1 ? `operation ${has}` : `operations ${have}`}`;
  const left = items.length ? ', so some may be missing here.' : '.';
  if (moved) return `${items.length ? '' : 'Nothing is left here: '}${some(moved, 'has', 'have')} moved to workstreams${left}`;
  if (unmoved) return `${items.length ? '' : 'Nothing here yet: '}${some(unmoved, "hasn't", "haven't")} moved yet, so some may be missing here.`;
  return '';
}

const BLANK_UI = Object.assign({}, BLANK_FILTER, { more: false, openHeads: {}, openItems: {}, openStreams: {}, allClasses: false });
const SHORT = 7;
// A change of view starts its list at its first page again.
const uiPatch = (ui, patch) => (patch.view !== undefined && patch.view !== ui.view && patch.shown === undefined ? Object.assign({}, patch, { shown: SHORT }) : patch);
const PINNED_TAGS = ['quick-win'];

class OpenItemsView extends ItemView {
  constructor(leaf, plugin) {
    super(leaf);
    this.plugin = plugin;
    this.ui = plugin.loadUi();
    this.timer = null;
    this.firstPaint = true;
  }

  getViewType() { return VIEW_TYPE; }
  getDisplayText() { return SCREEN_NAME; }
  getIcon() { return 'list-todo'; }

  async onOpen() {
    this.contentEl.addClass('oi-view');
    this.root = this.contentEl.createDiv({ cls: 'oi' });
    const touched = (file) => { if (file && ITEM_FILE.test(file.path)) this.schedule(); };
    this.registerEvent(this.app.metadataCache.on('changed', touched));
    // Once, when the vault's links are first resolved: later ones come for every edit anywhere.
    this.registerEvent(this.app.metadataCache.on('resolved', () => { if (!this.sawResolved) { this.sawResolved = true; this.schedule(); } }));
    this.registerEvent(this.app.vault.on('create', touched));
    this.registerEvent(this.app.vault.on('delete', touched));
    this.registerEvent(this.app.vault.on('rename', (file, old) => { if (ITEM_FILE.test(old) || touched(file)) this.schedule(); }));
    this.refresh();
  }

  async onClose() { window.clearTimeout(this.timer); }

  schedule() {
    window.clearTimeout(this.timer);
    this.timer = window.setTimeout(() => this.refresh(), 250);
  }

  setUi(patch) {
    Object.assign(this.ui, uiPatch(this.ui, patch));
    this.plugin.saveUi(this.ui);
    this.refresh();
  }

  get query() { return Object.assign({ view: this.ui.view, q: this.ui.q, sort: this.ui.sort, seed: this.ui.seed, cutoff: this.ui.cutoff }, ...Object.keys(this.ui).filter((k) => !NOT_CLASS.has(k) && Array.isArray(this.ui[k])).map((k) => ({ [k]: this.ui[k] }))); }

  toggleChip(kind, name) {
    const now = this.ui[kind] || [];
    this.setUi({ [kind]: now.includes(name) ? now.filter((x) => x !== name) : [...now, name] });
  }

  // Rebuilds the whole view. The search box he's typing in is kept in place: agents write these
  // files all day, so a change can arrive mid-word.
  refresh() {
    const t0 = performance.now();
    const doc = this.contentEl.ownerDocument || (typeof document === 'undefined' ? null : document);
    const was = this.root.querySelector ? this.root.querySelector('.oi-search') : null;
    const typing = was && doc && doc.activeElement === was ? { start: was.selectionStart, end: was.selectionEnd } : null;
    const out = this.plugin.scan();
    this.out = out;
    this.data = out.data;
    this.painter = new ItemPainter(this.app, this.data.today, { chip: (kind, name) => this.toggleChip(kind, name) }, '', this);
    this.painter.classes = out.classes;
    const scroll = this.contentEl.scrollTop;
    this.root.empty();
    this.root.toggleClass('is-first', this.firstPaint);
    this.firstPaint = false;
    if (!out.items.length) {
      this.renderEmpty(out);
      return;
    }
    this.renderMast();
    this.renderTabs();
    this.renderFacets();
    this.renderList();
    this.renderTree();
    this.contentEl.scrollTop = scroll;
    if (typing) {
      const box = this.root.querySelector('.oi-search');
      if (box) { box.focus(); if (box.setSelectionRange && typing.start !== null && typing.start !== undefined) box.setSelectionRange(typing.start, typing.end); }
    }
    this.ms = performance.now() - t0;
  }

  renderEmpty(out) {
    if (out.data.checkLine || Object.keys(out.check.byRule).length) {
      // Records Obsidian can't read are still records: say so, never "no open items".
      this.root.createDiv({ cls: 'oi-none', text: 'No record can be read yet. Work Journal\'s check names why.' });
      return;
    }
    const e = this.root.createDiv({ cls: 'oi-empty' });
    icon(e, 'list-todo');
    e.createDiv({ cls: 'oi-empty-title', text: 'No open operations in this vault' });
    e.createDiv({ cls: 'oi-empty-sub', text: 'Work Journal writes them into an open-items folder, one file per operation.' });
  }

  renderMast() {
    const c = this.data.counts;
    const count = (id) => this.out.items.filter(VIEWS.find((v) => v.id === id).test).length;
    const m = this.root.createDiv({ cls: 'oi-mast' });
    m.createDiv({ cls: 'oi-kicker', text: SCREEN_NAME });
    // The top line is the first thing on him to do, not a row of counts.
    const mine = filter(this.out.items, { view: 'me' });
    const h = m.createDiv({ cls: 'oi-headline' });
    if (mine.length) {
      const it = mine[0];
      const lead = h.createEl('a', { cls: 'oi-lead', attr: { href: '#', title: it.title } });
      lead.createSpan({ cls: 'oi-lead-l', text: 'On you' });
      lead.createSpan({ text: it.title });
      lead.addEventListener('click', (e) => { e.preventDefault(); this.painter.open(it.path, e); });
      this.painter.hover(lead, it.path);
    } else {
      h.createDiv({ cls: 'oi-lead', text: 'Nothing is on you now.' });
    }
    const st = count('stalled');
    const step = mine.length ? nextLine(mine[0], this.data.today).text : '';
    const rest = [step ? `Next step: ${step}` : '', mine.length > 1 ? `${mine.length - 1} more on you` : '', st ? `${st} stalled` : '', `${c.open} open`].filter(Boolean);
    h.createDiv({ cls: 'oi-of', text: rest.join(' · ') });
    const lines = [[this.data.checkLine, this.data.checkPath], [this.data.listLine, null]];
    for (const [text, path] of lines) {
      if (!text) continue;
      const w = m.createDiv({ cls: 'oi-warnline' });
      icon(w, 'file-warning');
      const a = w.createEl('a', { text, attr: { href: '#' } });
      if (path) { a.addEventListener('click', (e) => { e.preventDefault(); this.painter.open(path, e); }); }
    }
  }

  renderTabs() {
    const bar = this.root.createDiv({ cls: 'oi-tabs', attr: { role: 'group', 'aria-label': 'View' } });
    const n = (v) => this.out.items.filter((it) => v.test(it, { cutoff: this.ui.cutoff })).length;
    const tab = (v) => {
      const b = button(bar, { text: v.label, cls: 'oi-tab' + (this.ui.view === v.id ? ' is-on' : '') + (v.warn ? ' is-warn' : ''), pressed: this.ui.view === v.id, onClick: () => this.setUi({ view: v.id }) });
      b.createSpan({ cls: 'oi-n', text: String(n(v)) });
      return b;
    };
    // A view with nothing in it is no tab, but for the two he reads first and the one he's in.
    const has = (v) => n(v) > 0 || ['me', 'others'].includes(v.id) || v.id === this.ui.view;
    for (const v of VIEWS.filter((x) => x.lead && has(x))) tab(v);
    const rest = VIEWS.filter((x) => !x.lead && (has(x) || ['all', 'closed'].includes(x.id)));
    const on = rest.find((v) => v.id === this.ui.view);
    const more = button(bar, { text: on ? on.label : 'More', icon: 'chevron-down', cls: 'oi-tab' + (on ? ' is-on' : ''), title: 'More views', onClick: (e) => this.menu(e, rest, n) });
    more.setAttr('aria-haspopup', 'true');
    const search = bar.createEl('input', { cls: 'oi-search', attr: { type: 'search', placeholder: 'Search', 'aria-label': 'Search titles, people, tags and workstreams', value: this.ui.q || '' } });
    search.addEventListener('input', () => { this.ui.q = search.value; window.clearTimeout(this.qt); this.qt = window.setTimeout(() => this.refresh(), 180); });
    this.renderSaved(bar);
  }

  // Views he saved, and saving one: in the plugin's own data, in this vault.
  renderSaved(bar) {
    const saved = this.plugin.saved || [];
    for (const s of saved) {
      const b = button(bar, { text: s.name, icon: 'bookmark', cls: 'oi-tab is-saved', title: `Saved view: ${s.name}`, onClick: () => this.setUi(Object.assign({}, noClasses(this.ui), BLANK_FILTER, modern(s.filter))) });
      // Removing one asks first: a menu with the one choice.
      b.addEventListener('contextmenu', (e) => {
        e.preventDefault();
        menuAt(e, (menu) => menu.addItem((i) => i.setTitle(`Remove “${s.name}”`).setIcon('trash-2').onClick(async () => { await this.plugin.unsave(s.name); this.refresh(); })));
      });
    }
  }

  menu(e, rest, n) {
    menuAt(e, (menu) => {
      for (const v of rest) menu.addItem((i) => i.setTitle(`${v.label}  ${n(v)}`).setChecked(this.ui.view === v.id).onClick(() => this.setUi({ view: v.id })));
      if (!this.filtered()) return;
      menu.addSeparator();
      menu.addItem((i) => i.setTitle('Save these filters as a view…').setIcon('bookmark-plus').onClick(() => this.plugin.askSave(this)));
    });
  }

  filtered() { return !!this.ui.q || Object.keys(this.ui).some((k) => !NOT_CLASS.has(k) && Array.isArray(this.ui[k]) && this.ui[k].length); }

  // The classes: how urgent, how easy, how long and who are open; the rest fold under More. What's
  // pressed always shows, wherever it sits.
  renderFacets() {
    const whole = !!this.ui.allClasses;
    const bar = this.root.createDiv({ cls: 'oi-facets' + (whole ? ' is-all' : '') });
    const classes = withRows(this.out.classes);
    const f = facets(this.out.items, this.query, this.out.classes);
    for (const id of Object.keys(this.query)) if (!NOT_CLASS.has(id) && this.query[id].length && !classes.some((c) => c.id === id)) { classes.push({ id, label: id === 'tags' ? 'Tag' : id.replace(/-/g, ' ').replace(/^./, (x) => x.toUpperCase()), panel: 'more', values: [] }); f[id] = []; }
    const group = (c, max) => {
      const on = new Set(this.ui[c.id] || []);
      const list = [...f[c.id], ...[...on].filter((n) => !f[c.id].some((x) => x[0] === n)).map((n) => [n, 0])];
      if (!list.length) return;
      const box = bar.createDiv({ cls: 'oi-fgroup is-' + c.id });
      box.createSpan({ cls: 'oi-flabel', text: c.label });
      for (const [id, n] of list.filter((x, i) => i < max || on.has(x[0]))) {
        const label = sayOf(classes, c.id, id);
        const b = button(box, { cls: 'oi-fchip' + (on.has(id) ? ' is-on' : '') + (c.id === 'urgency' ? ' is-u-' + id : ''), title: on.has(id) ? `Remove ${label}` : `Filter by ${label}`, pressed: on.has(id), onClick: () => this.toggleChip(c.id, id) });
        // Difficulty is said by its bars and its word: a number beside a count reads as two counts.
        if (c.id === 'difficulty') pips(b, Number(id));
        const word = b.createSpan({ cls: 'oi-fname', text: label });
        word.setAttr('data-value', id);
        b.createSpan({ cls: 'oi-n', text: on.has(id) ? '×' : String(n) });
      }
    };
    const cut = whole ? Infinity : 8;
    for (const c of classes) if (c.panel === 'open') group(c, cut);
    const rest = classes.filter((c) => c.panel !== 'open' && (f[c.id].length || (this.ui[c.id] || []).length));
    for (const c of rest) if (whole || (this.ui[c.id] || []).length) group(c, whole ? Infinity : 0);
    const over = whole ? [] : classes.filter((c) => c.panel === 'open' && f[c.id].length > cut).map((c) => `${f[c.id].length - cut} more ${c.label.toLowerCase()}`);
    if (rest.length || over.length) button(bar, { text: whole ? 'Less' : 'More', icon: whole ? 'chevron-down' : 'chevron-right', cls: 'oi-fchip is-add', title: whole ? 'Fold the rest' : [...over, ...rest.map((c) => c.label)].join(', '), pressed: whole, onClick: () => this.setUi({ allClasses: !whole }) });
    if (this.filtered()) button(bar, { text: 'Clear', cls: 'oi-fchip is-clear', title: 'Remove every filter', onClick: () => this.setUi(Object.assign({ q: '' }, noClasses(this.ui))) });
    if (this.filtered()) button(bar, { text: 'Save as a view', cls: 'oi-fchip is-clear', title: 'Keep these filters as a view of your own', onClick: () => this.plugin.askSave(this) });
  }

  // The view's own list, his items first. "+ N more" folds a long one.
  renderList() {
    const view = VIEWS.find((v) => v.id === this.ui.view) || VIEWS[0];
    const rows = filter(this.out.items, this.query);
    const sec = this.root.createDiv({ cls: 'oi-sec' });
    const head = sec.createDiv({ cls: 'oi-sech' });
    head.createSpan({ cls: 'oi-sect', text: view.label });
    head.createSpan({ cls: 'oi-n', text: String(rows.length) });
    // Since the last EOD: when it went out, and the post itself one click away.
    if (view.id === 'since-eod') {
      const e = this.out.data.eod;
      if (e) {
        const when = new Date(e.posted);
        const day = DataCore.dayLabel(DataCore.startOfDay(e.posted), this.data.today);
        button(head, { text: `since your EOD, ${day} at ${String(when.getHours()).padStart(2, '0')}:${String(when.getMinutes()).padStart(2, '0')}`, cls: 'oi-eod', title: e.permalink ? `Open the post (${e.permalink})` : 'Open the post', onClick: () => this.app.workspace.openLinkText(e.path, '', false) });
      } else head.createSpan({ cls: 'oi-eod is-none', text: 'no EOD posted yet' });
    }
    // Featured: another order at each press, kept until the next.
    if (view.id === 'featured') button(head, { text: 'Shuffle', icon: 'shuffle', cls: 'oi-shuffle', title: 'Go through them in another order', onClick: () => this.setUi({ sort: 'shuffle', seed: 1 + Math.floor(Math.random() * 0x7fffffff) }) });
    const now = this.ui.sort === 'shuffle' ? { label: 'Shuffled' } : SORTS.find((x) => x.id === this.ui.sort);
    const order = button(head, { text: now ? now.label : 'Usual order', icon: 'arrow-down-up', cls: 'oi-sort' + (now ? ' is-on' : ''), title: 'Change the order', onClick: (e) => menuAt(e, (menu) => {
      for (const x of [{ id: '', label: 'Usual order' }, ...SORTS]) menu.addItem((i) => i.setTitle(x.label).setChecked((this.ui.sort || '') === x.id).onClick(() => this.setUi({ sort: x.id })));
    }) });
    order.setAttr('aria-haspopup', 'true');
    if (!rows.length) { sec.createDiv({ cls: 'oi-none', text: this.filtered() ? 'Nothing here with these filters.' : 'Nothing here.' }); return; }
    const more = (left, step, onMore) => button(sec, { text: `Show ${Math.min(step, left)} more · ${left} left`, cls: 'oi-more', onClick: onMore });
    if (view.id === 'featured') {
      // His cutoff: twelve to begin with, twelve more each press, kept as his setting.
      const cut = cutoffOf(this.ui.cutoff);
      for (const it of rows) this.painter.renderRow(sec, it, { score: true });
      const ranked = this.out.items.filter((it) => it.featuredRank).length;
      if (ranked > cut) more(ranked - cut, FEATURED_PAGE, () => this.setUi({ cutoff: cut + FEATURED_PAGE }));
      if (cut > FEATURED_PAGE) button(sec, { text: 'Show fewer', cls: 'oi-more', onClick: () => this.setUi({ cutoff: FEATURED_PAGE }) });
      return;
    }
    // Every other list: a page at a time, as often as he likes; back to the first page on a change of view.
    const shown = Number(this.ui.shown) >= SHORT ? Number(this.ui.shown) : SHORT;
    for (const it of rows.slice(0, shown)) this.painter.renderRow(sec, it);
    if (rows.length > shown) more(rows.length - shown, SHORT, () => this.setUi({ shown: shown + SHORT }));
    if (shown > SHORT) button(sec, { text: 'Show fewer', cls: 'oi-more', onClick: () => this.setUi({ shown: SHORT }) });
  }

  // Everything, by workstream: heading, workstream, project, sub-item.
  renderTree() {
    const q = Object.assign({}, this.query, { view: 'all' });
    const items = filter(this.out.items, q);
    const tree = buildTree(items, this.out.lists, this.out.groups, { old: true });
    const sec = this.root.createDiv({ cls: 'oi-sec oi-tree' });
    const head = sec.createDiv({ cls: 'oi-sech' });
    head.createSpan({ cls: 'oi-sect', text: 'By workstream' });
    head.createSpan({ cls: 'oi-sub', text: 'everything open, with who each waits on' });
    if (!tree.length) { sec.createDiv({ cls: 'oi-none', text: this.filtered() ? 'Nothing here with these filters.' : 'Nothing open.' }); return; }
    // Folded, so every heading shows at a glance; the first with something on him opens when it's short.
    const first = tree.find((h) => h.counts.you > 0 && h.counts.items <= 12);
    const openHead = (h) => (this.ui.openHeads[h.name] !== undefined ? this.ui.openHeads[h.name] : this.filtered() || h === first);
    for (const h of tree) {
      if (!h.counts.items && this.filtered()) continue; // nothing of it in view
      const isOpen = openHead(h);
      const row = sec.createDiv({ cls: 'oi-head' + (h.unmigrated || h.stray ? ' is-quiet' : '') });
      button(row, { icon: isOpen ? 'chevron-down' : 'chevron-right', cls: 'oi-toggle', title: isOpen ? 'Fold' : 'Open', pressed: isOpen, onClick: () => this.setUi({ openHeads: Object.assign({}, this.ui.openHeads, { [h.name]: !isOpen }) }) });
      row.createSpan({ cls: 'oi-head-name', text: h.name });
      this.strip(row, h.counts.mix);
      row.createSpan({ cls: 'oi-head-n', text: DataCore.plural(h.counts.items, 'operation') });
      row.createSpan({ cls: 'oi-head-you' + (h.counts.you ? ' is-you' : ''), text: h.counts.you ? `${h.counts.you} on you` : 'none on you' });
      row.addEventListener('click', (e) => { if (!e.target.closest('button')) this.setUi({ openHeads: Object.assign({}, this.ui.openHeads, { [h.name]: !isOpen }) }); });
      if (!isOpen) continue;
      for (const w of h.workstreams) {
        if (!w.items.length) continue;
        if (h.workstreams.length > 1) {
          const label = sec.createDiv({ cls: 'oi-stream' });
          label.createSpan({ text: w.name });
          label.createSpan({ cls: 'oi-n', text: String(w.counts.items) });
        }
        const key = `${h.name} / ${w.name}`;
        const had = this.ui.openStreams[key];
        const shown = this.filtered() || had === true ? Infinity : Number(had) >= SHORT ? Number(had) : SHORT;
        const inStream = new Set(w.all);
        const draw = (item, depth, seen) => {
          const subs = (item.subs || []).filter((s) => inStream.has(s) && !seen.has(s)).sort(screenOrder);
          const wide = this.ui.openItems[item.id] !== false;
          this.painter.renderRow(sec, item, { depth, toggle: subs.length ? () => this.setUi({ openItems: Object.assign({}, this.ui.openItems, { [item.id]: !wide }) }) : null, expanded: wide });
          if (subs.length && wide) for (const sub of subs) draw(sub, depth + 1, new Set([...seen, sub]));
        };
        for (const { item } of w.items.slice(0, shown)) draw(item, 0, new Set([item]));
        const setShown = (n) => this.setUi({ openStreams: Object.assign({}, this.ui.openStreams, { [key]: n }) });
        if (w.items.length > shown) button(sec, { text: `Show ${Math.min(SHORT, w.items.length - shown)} more · ${w.items.length - shown} left`, cls: 'oi-more', onClick: () => setShown(shown + SHORT) });
        if (Number.isFinite(shown) && shown > SHORT) button(sec, { text: 'Show fewer', cls: 'oi-more', onClick: () => setShown(SHORT) });
      }
    }
  }

  // The share of a workstream's items by what they are: him, waiting, moving, stalled, done.
  strip(parent, mix) {
    const total = Object.values(mix).reduce((n, v) => n + v, 0);
    const s = parent.createSpan({ cls: 'oi-strip', attr: { 'aria-hidden': 'true' } });
    for (const k of ['you', 'waiting', 'moving', 'stalled', 'done']) if (mix[k]) s.createSpan({ cls: 'is-' + k }).style.setProperty('width', (100 * mix[k] / Math.max(1, total)).toFixed(1) + '%');
    return s;
  }
}

class OpenItemsBlock extends MarkdownRenderChild {
  constructor(el, plugin, sourcePath, source) {
    super(el);
    this.containerEl = el;
    this.plugin = plugin;
    this.sourcePath = sourcePath;
    this.source = source;
  }

  onload() {
    this.render();
    const touched = (file) => { if (file && ITEM_FILE.test(file.path)) this.later(); };
    this.registerEvent(this.plugin.app.metadataCache.on('changed', touched));
    this.registerEvent(this.plugin.app.vault.on('delete', touched));
    this.registerEvent(this.plugin.app.vault.on('rename', (file, was) => { if (ITEM_FILE.test(was)) this.later(); else touched(file); }));
  }

  onunload() { window.clearTimeout(this.timer); }

  later() {
    window.clearTimeout(this.timer);
    this.timer = window.setTimeout(() => this.render(), 400);
  }

  // What a block's lines ask for, and the lines it doesn't know: { want, unknown }.
  render() {
    const out = this.plugin.scan();
    const el = this.containerEl;
    el.empty();
    el.addClass('oi-block');
    const { want, unknown } = parseBlock(this.source);
    const found = unknown.length ? { unknown } : blockItems(want, out);
    const bad = unknown.length ? unknown : found.unknown;
    if (bad && bad.length) {
      // A line it doesn't know is said, and draws nothing: everything would look like the answer.
      el.createDiv({ cls: 'oi-none', text: `This open-items block doesn't know ${bad.map((x) => `“${x}”`).join(', ')}. Its options: ${BLOCK_HELP}.` });
      return;
    }
    const note = blockNote(found);
    if (found.items.length) {
      const painter = new ItemPainter(this.plugin.app, out.data.today, null, this.sourcePath, this);
      painter.classes = out.classes;
      const card = el.createDiv({ cls: 'oi oi-card' });
      for (const it of found.items) painter.renderRow(card, it);
    }
    if (!found.items.length || note) {
      const line = el.createDiv({ cls: 'oi-none' + (note ? ' oi-block-note' : ''), text: note || 'No open items here.' });
      if (note) line.createEl('button', { cls: 'oi-link', text: 'Open the dashboard', attr: { type: 'button' } }).addEventListener('click', () => this.plugin.activate());
    }
  }
}

class SaveModal extends Modal {
  constructor(app, done) {
    super(app);
    this.done = done;
    this.name = '';
  }

  onOpen() {
    this.titleEl.setText('Save this view');
    const input = this.contentEl.createEl('input', { cls: 'oi-save', attr: { type: 'text', placeholder: 'Its name' } });
    input.addEventListener('input', () => { this.name = input.value; });
    input.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); this.close(); this.done(this.name.trim()); } });
    const b = this.contentEl.createEl('button', { text: 'Save', attr: { type: 'button' } });
    b.addEventListener('click', () => { this.close(); this.done(this.name.trim()); });
    window.setTimeout(() => input.focus(), 10);
  }

  onClose() { this.contentEl.empty(); }
}

// What an open item's note shows above its text, in place of the hidden properties: read from the
// record's own properties, never from its body.
class RecordHeader {
  constructor(plugin, view, onFeedback = (v) => putCursor(v)) {
    this.plugin = plugin;
    this.view = view;
    this.onFeedback = onFeedback;
    this.el = null;
  }

  remove() {
    if (this.el) { this.el.remove(); this.el = null; }
    const host = this.view.contentEl;
    for (const cls of ['oi-note', 'oi-props']) host.removeClass(cls);
  }

  update() {
    const file = this.view.file;
    const cache = file && this.plugin.app.metadataCache.getFileCache(file);
    const fm = cache && cache.frontmatter;
    const ok = fm && fm.type === ITEM_TYPE && ITEM_FILE.test(file.path);
    const out = ok ? this.plugin.scan() : null;
    const path = out && (out.aliases?.get(file.path) || file.path);
    const it = out && out.items.find((i) => i.path === path);
    const host = this.view.contentEl;
    if (!it) { this.remove(); return; }
    host.addClass('oi-note');
    if (!this.el || this.el.parentElement !== host) {
      this.el = createDiv({ cls: 'oi oi-record' });
      host.prepend(this.el);
    }
    this.el.empty();
    const painter = new ItemPainter(this.plugin.app, out.data.today, { chip: (kind, name) => this.plugin.activateWith({ view: 'all', [kind]: [name] }) }, file.path, this);
    painter.classes = out.classes;
    const chain = chainOf(it).items;
    if (chain.length) {
      const crumb = this.el.createDiv({ cls: 'oi-rec-chain' });
      chain.forEach((x, k) => { if (k) crumb.createSpan({ cls: 'oi-rec-sep', text: '›' }); const a = crumb.createEl('a', { cls: 'oi-rec-up', text: x.title, attr: { href: '#' } }); a.addEventListener('click', (e) => { e.preventDefault(); painter.open(x.path, e); }); painter.hover(a, x.path); });
      crumb.createSpan({ cls: 'oi-rec-sep', text: '›' });
    }
    const top = this.el.createDiv({ cls: 'oi-rec-top' });
    const status = top.createSpan({ cls: 'oi-rec-state is-' + toneOf(it), text: it.status === 'not-started' ? 'Not started' : it.status.replace('-', ' ').replace(/^./, (c) => c.toUpperCase()) });
    painter.scales(top, it);
    if (it.status !== it.computed && open(it)) status.setAttr('title', `Its steps say ${it.computed.replace('-', ' ')}`);
    for (const t of it.scope) painter.chip(top, { text: sayOf(out.classes, 'scope', t), cls: 'oi-tag' + (isEstimate(it, 'scope') ? ' is-est' : ''), kind: 'scope', name: t, title: `Scope: ${sayOf(out.classes, 'scope', t)}${isEstimate(it, 'scope') ? ', estimated by Work Journal' : ''}` });
    const when = metaLine(it, out.data.today);
    if (when.text) top.createSpan({ cls: 'oi-rec-when is-' + when.tone, text: when.text });
    // Its words never change, so nothing under it moves while he types.
    if (it.feedback !== null) button(top, { text: 'Feedback', icon: 'message-square', cls: 'oi-rec-fb' + (it.feedback ? ' is-on' : ''), title: it.feedback ? 'Your feedback is waiting for Work Journal. Add to it' : 'Write feedback for Work Journal: it reads it at its next wake', pressed: !!it.feedback, onClick: () => this.onFeedback(this.view) });
    button(top, { text: 'Show as graph', icon: 'git-fork', cls: 'oi-rec-graph', onClick: () => painter.graph(it) });
    button(top, { text: 'Properties', cls: 'oi-rec-props', title: 'Show or hide the note\'s properties', onClick: () => host.toggleClass('oi-props', !host.classList.contains('oi-props')) });
    // Each class by its name, in the file's order; a name is said once, where it says the most.
    let rows = null;
    const line = () => (rows = rows || this.el.createDiv({ cls: 'oi-rec-cls' }));
    const group = (label) => { const g = line().createDiv({ cls: 'oi-rec-g' }); g.createSpan({ cls: 'oi-rec-l', text: label }); return g; };
    const tags = (label, kind, ids) => { if (!ids.length) return; const g = group(label); for (const id of ids) painter.chip(g, { text: sayOf(out.classes, kind, id), cls: 'oi-tag', kind, name: id, title: `${label}: ${sayOf(out.classes, kind, id)}` }); };
    const said = new Set(['You', ...it.waiting]);
    const held = it.waiting.length ? 'Waiting on' : it.schema === 1 && (it.people.length || it.agents.length) ? 'With' : '';
    if (held) painter.waits(group(held), it);
    if (held === 'With') for (const n of [...it.people, ...it.agents]) said.add(n);
    const us = open(it) ? peopleRows(it).waitingOnUs : [];
    tags('Waits on you', 'waits-on-us', us);
    for (const n of us) said.add(n);
    const note = (c) => {
      const ids = classOf(it, c.id);
      // What the first line, the steps' line and the due day say isn't said again.
      return c.builtIn === 'people' || c.builtIn === 'agents' ? ids.filter((n) => !said.has(n)) : c.builtIn === 'type' ? ids.filter((t) => t !== 'task') : c.id === 'state' ? ids.filter((t) => ['has-ticket', 'stalled', 'quick-win'].includes(t)) : ids.filter(Boolean);
    };
    const shown = out.classes.filter((c) => c.shows.includes('note') && !['urgency', 'difficulty', 'scope'].includes(c.id));
    // Concepts beside who it waits on; the rest fold, as the panel's do.
    for (const c of shown) if (c.id === 'concepts') tags(c.label, c.id, note(c));
    const rest = shown.filter((c) => c.id !== 'concepts').map((c) => [c.label, c.id, note(c)]).filter((x) => x[2].length);
    const when2 = it.schema === 2 ? [['When', it.horizon, 'now'], ['Your part', it.role, 'doing']].filter((x) => x[1] && x[1] !== x[2]) : [];
    const hasScore = it.score !== null && it.score !== undefined;
    if (hasScore) when2.push(['Score', String(it.score)]);
    if (this.all) {
      for (const r of rest) tags(...r);
      for (const [label, text] of when2) { const g = group(label); g.createSpan({ cls: 'oi-tag', text }); if (label === 'Score' && it.scoreWhy) g.createSpan({ cls: 'oi-rec-why', text: it.scoreWhy }); }
    }
    if (rest.length || when2.length) button(line(), { text: this.all ? 'Less' : 'More', icon: this.all ? 'chevron-down' : 'chevron-right', cls: 'oi-rec-more', title: this.all ? 'Fold the rest' : [...rest, ...when2].map((x) => x[0]).join(', '), pressed: !!this.all, onClick: () => { this.all = !this.all; this.update(); } });
    if (it.steps.length) {
      const bar = this.el.createDiv({ cls: 'oi-rec-bar', attr: { 'aria-label': `${it.done} of ${it.total} steps done` } });
      for (const s of it.steps.filter((x) => x.state !== 'dropped')) {
        const here = s.state === 'done' ? 'done' : s === it.next ? (painter.today !== null && it.isYou ? 'you' : 'next') : s.state === 'sent' ? 'sent' : 'todo';
        bar.createSpan({ cls: 'is-' + here, attr: { title: `${s.what} · ${s.state}` } });
      }
    }
    const n = nextLine(it, out.data.today);
    if (n.text) { const line = this.el.createDiv({ cls: 'oi-rec-next' }); line.createSpan({ cls: 'oi-next-l is-' + n.tone, text: n.label }); line.createSpan({ text: n.text }); }
    // Held up: beside its status, never changing it.
    const heldBy = heldUp(it);
    if (heldBy.length && open(it)) { const h = this.el.createDiv({ cls: 'oi-rec-held' }); h.createSpan({ cls: 'oi-rec-l', text: 'Held up by' }); heldBy.forEach((x) => this.link(painter, h, x)); }
    // What's under it, every level.
    const under = underList(it, Infinity);
    if (under.rows.length) {
      const sec = this.el.createDiv({ cls: 'oi-rec-sec' });
      const head = sec.createDiv({ cls: 'oi-rec-sh' });
      head.createSpan({ text: 'Under it' });
      head.createSpan({ cls: 'oi-rec-shn', text: `${childrenOf(it).length} sub-operation${childrenOf(it).length === 1 ? '' : 's'} · ${it.under.open} open in all${it.under.you ? ` · ${it.under.you} on you` : ''}` });
      for (const { item: x, depth } of under.rows) {
        const r = sec.createDiv({ cls: 'oi-rec-kid' + (closedStatus(x.status) ? ' is-closed' : '') });
        r.style.setProperty('--oi-depth', String(Math.min(depth, MAX_DEPTH - 1) - 1));
        painter.ring(r, x);
        this.link(painter, r, x);
        if (x.under && x.under.open) r.createSpan({ cls: 'oi-rec-kidn', text: `${x.under.open} under it` });
        if (x.isYou && open(x)) r.createSpan({ cls: 'oi-rec-kidyou', text: 'on you' });
        r.createSpan({ cls: 'oi-rec-kidw', text: x.total ? `${x.done}/${x.total}` : x.status.replace('-', ' ') });
      }
    }
    // Its links, both ways, each end in its own words.
    const groups = linkGroups(it);
    if (groups.length) {
      const sec = this.el.createDiv({ cls: 'oi-rec-sec' });
      const head = sec.createDiv({ cls: 'oi-rec-sh' });
      head.createSpan({ text: 'Links' });
      head.createSpan({ cls: 'oi-rec-shn', text: 'both ways' });
      for (const g of groups) {
        const r = sec.createDiv({ cls: 'oi-rec-lg' });
        const l = r.createSpan({ cls: 'oi-rec-ll', text: g.label });
        l.style.setProperty('--oi-lc', linkColour(g.kind));
        const list = r.createSpan({ cls: 'oi-rec-lt' });
        g.items.forEach((x) => this.link(painter, list, x));
      }
    }
  }

  /** A record's title, as a link to its note. */
  link(painter, parent, x) {
    const a = parent.createEl('a', { cls: 'oi-rec-to', text: x.title, attr: { href: '#' } });
    a.addEventListener('click', (e) => { e.preventDefault(); painter.open(x.path, e); });
    painter.hover(a, x.path);
    return a;
  }
}

/* ── One record as a graph, in his canvas's language (his pick, 2026-11-29: B a click away) ── */

const SVG_NS = 'http://www.w3.org/2000/svg';
let nextGraphId = 0;
class GraphModal extends Modal {
  constructor(app, it, openItem) {
    super(app);
    this.it = it;
    this.openItem = openItem;
  }

  onOpen() {
    const g = graphLayout(this.it);
    this.modalEl.addClass('oi-graph-modal');
    this.modalEl.style.width = `min(94vw, ${g.width + 48}px)`;
    this.titleEl.setText(this.it.title);
    const wrap = this.contentEl.createDiv({ cls: 'oi-graph-wrap' });
    const box = wrap.createDiv({ cls: 'oi-graph' });
    box.style.width = `${g.width}px`;
    box.style.height = `${g.height}px`;
    const doc = box.ownerDocument;
    const markerPrefix = 'oi-arrow-' + (++nextGraphId) + '-';
    const svg = doc.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('width', String(g.width));
    svg.setAttribute('height', String(g.height));
    svg.setAttribute('class', 'oi-graph-lines');
    const defs = doc.createElementNS(SVG_NS, 'defs');
    const marker = (id, colour) => {
      const m = doc.createElementNS(SVG_NS, 'marker');
      for (const [k, v] of Object.entries({ id, viewBox: '0 0 10 10', refX: '9', refY: '5', markerWidth: '7', markerHeight: '7', orient: 'auto' })) m.setAttribute(k, v);
      const path = doc.createElementNS(SVG_NS, 'path');
      path.setAttribute('d', 'M0 0L10 5L0 10z');
      path.setAttribute('fill', colour);
      m.appendChild(path);
      defs.appendChild(m);
    };
    const kinds = new Map(g.edges.map((edge) => [edge.kind, edge]));
    for (const [kind, edge] of kinds) {
      if (!edge.symmetric) marker(markerPrefix + kind, kind === 'parent' ? 'var(--text-muted)' : linkColour(kind));
    }
    svg.appendChild(defs);
    for (const e of g.edges) {
      const a = g.nodes[e.from], b = g.nodes[e.to];
      if (!a || !b) continue;
      const p = doc.createElementNS(SVG_NS, 'path');
      let d;
      if (e.kind === 'parent') {
        const x1 = a.x + a.w / 2, y1 = a.y + a.h, x2 = b.x + b.w / 2, y2 = b.y, my = (y1 + y2) / 2;
        d = `M${x1} ${y1}L${x1} ${my}L${x2} ${my}L${x2} ${y2}`;
      } else {
        const right = b.x + b.w / 2 >= a.x + a.w / 2;
        const x1 = right ? a.x + a.w : a.x, y1 = a.y + a.h * e.port, x2 = right ? b.x : b.x + b.w, y2 = b.y + b.h * e.port, mx = (x1 + x2) / 2;
        d = `M${x1} ${y1}C${mx} ${y1},${mx} ${y2},${x2} ${y2}`;
      }
      p.setAttribute('d', d);
      p.setAttribute('fill', 'none');
      p.setAttribute('stroke', e.kind === 'parent' ? 'var(--text-muted)' : linkColour(e.kind));
      p.setAttribute('stroke-width', e.kind === 'parent' ? '2' : '2.5');
      if (e.kind === 'replaces') p.setAttribute('stroke-dasharray', '6 4');
      if (e.symmetric) p.setAttribute('stroke-dasharray', '2 4');
      else p.setAttribute('marker-end', `url(#${markerPrefix}${e.kind})`);
      svg.appendChild(p);
    }
    box.appendChild(svg);
    for (const n of g.nodes) {
      const el = box.createEl('button', { cls: `oi-gn is-${n.role}` + (closedStatus(n.item.status) ? ' is-closed' : ''), attr: { type: 'button' } });
      Object.assign(el.style, { left: `${n.x}px`, top: `${n.y}px`, width: `${n.w}px`, height: `${n.h}px` });
      if (n.label) { const l = el.createSpan({ cls: 'oi-gn-l', text: n.via ? `${n.label} · from ${n.via.title}` : n.label }); l.style.setProperty('--oi-lc', linkColour(n.kind)); }
      el.createSpan({ cls: 'oi-gn-t', text: n.item.title });
      el.setAttr('title', n.item.title);
      el.addEventListener('click', (e) => { this.close(); this.openItem(n.item, e); });
    }
    const legend = this.contentEl.createDiv({ cls: 'oi-graph-legend' });
    for (const [kind, edge] of kinds) {
      const entry = legend.createSpan();
      entry.style.setProperty('--oi-lc', kind === 'parent' ? 'var(--text-muted)' : linkColour(kind));
      entry.createSpan({ cls: 'oi-link-sq' });
      entry.createSpan({ text: edge.label || 'parent and children' });
    }
    const focus = g.nodes.find((node) => node.role === 'me');
    wrap.scrollLeft = Math.max(0, focus.x + focus.w / 2 - wrap.clientWidth / 2);
  }

  onClose() {
    this.contentEl.empty();
  }
}

class OpenItems extends Plugin {
  async onload() {
    this.saved = [];
    try { this.saved = ((await this.loadData()) || {}).saved || []; } catch (e) { this.saved = []; }
    this.registerView(VIEW_TYPE, (leaf) => new OpenItemsView(leaf, this));
    this.registerHoverLinkSource(VIEW_TYPE, { display: 'Open Items', defaultMod: true });
    this.addCommand({ id: 'open', name: 'Open the dashboard', callback: () => this.activate() });
    // The ribbon icon only where there are items (an OI- record, not a list file alone), so other
    // vaults stay as they were; it appears with the first item, without a reload.
    const isRecord = (f) => !!f && ITEM_FILE.test(f.path) && /^OI-\d+/.test(f.basename);
    const ribbon = () => {
      if (!this.ribbon) this.ribbon = this.addRibbonIcon('list-todo', SCREEN_NAME, () => this.activate());
      // The box he types feedback in, only where there are records.
      if (!this.box) { this.box = feedbackBox() || true; if (this.box !== true) this.registerEditorExtension(this.box); }
    };
    this.app.workspace.onLayoutReady(() => {
      if (this.app.vault.getMarkdownFiles().some(isRecord)) ribbon();
      this.registerEvent(this.app.metadataCache.on('changed', (file) => { if (isRecord(file)) ribbon(); }));
      // A record's own header, in each note view: never at start-up, only where such a note is open.
      this.registerEvent(this.app.workspace.on('file-open', () => this.decorate()));
      this.registerEvent(this.app.workspace.on('layout-change', () => this.decorate()));
      this.registerEvent(this.app.metadataCache.on('changed', (file) => { if (ITEM_FILE.test(file.path)) this.decorate(); }));
      this.decorate();
    });
    this.registerMarkdownCodeBlockProcessor('open-items', (source, el, ctx) => ctx.addChild(new OpenItemsBlock(el, this, ctx.sourcePath, source)));
    // One scan per change, shared by the view and every block; the index of every file is kept
    // until a file is added, removed or renamed.
    this.epoch = 0;
    const bump = () => { this.epoch++; };
    const files = () => { this.index = null; bump(); };
    this.registerEvent(this.app.metadataCache.on('changed', bump));
    this.registerEvent(this.app.metadataCache.on('resolved', bump));
    this.registerEvent(this.app.vault.on('create', files));
    this.registerEvent(this.app.vault.on('delete', files));
    this.registerEvent(this.app.vault.on('rename', files));
  }

  // The note views that show a record get its header; the others lose theirs.
  decorate() {
    if (!this.headers) this.headers = new WeakMap();
    for (const leaf of this.app.workspace.getLeavesOfType('markdown')) {
      const view = leaf.view;
      if (!view || !view.contentEl || typeof view.getMode !== 'function') continue;
      let h = this.headers.get(view);
      if (!h) { h = new RecordHeader(this, view); this.headers.set(view, h); }
      // One note whose header can't be drawn shows without it, and stops nothing else.
      try { h.update(); } catch (e) { h.remove(); }
    }
  }

  onunload() {
    for (const leaf of this.app.workspace.getLeavesOfType('markdown')) {
      const h = this.headers && this.headers.get(leaf.view);
      if (h && h.el) h.remove();
    }
  }

  async askSave(view) {
    new SaveModal(this.app, async (name) => {
      if (!name) return;
      const filterOf = Object.assign({}, view.query, { view: view.ui.view });
      this.saved = this.saved.filter((s) => s.name !== name).concat([{ name, filter: filterOf }]);
      await this.saveData({ saved: this.saved });
      view.refresh();
    }).open();
  }

  async unsave(name) {
    this.saved = this.saved.filter((s) => s.name !== name);
    await this.saveData({ saved: this.saved });
  }

  // Draws a ```open-items``` block for a note into any element: used to check it in place.
  renderBlockInto(el, sourcePath, source) {
    const block = new OpenItemsBlock(el, this, sourcePath, source || '');
    block.render();
    return block;
  }

  async activate() {
    const { workspace } = this.app;
    let leaf = workspace.getLeavesOfType(VIEW_TYPE)[0];
    if (!leaf) {
      leaf = workspace.getLeaf('tab');
      await leaf.setViewState({ type: VIEW_TYPE, active: true });
    }
    workspace.revealLeaf(leaf);
    return leaf;
  }

  // The dashboard, with a filter: a chip in a note's header opens it there.
  async activateWith(filterOf) {
    const leaf = await this.activate();
    if (leaf && leaf.view && leaf.view.setUi) leaf.view.setUi(Object.assign({}, BLANK_FILTER, filterOf));
  }

  // Draws the dashboard into any element, without opening a tab: used to check it in place.
  renderInto(el, ui) {
    const view = Object.create(OpenItemsView.prototype);
    Object.assign(view, { app: this.app, plugin: this, ui: Object.assign({}, BLANK_UI, this.loadUi(), ui || {}), firstPaint: false, timer: null, contentEl: el });
    view.setUi = (patch) => { Object.assign(view.ui, uiPatch(view.ui, patch)); view.refresh(); };
    el.addClass('oi-view');
    view.root = el.createDiv({ cls: 'oi' });
    view.refresh();
    return view;
  }

  // Every open-item file in the vault, read from Obsidian's metadata cache, through the set's core.
  scan() {
    const day = DataCore.startOfDay(Date.now());
    if (this.epoch !== undefined && this.memo && this.memo.epoch === this.epoch && this.memo.day === day) return this.memo.out;
    const { vault, metadataCache } = this.app;
    const adapter = vault.adapter;
    const listTypes = listFileTypes();
    const listNames = new Set(['GROUPS', 'LINKS', ...Object.values(LISTS).map((l) => l.file)]);
    // Each real file once (DATA.md rule 5): a file reached by two paths is one item.
    const realOf = (p) => { try { return require('fs').realpathSync.native(adapter.getFullPath(p)); } catch (e) { return p; } };
    const entries = [];
    for (const file of vault.getMarkdownFiles()) {
      // His EOD posts: their properties only, for when the last one went out.
      if (isEodFile(file.path)) { const fc = metadataCache.getFileCache(file); const efm = fc && fc.frontmatter; if (efm && efm.type === EOD_TYPE) entries.push({ path: file.path, folder: file.parent ? file.parent.path : '', basename: file.basename, fm: efm, issues: [], mtime: file.stat.mtime, real: file.path }); continue; }
      if (!ITEM_FILE.test(file.path)) continue;
      const cache = metadataCache.getFileCache(file);
      const fm = (cache && cache.frontmatter) || null;
      const ours = !!(fm && (fm.type === ITEM_TYPE || listTypes.has(fm.type)));
      // A file named like an item is checked even when Obsidian couldn't read its properties.
      if (!ours && !/^OI-\d+/.test(file.basename) && !listNames.has(file.basename)) continue;
      entries.push({ path: file.path, folder: file.parent ? file.parent.path : '', basename: file.basename, fm, issues: fm ? [] : [{ rule: 'unreadable', line: 1 }], mtime: file.stat.mtime, real: realOf(file.path), feedback: feedbackFrom(cache) });
    }
    const files = DataCore.onePerFile(entries);
    const canonical = new Map(files.map((entry) => [entry.real, entry.path]));
    const aliases = new Map();
    for (const entry of entries) {
      const path = canonical.get(entry.real);
      if (path !== entry.path) aliases.set(entry.path, path);
    }
    // Links resolve through the engine's port of Obsidian's resolver, the one the CLI runs. The
    // index over every file is built only when an item has a link to resolve.
    const resolveLink = (target, src) => {
      if (!target) return null; // a link that names no file: never ask Obsidian about nothing
      if (!this.index) this.index = DataCore.linkIndex(vault.getFiles().map((f) => f.path));
      const h = DataCore.resolveLink(target, src, this.index);
      let own;
      try { own = typeof metadataCache.getFirstLinkpathDest === 'function' ? metadataCache.getFirstLinkpathDest(target, src) : undefined; } catch (e) { own = undefined; }
      const path = own !== undefined ? (own ? own.path : null) : h.path;
      return path ? { path: aliases.get(path) || path, ambiguous: h.ambiguous } : null;
    };
    const out = read({ files, resolveLink, now: Date.now() });
    out.aliases = aliases;
    if (this.epoch !== undefined) this.memo = { epoch: this.epoch, day, out };
    return out;
  }

  loadUi() {
    const base = Object.assign({}, BLANK_UI);
    try {
      const v = this.app.loadLocalStorage(UI_KEY);
      const was = typeof v === 'string' ? JSON.parse(v) : v || {};
      if (typeof was.view === 'string') base.view = was.view;
      for (const k of ['openHeads', 'openItems']) if (was[k] && typeof was[k] === 'object' && !Array.isArray(was[k])) base[k] = was[k];
      if (was.cutoff !== undefined) base.cutoff = cutoffOf(was.cutoff);
      if (!VIEWS.some((x) => x.id === base.view)) base.view = BLANK_UI.view;
    } catch (e) { /* a preference only */ }
    return base;
  }

  saveUi(ui) {
    try { this.app.saveLocalStorage(UI_KEY, JSON.stringify({ view: ui.view, openHeads: ui.openHeads, openItems: ui.openItems, cutoff: cutoffOf(ui.cutoff) })); } catch (e) { /* a preference only */ }
  }
}

const core = {
  SCHEMAS, CONTRACT1, CONTRACT2, RULES, MAX_DEPTH, DEFAULT_LINK_KINDS, LINKS_TYPE, readLinkKinds, chainOf, depthOf, childrenOf, descendantsOf, linksOf, parentChange, closeCheck, linkGroups, heldUp, underList, graphLayout, ITEM_FILE, VIEWS, KINDS, ROLES, HORIZONS, PRIORITIES, STATUSES, COMPUTED_TAGS, YOU, STALL_DAYS, UNMIGRATED,
  LISTS, SILENT_DAYS, read, derive, analyze, buildTree, roll, brief, NEAR, near, RecordHeader, UNPLACED, oldTags, URGENCY, EASE, SCOPES, SORTS, FEATURED_PAGE, featured, SCREEN_NAME, EOD_TYPE, isEodFile, readEod, feedbackSpan, feedbackInText, feedbackFrom, feedbackSpot, isItemText, isItemFile, putCursor, giveFeedback, feedbackBox, DEFAULT_CLASSES, classIds, classOf, labelOf, sayOf, contract2, readClasses, peopleRows, isEstimate, quickWin, modern, readValues, parseBlock, blockItems, blockNote, filter, facets, matches, screenOrder, nextLine, metaLine, refs, steps: DataCore.steps, DataCore,
};

module.exports = OpenItems;
module.exports.default = OpenItems;
module.exports.core = core;
