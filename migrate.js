'use strict';
/*
 * Schema 1 to 2, one record (MIGRATION.md, settled with Work Journal 2026-11-25). Pure: it plans the new properties and
 * body from the old ones and what's supplied, and reads no file. Every schema 1 value has a destination, or the record is
 * refused and the value named. Nothing is guessed: what schema 1 doesn't say is supplied, or asked for.
 */

const W = require('../_data-layer/writer.js');
const F = require('../_data-layer/frame.js');
const S2 = require('./schema2.js');
const { renderSteps } = require('./steps-section.js');
const { contentOf } = require('./content.js');
const { checkClass, nearest } = require('./classes.js');

const { usage } = F;
const CLASS = 'open-item-record';
const SAME = ['type', 'id', 'title', 'due', 'team_facing', 'linear', 'from', 'routes', 'related', 'created', 'closed', 'his_word'];
const SUPPLIED = ['workstream', 'kind', 'role', 'horizon', 'one_line', 'people', 'agents', 'estimated', 'systems', 'parent', 'step'];
const OLD_HEADINGS = { '## What it is': 'what', '## Context': 'context', '## Log': 'log', '## Links': 'links' };
const WIKILINK = /^\[\[([^\]|#]+)(#[^\]|]*)?(?:\|([^\]]*))?\]\]$/;
const MDLINK = /^\[([^[\]\n]+)\]\((https?:\/\/[^\s()]+)\)$/;
const blank = (l) => /^[ \t]*$/.test(l);
const trim = (lines) => { const l = lines.slice(); while (l.length && blank(l[0])) l.shift(); while (l.length && blank(l[l.length - 1])) l.pop(); return l; };
const { refused } = S2;

/* ── The body ── */

// Its title line and its four sections' lines, or why it isn't one migrate can move. replaced: what stands between the
// title and the Log is rendered again from the content file, so its form isn't asked about (an unknown section still is).
function partsOf(body, id, replaced) {
  const { OUTSIDE, isOutside, regionsAfter } = W.regions;
  const lines = body.split('\n');
  const out = { title: null, what: [], context: [], log: [], links: [] };
  const seen = new Set();
  let here = null;
  let st = OUTSIDE;
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    const outside = isOutside(st);
    const loose = replaced && ['title', 'what', 'context'].includes(here);
    // A section's heading inside a comment, math or code is hidden, and what's under it would be taken for another's words.
    if (!outside && /^ {0,3}#{1,2}(\s|$)/.test(l) && (replaced || OLD_HEADINGS[l.trim().replace(/\s+#+$/, '')])) throw refused(`${id}'s body has "${l.trim()}" inside a comment, math or code (line ${i + 1}), so what is under it is hidden.`, 'Nothing was written. Work Journal closes it above the heading first.');
    if (outside && !loose && /^ {0,3}(=+|-+)[ \t]*$/.test(l) && i > 0 && !blank(lines[i - 1]) && !/^ {0,3}([-*+]|\d+[.)]|#|>)/.test(lines[i - 1])) throw refused(`${id}'s body has a heading made with === or --- (line ${i + 1}).`);
    if (outside && /^ {0,3}#{1,2}(\s|$)/.test(l)) {
      const h = l.trim().replace(/\s+#+$/, '');
      if (/^#\s/.test(h)) {
        if (out.title !== null || here) throw refused(`${id}'s body has a second title, or one below a section (line ${i + 1}).`);
        out.title = l;
        here = 'title';
      } else {
        const key = OLD_HEADINGS[h];
        if (!key) throw refused(`${id}'s body has a section schema 1 doesn't: "${h.replace(/^#+\s*/, '')}" (line ${i + 1}).`, 'Nothing was written. Work Journal moves its words by hand first.');
        if (seen.has(key)) throw refused(`${id}'s body has "${h}" twice (line ${i + 1}).`);
        seen.add(key);
        here = key;
      }
    } else if (here === null || here === 'title') {
      if (!blank(l) && !loose) throw refused(`${id}'s body has text outside its sections (line ${i + 1}).`, 'Nothing was written. Work Journal puts it under a section first.');
    } else out[here].push(l);
    st = regionsAfter(l, st);
  }
  if (!isOutside(st)) throw refused(`${id}'s body leaves a comment, math or code region open, which would hide what is written after it.`);
  for (const k of ['what', 'context', 'log', 'links']) out[k] = trim(out[k]);
  return out;
}

// A real Context, as the lines under one History entry: each paragraph a nested bullet, its words as they were.
function contextLines(lines, id) {
  const no = (why, i) => { throw refused(`${id}'s Context ${why} (its line ${i + 1}), which History can't hold word for word.`, 'Nothing was written. Work Journal moves it by hand.'); };
  const out = [];
  let open = false;
  lines.forEach((l, i) => {
    if (blank(l)) { open = false; return; }
    if (/^ {0,3}(`{3,}|~{3,})/.test(l) || /^(\t| {4,})/.test(l)) no('holds code', i);
    if (/^\s*\|/.test(l) || /\|\s*:?-{3,}/.test(l)) no('holds a table', i);
    if (/^ {0,3}#{1,6}(\s|$)/.test(l) || /^ {0,3}(=+|-{2,})[ \t]*$/.test(l)) no('holds a heading or a rule', i);
    if (/^ {0,3}>/.test(l)) no('holds a quote', i);
    const text = l.trim();
    const item = /^([-*+]|\d+[.)])\s/.test(text);
    const line = item ? (/^[-*+]\s/.test(text) ? `  ${text}` : `  - ${text}`) : open ? `    ${text}` : `  - ${text}`;
    const why = W.lineWhy(line.trim().replace(/^[-*+]\s+/, ''));
    if (why) no(why, i);
    out.push(line);
    open = true;
  });
  return out;
}

/* ── Where a source or a link goes ── */

function placer({ it, core, resolve, items, vault }) {
  const slackSpec = new Map(core.CONTRACTS[2]).get('slack');
  const got = { slack: [], links: [], transcripts: [], related: [], labels: [] };
  const add = (k, v) => { if (!got[k].includes(v)) got[k].push(v); };
  const place = (text, from) => {
    const named = (why) => refused(`${it.id}'s ${from} ${JSON.stringify(text)} ${why}.`, 'Nothing was written. Work Journal says where it goes, or moves it by hand.');
    const md = MDLINK.exec(text);
    const url = md ? md[2] : /^https?:\/\/\S+$/.test(text) ? text : null;
    if (url) {
      if (slackSpec.pattern.test(url)) { add('slack', url); } else if (/^https:/.test(url)) add('links', url); else throw named("isn't https");
      if (md && md[1].trim() !== url) got.labels.push(`${W.mdText(md[1])}: ${url}`);
      return slackSpec.pattern.test(url) ? 'slack' : 'links';
    }
    const wl = WIKILINK.exec(text);
    if (!wl) throw named("isn't a link migrate can place");
    if (wl[2]) throw named('names a heading or a block, which a source ref has no place for');
    const hit = resolve(wl[1].trim(), it.path);
    if (!hit || hit.ambiguous) throw named(hit ? 'names more than one file' : "doesn't resolve to a file");
    if (wl[3] && wl[3].trim()) got.labels.push(`${W.mdText(wl[3])}: [[${wl[1].trim()}]]`);
    if (items.has(hit.path)) { add('related', `[[${wl[1].trim()}]]`); return 'related'; }
    const ref = `${vault}:${hit.path}`;
    if (!core.v2.refs.parse(ref)) throw named("doesn't make a source ref");
    add('transcripts', ref);
    return 'transcripts';
  };
  return { got, place };
}

/* ── What's supplied ── */

// Systems a record may gain: only listed ones, the nearest one named.
function listed(key, names, had, lists) {
  for (const n of names.filter((x) => !had.includes(x))) {
    const list = lists && lists[key];
    if (!list || !list.found) throw refused("SYSTEMS.md isn't found, so no system can be checked.");
    if (!list.values.includes(n)) throw usage(`${key}: "${n}" isn't in SYSTEMS.md.`, list.values.length ? `The nearest is "${nearest(n, list.values)}".` : 'SYSTEMS.md lists none.');
  }
}

function suppliedOf(it, core, supplied, out0) {
  if (!supplied || typeof supplied !== 'object' || Array.isArray(supplied)) throw usage(`What's supplied for ${it.id} is an object.`, `Write {"workstream": "…", "role": "…", …}.`);
  const lists = out0.lists;
  const classes = out0.classes.filter((c) => c.property);
  const contract = new Map(core.contractsFor(out0.classes)[2]);
  const takes = [...SUPPLIED, ...classes.map((c) => c.property)];
  const bad = Object.keys(supplied).filter((k) => !takes.includes(k) && supplied[k] !== undefined);
  if (bad.length) throw usage(`${it.id}: ${bad.join(', ')} isn't supplied to migrate.`, `It takes: ${takes.join(', ')}.`);
  const out = {};
  for (const k of SUPPLIED) if (k !== 'step' && supplied[k] !== undefined && supplied[k] !== null) out[k] = W.checkValue(k, contract.get(k), supplied[k]);
  // New words keep the contract's length, which the core only warns about on a record that has them.
  for (const k of Object.keys(out)) { const m = (contract.get(k) || {}).maxWords; const n = typeof out[k] === 'string' ? out[k].trim().split(/\s+/).length : 0; if (m && n > m) throw usage(`${it.id}: ${k} is ${n} words, and at most ${m}.`, `Write ${k} shorter.`); }
  for (const k of ['people', 'agents', 'estimated', 'systems']) out[k] = [...new Set((out[k] || []).map((x) => x.trim()).filter(Boolean))];
  listed('systems', out.systems, [], lists);
  // Each class by its own property, held to its file; a required one is asked for.
  out.classes = {};
  for (const c of classes) { const v = checkClass(c, supplied[c.property]); out.classes[c.property] = v; }
  const notClass = out.estimated.filter((x) => !classes.some((c) => c.property === x));
  if (notClass.length) throw usage(`${it.id}: estimated names ${notClass.join(', ')}, which no class is.`, `Classes: ${classes.map((c) => c.property).join(', ')}.`);
  const step = supplied.step === undefined || supplied.step === null ? {} : supplied.step;
  if (typeof step !== 'object' || Array.isArray(step)) throw usage(`${it.id}: step is an object.`, 'Write {"what": "…", "who": ["Dom"]}.');
  const badStep = Object.keys(step).filter((k) => !['what', 'who'].includes(k));
  if (badStep.length) throw usage(`${it.id}: step takes what and who, not ${badStep.join(', ')}.`, 'The state comes from the old status.');
  out.step = { what: step.what === undefined ? '' : String(step.what), who: step.who === undefined ? [] : [].concat(step.who).map((x) => String(x).trim()).filter(Boolean) };
  return out;
}

/* ── The plan ── */

/*
 * plan({ it, core, out, fm, fmText, body, date, line, supplied, contextTo, hooks, vault }) → { fm, body, accounting,
 * teamFacingDropped }. `line(text)` makes the History entry the writer stamps.
 */
function plan({ it, core, out, fm, fmText, body, date, line, supplied, contextTo, hooks = {}, vault, content, kept, stamp }) {
  if (!core.v2) S2.need(it, core, 'migrate');
  if (it.raw.schema !== 1) throw refused(`${it.id} is already on schema 2.`);
  const l = it.raw.legacy;
  const you = core.YOU;
  const shut = S2.CLOSED.has(it.status);
  if (l.kind === 'practice') throw refused(`${it.id} is a practice, and practices leave the set: none moves to schema 2.`);
  const want = (k) => refused(`${it.id} needs ${k} supplied: schema 1 doesn't say it.`);
  const tags = out.lists && out.lists.tags;
  if (!tags || !tags.classes || !tags.classes.found) throw refused("TAGS.md isn't read as classes (type: open-item-classes), so no record can be held to them.", 'Nothing was written. Work Journal keeps it beside the records.');
  const g = suppliedOf(it, core, supplied, out);

  // Its properties as they stand: each one's own text, and nothing between them.
  const spans = W.spansOf(fmText);
  if (!spans) throw refused(`${it.id}'s properties don't parse as one block.`);
  const textOf = new Map(spans.map((s) => [s.key, fmText.slice(s.start, s.end)]));
  let rest = fmText;
  for (const s of spans.slice().sort((a, b) => b.start - a.start)) rest = rest.slice(0, s.start) + rest.slice(s.end);
  if (rest.trim()) throw refused(`${it.id}'s properties hold a comment, or text that is no property.`, 'Nothing was written. Work Journal moves it by hand first.');
  const contract1 = new Set(core.CONTRACTS[1].map(([k]) => k));
  const strange = Object.keys(fm).filter((k) => !contract1.has(k) && k !== 'cssclasses' && !(fm[k] === null || fm[k] === '' || (Array.isArray(fm[k]) && !fm[k].length)));
  if (strange.length) throw refused(`${it.id} has ${strange.length === 1 ? 'a property' : 'properties'} schema 1 doesn't: ${strange.join(', ')}.`, 'Nothing was written. Work Journal says where it goes.');

  const accounting = [];
  const went = (from, to) => accounting.push({ from, to });
  for (const k of SAME) if (fm[k] !== null && fm[k] !== undefined && fm[k] !== '') went(k, k);
  // Its own classes are kept beside the record's.
  const css = [].concat(fm.cssclasses === undefined || fm.cssclasses === null ? [] : fm.cssclasses).map((x) => String(x).trim()).filter((x) => x && x !== CLASS);
  if (css.length) went('cssclasses', 'cssclasses');

  // Kind, workstream, priority and horizon.
  let kind = l.kind;
  if (kind === 'deliverable') { if (!['project', 'task'].includes(g.kind)) { if (g.kind === undefined) throw want('kind (project or task)'); throw usage(`${it.id}: kind is project or task for a deliverable, not "${g.kind}".`, 'Write "kind": "task".'); } kind = g.kind; } else if (g.kind !== undefined && g.kind !== kind) throw usage(`${it.id}: its kind is ${kind}, and stays.`, 'Leave kind out.');
  went('kind', 'kind');
  for (const k of ['workstream', 'role', 'one_line']) if (!g[k]) throw want(k);
  went('group', 'workstream');
  // When it's worked on is now unless he said otherwise (Work Journal, 2026-11-25): long-term says how long it takes, so
  // neither is worked out from the other.
  const horizon = g.horizon || 'now';
  // Urgency replaces priority; where the old word isn't the new one, the old one is kept in words.
  const urgency = g.classes.urgency;
  const was = l.priority;
  went('priority', urgency === was ? 'urgency' : 'urgency, History');

  // Who it is with.
  const both = g.people.filter((x) => g.agents.includes(x));
  if (both.length) throw usage(`${it.id}: ${both.join(', ')} is in both people and agents.`, 'Put each name in one.');
  const owners = [...new Set(l.owner.split(',').map((x) => x.trim()).filter(Boolean))];
  // An owner that's a concept is placed by the concept, once it's supplied: an idea is never made a person.
  const ideas = owners.filter((n) => !g.people.includes(n) && !g.agents.includes(n) && S2.conceptIn(out.classes, n));
  const notSaid = ideas.filter((n) => !(g.classes.concepts || []).includes(S2.conceptIn(out.classes, n).id));
  if (notSaid.length) throw refused(`${it.id}'s owner ${notSaid.join(', ')} is a concept.`, `Nothing was written. Supply it in concepts (${notSaid.map((n) => S2.conceptIn(out.classes, n).id).join(', ')}).`);
  const unplaced = owners.filter((n) => n !== you && !ideas.includes(n) && !g.people.includes(n) && !g.agents.includes(n));
  if (unplaced.length) throw refused(`${it.id}'s owner ${unplaced.join(', ')} is in neither people nor agents.`, 'Nothing was written. Supply each name in people or agents.');
  if (owners.length) went('owner', ideas.length ? 'people, agents, concepts' : 'people, agents');

  // A rewritten record's own content, when its file has an entry: its steps, words and evidence come from there.
  if (content && (g.step.what || g.step.who.length)) throw usage(`${it.id} has a content entry, so its steps come from there.`, 'Leave step out.');
  const c = content ? contentOf(content, { id: it.id, core, date, vault, people: g.people, agents: g.agents, classes: out.classes, items: out.items, stands: S2.stands,
    quoteIt: ({ kind, ref, words, who }) => S2.quote({ it: { id: it.id, raw: null }, core, date, flags: { quote: words, who: [who], [kind]: ref }, stands: hooks.quoteStands, placeOf: hooks.placeOf, teamFacing: false }) }) : null;

  // Its step: the old next and needs, at the state the old status says.
  const steps = c ? c.steps : [];
  const gone = [];
  if (!c && l.next && g.step.what && g.step.what.trim() !== l.next) throw usage(`${it.id}: it has a next, and the step supplied has other words.`, 'Leave step.what out, so next becomes the step.');
  const what = l.next || g.step.what;
  if (!c && !what && !shut) throw want('step.what (it has no next)');
  if (c) { /* below, once the steps have said what they give */ } else if (what) {
    // A concept it needs is nobody: who is asked for, and the old word goes to History.
    const idea = !!l.needs && l.needs !== you && !!S2.conceptIn(out.classes, l.needs);
    const needs = idea ? [] : l.needs === you ? [you] : l.needs && l.needs !== 'in hand' ? [l.needs] : [];
    if (idea && !g.step.who.length) throw want(`step.who (it needs ${l.needs}, which is a concept)`);
    S2.noConcept(out.classes, g.step.who);
    const who = needs.length ? needs : g.step.who.length ? g.step.who : owners.filter((n) => !ideas.includes(n));
    if (needs.length && g.step.who.length && g.step.who.join() !== needs.join()) throw usage(`${it.id}: needs says who, and the step supplied says another.`, 'Leave step.who out.');
    if (!who.length) throw want("step.who (it's in hand, with no owner)");
    const state = shut ? it.status : it.status === 'not-started' ? 'todo' : 'doing';
    steps.push({ id: 's1', state, who, to: [], what, after: [], by: '', moved: '', extra: [] });
    if (l.next) went('next', 'steps.s1.what');
    if (l.needs) went('needs', idea ? 'History' : l.needs === 'in hand' ? 'steps.s1.who (the owner, in hand)' : 'steps.s1.who');
    if (idea) gone.push(`  - needs was: ${l.needs}`);
  } else if (l.needs) went('needs', 'status (nothing waits on a closed record)');
  if (!c) went('status', steps.length && !shut ? 'steps.s1.state, status' : 'status');

  // Its sources and its Links.
  const items = new Set(out.items.map((x) => x.path));
  const { got, place } = placer({ it, core, resolve: out.resolveLink, items, vault });
  for (const s of l.sources) went('sources', place(s, 'source'));
  if (c) { for (const k of ['transcripts', 'slack']) for (const r of c.sources[k]) if (!got[k].includes(r)) got[k].push(r); for (const u of c.links) if (!got.links.includes(u)) got.links.push(u); }
  const parts = partsOf(body, it.id, !!c);
  if (c) { parts.what = c.what; parts.context = []; }
  for (const row of parts.links) {
    if (blank(row)) continue;
    const m = /^ {0,3}[-*+]\s+(.+?)\s*$/.exec(row);
    if (!m) throw refused(`${it.id}'s Links has a line that isn't a link in a bullet.`, 'Nothing was written. Work Journal moves it by hand first.');
    went('Links', place(m[1], 'Links entry'));
  }
  const related = [...it.raw.related, ...got.related.filter((r) => !it.raw.related.some((x) => x.replace(/\|.*\]\]$/, ']]') === r))];

  // Team-facing: only with a source known to be shared, and none private or unknown.
  const classOf = typeof hooks.classOf === 'function' ? (ref) => { try { return hooks.classOf(ref); } catch (e) { return null; } } : () => null;
  const classes = [...got.transcripts, ...got.slack, ...(c ? c.sources.entries : [])].map(classOf);
  const drop = it.teamFacing && ((c && c.quotes > 0) || !(classes.length && classes.every((x) => x === 'shared')));

  // What History says of the move.
  const said = ['Moved to schema 2.'];
  const nested = [];
  const ctx = parts.context.join('\n');
  if (ctx) {
    if (typeof hooks.isBoilerplate === 'function' && hooks.isBoilerplate(ctx) === true) { said.push('Context held only the sentence every record was made with, and is dropped.'); went('Context', 'dropped (boilerplate, whole)'); } else {
      if (contextTo !== 'history') throw refused(`${it.id} has a Context, and schema 2 has none.`, 'Nothing was written. Give --context-to history to move it word for word.');
      nested.push(...contextLines(parts.context, it.id));
      went('Context', 'History');
    }
  }
  if (got.labels.length) { for (const x of got.labels) nested.push(`  - link: ${x}`); went('link labels', 'History'); }
  // What the old record said that its steps now say otherwise, and what has no place of its own.
  const raw2 = Object.assign({}, it.raw, { schema: 2, status: it.status, legacy: null, steps: [], horizon, transcripts: got.transcripts, slack: got.slack, entries: c ? c.sources.entries : [], people: g.people, agents: g.agents, tags: [], estimated: new Set(), stored: {}, systems: g.systems });
  const given = S2.given(raw2, steps, core, date);
  if (c) {
    const was = [];
    if (l.next && !steps.some((s) => s.what.trim() === l.next)) was.push(`  - next was: ${l.next}`);
    if (l.next) went('next', steps.some((s) => s.what.trim() === l.next) ? 'steps' : 'History');
    const held = !l.needs || l.needs === 'in hand' || shut || given.waiting.includes(l.needs);
    if (!held) was.push(`  - needs was: ${l.needs}`);
    if (l.needs) went('needs', held ? 'steps (who)' : 'History');
    if (!shut && given.status !== it.status) was.push(`  - status was ${it.status}; its steps give ${given.status}`);
    went('status', 'steps, status');
    nested.unshift(...was, ...c.notes);
    went('body between the title and the Log', 'the content file');
  }
  nested.unshift(...gone);
  if (urgency !== was) nested.unshift(`  - priority was ${was}`);
  if (drop) said.push("team_facing was true and is now false: its sources aren't all known to be shared.");
  if (ctx && nested.length && contextTo === 'history' && !got.labels.length) said.push('Context, as it was:');
  const entry = [line(said.join(' ')), ...nested];
  for (const x of entry) { const why = W.lineWhy(x.trim().replace(/^[-*+]\s+/, '')); if (why) throw refused(`${it.id}: a line for its History ${why}.`); }

  // The new properties, in schema 2's order: the unchanged ones by their own text, the rest by the writer's.
  const values = {
    schema: 2, cssclasses: [CLASS, ...css], one_line: g.one_line, workstream: g.workstream, systems: g.systems, parent: g.parent, kind, role: g.role, horizon,
    estimated: g.estimated, ...g.classes, status: shut ? it.status : given.status, waiting_on: shut ? [] : given.waiting, people: g.people, agents: g.agents,
    steps: S2.stepsLines(steps, core, it.id), transcripts: got.transcripts, slack: got.slack, entries: c ? c.sources.entries : [], records: c ? c.records : [], links: got.links, updated: date, changed: stamp,
  };
  const block = core.contractsFor(out.classes)[2].map(([k, spec]) => {
    if (k === 'team_facing' && drop) return W.emitKey(k, spec, false).join('\n');
    if (k === 'related' && got.related.length) return W.emitKey(k, spec, related).join('\n');
    if (SAME.includes(k) && textOf.has(k)) return textOf.get(k);
    return W.emitKey(k, spec, values[k]).join('\n');
  }).join('\n');

  // The new body, and its proof: the kept sections read back exactly as they were.
  const H = S2.HEADINGS;
  const steps0 = renderSteps(steps, { you });
  const made = ['', parts.title === null ? `# ${W.mdText(it.title)}` : parts.title, ...(c && c.lead ? ['', ...c.lead] : []), '', H.what, ...(parts.what.length ? ['', ...parts.what] : []), '', H.steps, '', ...steps0, '', H.evidence, ...(c && c.evidence.length ? ['', ...c.evidence] : []), '', H.history, '', ...entry, ...parts.log, '', H.folded, ...(c && c.folded.length ? ['', ...c.folded] : []), ''].join('\n');
  for (const x of steps0) { const why = W.lineWhy(x); if (why) throw refused(`${it.id}: a step's line ${why}.`); }
  const back = readBack(made);
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  if (!back || !same(back[H.what], parts.what) || !same(back[H.history].slice(entry.length), parts.log) || !same(back[H.history].slice(0, entry.length), entry) || !same(back[H.evidence], c ? c.evidence : []) || !same(back[H.folded], c ? c.folded : []) || !same(Object.keys(back), S2.SECTION_ORDER)) throw new F.CliError('internal', `${it.id}'s body wouldn't read back as it was.`, 'Nothing was written. Tell the Obsidian Dashboard CLI Developer.', F.EXIT.internal);
  if (parts.log.length) went('Log', 'History');
  if (parts.what.length && !c) went('What it is', 'What it is');
  if (parts.title !== null) went('title heading', 'title heading');
  if (kept) went('Your feedback', 'Your feedback');
  // Every schema 1 property with a value is accounted for.
  const left = Object.keys(fm).filter((k) => contract1.has(k) && !['type', 'schema', 'updated'].includes(k) && !(fm[k] === null || fm[k] === '' || (Array.isArray(fm[k]) && !fm[k].length)) && !accounting.some((a) => a.from === k));
  if (left.length) throw refused(`${it.id}: ${left.join(', ')} would have no place in schema 2.`);
  return { fm: block, body: made, accounting, teamFacingDropped: drop };
}

// A schema 2 body's sections, each trimmed, in the order they stand; null when a region is left open.
function readBack(body) {
  const { OUTSIDE, isOutside, regionsAfter } = W.regions;
  const out = {};
  let here = null;
  let st = OUTSIDE;
  for (const l of body.split('\n')) {
    if (isOutside(st) && /^ {0,3}##(\s|$)/.test(l)) { here = l.trim(); out[here] = []; } else if (here) out[here].push(l);
    st = regionsAfter(l, st);
  }
  if (!isOutside(st)) return null;
  for (const k of Object.keys(out)) out[k] = trim(out[k]);
  return out;
}

module.exports = { plan, listed };
