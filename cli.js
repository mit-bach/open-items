'use strict';
/*
 * open-items: his open items, as his Open Items dashboard shows them, for his agents. Read-only:
 * it has no write verb at all (Work Journal's writer stays in its own unit). It runs the vault's
 * own Open Items main.js, the file his screen runs, so his screen and his agents give one answer.
 * Summary first: every list is bounded, whole records come from `item get`, and an answer that
 * would outgrow what an agent's tool shows inline is cut by steps, the urgent last, and says so.
 * It reads properties, never a note's body. Built on the shared frame (../_data-layer/frame.js).
 */

const path = require('path');
const reader = require('../_data-layer/reader.js');
const F = require('../_data-layer/frame.js');
const K = require('./classes.js');
const { adapt, fromText, aliasesOf, NO_STREAM, rowMore, wholeMore, namesOf, waitsOn } = require('./shape.js');
const PR = require('./prompt-ref.js');

const VERSION = '0.4.0';
const MAIN = path.join(__dirname, 'main.js');
const ITEM_FILE = reader.loadCore(MAIN).ITEM_FILE;
// His EOD posts, read for their properties only, for when the last one went out (since-eod): the core's own rule.
const IS_EOD = (() => { const f = reader.loadCore(MAIN).isEodFile; return typeof f === 'function' ? f : () => false; })();
// His screen's views as this release's own core has them, for the help: the vault's core still decides what --view takes.
const OWN_VIEWS = (() => { try { return (reader.loadCore(MAIN).VIEWS || []).map((v) => v.id); } catch (e) { return []; } })();
// homeOf: whether a vault holds this set's records (an open-items folder with an OI- record), for a caller outside any vault.
const holds = (root, dirs, re) => dirs.some((d) => { try { return require('fs').readdirSync(path.join(root, d)).some((n) => re.test(n)); } catch (e) { return false; } });
const SET = { plugin: 'open-items', name: 'Open Items', main: MAIN, api: ['read', 'screenOrder', 'stateLabel', 'CONTRACT', 'RULES', 'SCHEMA'], adapt: adaptGraph, fromText, read: 'read', candidate: (rel) => ITEM_FILE.test(rel) || IS_EOD(rel),
  homeOf: (root) => holds(root, ['open-items'], /^OI-\d+.*\.md$/) };
const DATA_OWNER = 'Work Journal';
const { CliError, usage, expect, EXIT, BUDGET, prune, urgentFirst, iso } = F;

// Today's kinds and schema 2's; a list is checked against the core's own.
const KINDS = ['deliverable', 'project', 'task', 'ask', 'owed', 'practice'];
const PRIORITIES = ['high', 'medium', 'low', 'long-term'];
const STATUSES = ['not-started', 'in-progress', 'waiting', 'done', 'dropped'];
const CLOSED = new Set(['done', 'dropped']);

const STATES = {
  overdue: 'open, and past its due date',
  'on-him': "open, and needs is Dom (schema 2: a step that can start is his): it's his to move (board's on_him lists them; his screen's Needs You is wider: overdue, due soon, asks and high on him, silent)",
  "can't tell": "its file breaks its schema, so its state can't be told (problem list says why; item get shows the file)",
  stalled: 'schema 2: in progress, and no step has moved for 7 days or more (said beside who it waits on)',
  scheduled: 'schema 2: what is next is a step set for a later day',
  tabled: 'schema 2: put aside (horizon: tabled)',
  waiting: 'waiting: needs (schema 2: waiting_on) names who it waits on',
  moving: 'in progress, someone has it in hand',
  idle: 'not started',
  done: 'closed: finished',
  dropped: 'closed: not done',
};
const COUNTS = {
  all: 'every record read', open: 'not done or dropped', high: 'open and high', overdue: 'open and past due',
  you: "open and on him (needs: Dom; schema 2: his screen's On me now, so never tabled or put off to later)", waiting: 'open and waiting on someone', owed: 'open, owed to him',
  silent: "open, and updated 14 or more days ago", done: 'done', done_this_week: 'done in the last seven days', team_facing: 'open and team-facing',
  stalled: 'schema 2: in progress, not tabled, and no step moved for 7 days or more', unmigrated: 'open and still on schema 1',
};

/* ── What an item looks like to an agent ── */

const today = (ctx) => ctx.data.today;
const dayMs = 86400000;
const idCount = (ctx) => {
  if (ctx.idCount) return ctx.idCount;
  const m = new Map();
  for (const it of ctx.items) m.set(it.id, (m.get(it.id) || 0) + 1);
  ctx.idCount = m;
  return m;
};
const keyOf = (it, ctx) => (idCount(ctx).get(it.id) > 1 ? it.path : it.id);
const brokenOf = (it, ctx) => (ctx.problemsByPath.get(it.path) || []).filter((p) => p.level === 'error');
const isOpen = (it) => !CLOSED.has(it.status);
const dueIn = (it, ctx) => (it.due === null ? null : Math.round((it.due - today(ctx)) / dayMs));
const isOverdue = (it, ctx) => isOpen(it) && it.due !== null && it.due < today(ctx);
// Urgent, for what stays when a list is cut: overdue, on him, high, or can't tell.
const urgent = (ctx) => (x) => !!(x.overdue || (x.on_him === undefined ? x.needs === 'Dom' : x.on_him) || x.priority === 'high' || x.can_tell === false);
// On him, by the core that answers (schema 2: his screen's On me now).
const onHim = (it, ctx) => (ctx.core.onHim ? ctx.core.onHim(it) : isOpen(it) && it.needs === 'Dom');

function itemLine(it, ctx) {
  const s = ctx.core.stateLabel(it, today(ctx));
  expect(s && typeof s.label === 'string', 'stateLabel');
  const problems = brokenOf(it, ctx);
  return {
    ref: keyOf(it, ctx), id: it.id, title: it.title, group: it.group || null, kind: it.kind, priority: it.priority,
    status: it.rawStatus || it.status, needs: it.needs || null, next: it.next || null, owner: it.owner || null,
    due: iso(it.due), due_in: dueIn(it, ctx), overdue: isOverdue(it, ctx),
    // A file that breaks the schema can't be told: never a confident state. His screen's words stay in screen_state.
    state: problems.length ? `can't tell: its file breaks the schema (${[...new Set(problems.map((p) => (p.key ? p.key + ': ' : '') + p.rule))].join(', ')})` : s.label, screen_state: s.label, tone: s.tone || null,
    team_facing: it.teamFacing, can_tell: problems.length === 0, abs_path: ctx.diskPath(it.path) || path.join(ctx.where.root, it.path),
    // How urgent and how easy, on either schema, when the core says them.
    ...scalesOf(it),
    // Whether his words wait for Work Journal on it: on a core that reads it, true, false, or null (no such section).
    ...(it.raw && 'feedback' in it.raw ? { feedback: it.raw.feedback } : {}),
    // Work Journal's rank on a moved record, where the core reads it: a whole number, or null.
    ...(it.raw && it.raw.schema === 2 && 'score' in it.raw ? { score: it.raw.score === undefined ? null : it.raw.score } : {}),
    // Schema 2's own, after today's names; nothing for a record not migrated.
    ...rowMore(it, ctx.core.onHim),
  };
}

// A core that reads the scales says them on every item; one a record doesn't say is null (can't tell), never a word nobody wrote.
const scalesOf = (it) => (it.raw && 'urgency' in it.raw ? { urgency: typeof it.raw.urgency === 'string' ? it.raw.urgency : null, difficulty: Number.isInteger(it.raw.difficulty) ? it.raw.difficulty : null } : null);
// A class's values on an item, as the core says them.
const valuesIn = (ctx, it, id) => ctx.core.v2.classOf(it.raw, id).map(String);
const classesOf = (ctx) => { if (!ctx.core.v2 || !Array.isArray(ctx.data.classes) || typeof ctx.core.v2.classOf !== 'function') ctxNeedRule(ctx, 'classes', 'the classes an item is tagged by'); return ctx.data.classes; };
// What may be counted from outside the data's root: the scales and what's worked out from the contract. Fixed here, on
// HYPHENATE's terms: every other class names what its data holds, whatever its file says of it.
const COUNTABLE = new Set(['urgency', 'difficulty', 'scope', 'type', 'state']);
const namesContent = (texts) => [].concat(texts).some((t) => !COUNTABLE.has(String(t).replace(/^-/, '').split('=')[0].trim()));

// Related links resolved as Obsidian resolves them (the reader's resolveLink: path, case, ambiguity), then
// named as the item that file is. A link to a note that isn't an item names no item.
function relatedOut(it, ctx) {
  const byPath = new Map(ctx.items.map((x) => [x.path, x]));
  return it.related.map((link) => {
    const target = String(link).replace(/^!?\[\[|\]\]$/g, '').split('|')[0].split('#')[0].trim();
    const hit = target && ctx.resolveLink ? ctx.resolveLink(target, it.path) : null;
    if (!hit) return { link, ref: null, found: false };
    const x = byPath.get(hit.path);
    if (!x) return prune({ link, ref: null, found: true, not_item: true, path: hit.path, ambiguous: hit.ambiguous }, ['ref']);
    return prune({ link, ref: keyOf(x, ctx), title: x.title, status: x.status, ambiguous: hit.ambiguous });
  });
}

// Earlier graph cores exposed the parser before read() returned the effective kinds.
function adaptGraph(core) {
  const adapted = adapt(core);
  if (!core.readLinkKinds) return adapted;
  return { ...adapted, read(input) {
    const out = adapted.read(input);
    out.data.linkKinds = out.v2out.linkKinds ?? core.readLinkKinds(
      input.files, new Set(out.classes.map((c) => c.property).filter(Boolean)),
    ).kinds;
    return out;
  } };
}

function graphRef(ctx, raw) {
  const it = ctx.data.of.get(raw.path);
  return { ref: keyOf(it, ctx), title: it.title, status: it.status };
}

function graphLinks(ctx, raw) {
  const core = ctx.core;
  const rows = core.linksOf(raw).map(({ kind, label, dir, item }) => ({ kind, label, dir, ...graphRef(ctx, item) }));
  const props = ctx.propsOf(raw.path) || {};
  const unknown = new Set(raw.unlisted || []);
  const kinds = new Map(ctx.data.linkKinds.map((k) => [k.property, k.label]));
  for (const [kind, values] of Object.entries({ related: raw.related, ...raw.linkRaw,
    ...Object.fromEntries([...unknown].map((key) => [key, [].concat(props[key] || [])])) })) {
    for (const link of values) {
      const target = typeof link === 'string' && core.DataCore.WIKILINK.test(link.trim()) && core.DataCore.linkTarget(link);
      const hit = !unknown.has(kind) && target && ctx.resolveLink(target, raw.path);
      const item = hit && ctx.data.of.get(hit.path);
      if (item && (item.raw !== raw || raw.schema === 1)) continue;
      rows.push({ kind, label: kinds.get(kind) || kind, dir: 'out', link,
        ref: item ? keyOf(item, ctx) : null, title: item ? item.title : null, status: item ? item.status : null,
        why: unknown.has(kind) ? 'link-kind' : item ? 'link-self' : 'unresolved' });
    }
  }
  return rows;
}

// Outside the owning root a graph can be counted by ID. A title lookup or
// findItem's candidate paths would reveal content even if its rows were hidden.
function graphItem(ctx, ref, env) {
  if (ctx.scope.content) return findItem(ctx, ref, env);
  if (!/^OI-\d+$/i.test(ref)) F_ENV.needContent(ctx, 'Looking up a graph by title or path');
  try {
    if (ctx.items.some((x) => x.id.toUpperCase() === ref.toUpperCase())) return findItem(ctx, ref, env);
  }
  catch (e) { if (!(e instanceof CliError)) throw e; }
  throw new CliError('not_found', 'No unique item with that ID.', 'Ask Work Journal to check the ID.', EXIT.not_found);
}

function graphQuery(ctx, verb, ref, flags, env) {
  ctxNeedRule(ctx, 'graph', 'nested operations and typed links');
  const raw = graphItem(ctx, ref, env).raw;
  const chain = ctx.core.chainOf(raw);
  let rows;
  if (verb === 'links') rows = graphLinks(ctx, raw);
  else {
    const items = verb === 'chain' ? chain.items : flags.deep ? ctx.core.descendantsOf(raw) : ctx.core.childrenOf(raw);
    rows = items.map((item) => ({
      ...graphRef(ctx, item), depth: ctx.core.depthOf(item),
      ...(verb === 'children' ? { parent: graphRef(ctx, item.parentRef || item.parentItem).ref } : {}),
    }));
  }
  const by_status = {};
  for (const row of rows) if (row.status !== null) by_status[row.status] = (by_status[row.status] || 0) + 1;
  const counts = { total: rows.length, by_status };
  if (!ctx.scope.content) return F_ENV.envelope(ctx, counts);
  const detail = verb === 'links' ? {} : { depth: chain.depth, loop: chain.loop, why: chain.why };
  return F_ENV.page(rows, { from: F_ENV.fromOf(flags), limit: pageLimit(flags), env,
    render: (items, pg) => F_ENV.envelope(ctx, { ...counts, ...detail, items, ...pg }) }).out;
}

function itemWhole(it, ctx) {
  const line = itemLine(it, ctx);
  const silentDays = it.updated === null ? null : Math.round((today(ctx) - it.updated) / dayMs);
  const chain = ctx.core.chainOf && ctx.core.chainOf(it.raw);
  return Object.assign(line, {
    ...(chain ? { chain: chain.items.map((p) => graphRef(ctx, p).ref), depth: chain.depth, children: ctx.core.childrenOf(it.raw).length,
      graph: { links: graphLinks(ctx, it.raw), why: chain.why, loop: chain.loop } } : {}),
    path: it.path, linear: it.linear, from: it.from || null, sources: it.raw && it.raw.schema === 2 && Array.isArray(it.raw.prompts) ? [...it.sources, ...it.raw.prompts.map(promptFor(ctx))] : it.sources, routes: it.routes, related: relatedOut(it, ctx),
    created: iso(it.created), updated: iso(it.updated), closed: iso(it.closed), his_word: it.hisWord || null,
    ...(it.raw && it.raw.schema === 2 && 'scoreWhy' in it.raw ? { score_why: it.raw.scoreWhy || null } : {}),
    days_since_update: silentDays,
    // Not migrated is the migration's to count (schema says it), never a problem of the record.
    problems: F_ENV.problemsOf(ctx, it.path).filter((p) => p.rule !== 'schema-old'),
  }, wholeMore(it, ctx.core, { iso, find: (raw) => ctx.data.of.get(raw.path), ref: (x) => keyOf(x, ctx), classes: ctx.data.classes, prompt: promptFor(ctx) }));
}
// A prompt ref as this caller may see it: whole only from its own root (prompt-ref.js shown).
const promptFor = (ctx) => (x) => PR.shown(x, ctx.scope ? ctx.scope.caller : null);

/* ── Finding items ── */

function findItem(ctx, ref, env) {
  if (!ref) throw usage('item get needs an item.', 'Write item get OI-0123, a path, or its exact title.');
  const items = ctx.items;
  const pick = (hits, what) => {
    if (hits.length > 1) throw new CliError('ambiguous', `${hits.length} items match ${what}.`, 'Name one by its path: ' + hits.map((x) => x.path).join(', '), EXIT.not_found, { candidates: hits.map((x) => x.path) });
    return hits[0] || null;
  };
  let hit = null;
  if (/^OI-\d+$/i.test(ref)) {
    const id = ref.toUpperCase();
    const hits = items.filter((x) => x.id.toUpperCase() === id);
    // A record file named for this id that the core couldn't read as an item (unreadable, or not an item) is a
    // second claimant: never answer as if the one we read is the whole truth.
    const claimants = (ctx.rels || []).filter((r) => ITEM_FILE.test(r) && new RegExp(`^${id}(-|\\.md$)`, 'i').test(r.split('/').pop()) && !hits.some((x) => x.path === r));
    if (!hits.length && claimants.length) throw new CliError('not_found', `${id}'s ${claimants.length === 1 ? 'file' : 'files'} can't be read as an item: ${claimants.join(', ')}.`, 'open-items problem list says what is wrong with it; Work Journal fixes it.', EXIT.not_found, { candidates: claimants, owner: DATA_OWNER });
    if (hits.length && claimants.length) throw new CliError('ambiguous', `${hits.length + claimants.length} files claim ${id}; ${claimants.length === 1 ? 'one' : 'some'} can't be read as an item.`, 'open-items problem list names what is wrong with each; Work Journal keeps one. Paths: ' + hits.map((x) => x.path).concat(claimants).join(', '), EXIT.not_found, { candidates: hits.map((x) => x.path).concat(claimants) });
    hit = pick(hits, ref);
  }
  if (!hit && (ref.includes('/') || ref.endsWith('.md'))) {
    const abs = path.resolve(env.cwd || '/', ref);
    const top = path.resolve(ctx.where.root);
    const rel = abs.startsWith(top + path.sep) ? reader.obsidianPath(abs.slice(top.length + 1)) : null;
    const given = reader.obsidianPath(ref);
    hit = pick(items.filter((x) => x.path === given || x.path === rel || ctx.diskPath(x.path) === abs), ref);
  }
  if (!hit) hit = pick(items.filter((x) => x.title === ref.trim()), `the title "${ref}"`) || pick(items.filter((x) => x.title.toLowerCase() === ref.trim().toLowerCase()), `the title "${ref}"`);
  if (hit) return hit;
  const words = ref.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 2);
  const near = words.length ? items.filter((x) => words.every((w) => x.title.toLowerCase().includes(w))).slice(0, 5).map((x) => keyOf(x, ctx)) : [];
  throw new CliError('not_found', `No item matches ${ref}.`, near.length ? `Titles with those words: ${near.join(', ')}. Pass one as item get <id>.` : 'An item is named by its id (OI-0123), its path, or its exact title. Find one with: open-items item list --match "<words>"',
    EXIT.not_found, near.length ? { candidates: near } : undefined);
}

const ownerParts = (o) => String(o || '').split(',').map((x) => x.trim().toLowerCase()).filter(Boolean);
// Whose a card is (Work Journal's yes, 2026-11-26). On schema 2 his are the cards his role is doing or driving, whatever the
// steps say now (what waits on him is --view me); anyone else's, where a step's who names them: an open one on an open card,
// any on a closed one. A closed card still on schema 1, by its owner string. Answers why, or null.
const HIS_ROLES = ['doing', 'driving'];
function ownedBy(x, want) {
  const r = x.raw;
  if (!r || r.schema !== 2) return String(x.owner || '').trim().toLowerCase() === want || ownerParts(x.owner).includes(want) ? 'owner' : null;
  if (want === 'dom' || want === 'you') return HIS_ROLES.includes(r.role) ? 'role' : null;
  const shut = CLOSED.has(r.status);
  return (r.steps || []).some((s) => (shut || !CLOSED.has(s.state)) && s.who.some((n) => String(n).trim().toLowerCase() === want)) ? 'step' : null;
}
// seen: what this list can't tell, by path, with why (a record on the other schema), for the answer to say.
function selectItems(ctx, flags, seen = new Map()) {
  let list = ctx.items.slice();
  // --top is Featured's cutoff (how many of the top by score), and only Featured's.
  if (flags.top !== undefined && flags.view !== 'featured') throw usage('--top is the cutoff of --view featured.', 'Write item list --view featured --top 24.');
  if (flags.top !== undefined && !/^[1-9]\d*$/.test(String(flags.top))) throw usage(`--top is a whole number from 1, not "${flags.top}".`, 'Write --top 24.');
  const t = today(ctx);
  if (flags.filter !== undefined) {
    const f = (ctx.core.FILTERS || []).find((x) => x[0] === flags.filter);
    if (!ctx.core.FILTERS) ctxNeedRule(ctx, 'filters', 'his screen\'s filters');
    if (!f) throw usage(`No filter "${flags.filter}".`, 'Filters: ' + ctx.core.FILTERS.map((x) => x[0]).join(', ') + '.');
    list = list.filter((it) => f[2](it, t));
  } else if (!flags.status && flags.view === undefined) list = list.filter(isOpen); // open by default, as his screen opens; a view says which
  const one = (name, values) => {
    if (flags[name] === undefined) return null;
    const want = String(flags[name]).split(',').map((x) => x.trim()).filter(Boolean);
    const bad = want.filter((x) => !values.includes(x));
    if (bad.length) throw usage(`No ${name} "${bad[0]}".`, `${name}: ${values.join(', ')}.`);
    return new Set(want);
  };
  const kinds = one('kind', KINDS);
  if (kinds) {
    // A kind only one schema has: the other's deliverables (schema 1) or projects and tasks (schema 2) may be it.
    if (kinds.has('deliverable') || kinds.has('practice')) cantTell(seen, list.filter((x) => on2(x) && ['project', 'task'].includes(x.kind)), 'new', '--kind project,task');
    if (kinds.has('project') || kinds.has('task')) cantTell(seen, list.filter((x) => ctx.core.v2 && !on2(x) && x.kind === 'deliverable'), 'old', '--kind deliverable');
    list = list.filter((x) => kinds.has(x.kind));
  }
  const prios = one('priority', PRIORITIES);
  if (prios) {
    if (prios.has('long-term')) cantTell(seen, list.filter((x) => on2(x) && x.raw.horizon === 'later'), 'new', '--horizon later');
    list = list.filter((x) => prios.has(x.priority));
  }
  const stats = one('status', STATUSES); if (stats) list = list.filter((x) => stats.has(x.status));
  if (flags.group !== undefined) {
    const g = groupNamed(ctx, flags.group) || streamNamed(ctx, flags.group);
    if (!g) throw new CliError('not_found', `No group ${flags.group}.`, 'Groups: ' + ctx.data.groups.map((x) => x.id).concat(streamNames(ctx)).join(', '), EXIT.not_found);
    // A schema 1 group by its name first; a workstream only when no group has it.
    if (g.stream) list = list.filter((x) => on2(x) && (x.group || NO_STREAM) === g.id);
    else { cantTell(seen, list.filter(on2), 'new', 'workstream list'); list = list.filter((x) => inGroups(x) && x.group === g.id); }
  }
  const lower = (x) => String(x || '').trim().toLowerCase();
  const asked = (name) => { const w = lower(flags[name]); if (!w) throw usage(`--${name} wants a name.`, `Write --${name} "<name>".`); return w; };
  // Everyone it waits on counts, not only the first (needs names one).
  if (flags.needs !== undefined) { const w = lower(flags.needs); list = list.filter((x) => lower(x.needs) === w || waitsOn(x).some((n) => lower(n) === w)); }
  if (flags['waiting-on'] !== undefined) { const w = asked('waiting-on'); list = list.filter((x) => waitsOn(x).some((n) => lower(n) === w)); }
  if (flags.owner !== undefined) { const want = asked('owner'); list = list.filter((x) => ownedBy(x, want)); }
  for (const kind of ['person', 'agent']) if (flags[kind] !== undefined) { const w = asked(kind); list = list.filter((x) => namesOf(x, kind).some((n) => lower(n) === w)); }
  if (flags.schema !== undefined) {
    if (!['1', '2'].includes(String(flags.schema))) throw usage(`--schema is 1 or 2, not "${flags.schema}".`, 'Write --schema 1.');
    list = list.filter((x) => (x.raw ? x.raw.schema : 1) === Number(flags.schema));
  }
  // By class: either value within one, all of them across. A record not migrated may not say: it's left out, and said.
  if (flags.is !== undefined) for (const text of [].concat(flags.is)) {
    const ask = K.parseIs(text, classesOf(ctx));
    cantTell(seen, list.filter((x) => !on2(x) && !valuesIn(ctx, x, ask.id).length), 'old', 'item list --schema 1');
    list = list.filter((x) => { const has = valuesIn(ctx, x, ask.id); return (has.length || on2(x)) && ask.test(has); });
  }
  // Schema 2 only. A record not migrated carries none of these: it's left out, and said (not_told).
  const asks = NEW_FILTERS.filter((k) => flags[k] !== undefined);
  if (asks.length) {
    if (!ctx.core.v2) ctxNeedRule(ctx, 'schema2', `schema 2 (--${asks[0]} asks by it)`);
    const oneOf = (name, values) => { const v = String(flags[name]); if (!values.includes(v)) throw usage(`No ${name} "${v}".`, `${name}: ${values.join(', ')}.`); return v; };
    if (flags.role !== undefined) { const v = oneOf('role', ctx.core.ROLES); list = keepTold(list, seen, (r) => r.schema === 2, (r) => r.role === v); }
    if (flags.horizon !== undefined) { const v = oneOf('horizon', ctx.core.HORIZONS); list = keepTold(list, seen, (r) => r.horizon !== null || r.schema === 2, (r) => r.horizon === v); }
    if (flags.system !== undefined) { const w = asked('system'); list = keepTold(list, seen, (r) => r.schema === 2, (r) => r.systems.some((n) => lower(n) === w)); }
    if (flags.workstream !== undefined) {
      const w = streamNamed(ctx, flags.workstream);
      if (!w) throw new CliError('not_found', `No workstream ${flags.workstream}.`, 'Workstreams: ' + streamNames(ctx).join(', '), EXIT.not_found);
      list = keepTold(list, seen, (r) => r.schema === 2, (r) => (r.workstream || NO_STREAM) === w.id);
    }
    if (flags.heading !== undefined) {
      const w = asked('heading');
      const names = headingNames(ctx);
      if (!names.some((n) => lower(n) === w)) throw new CliError('not_found', `No heading ${flags.heading}.`, 'Headings: ' + names.join(', '), EXIT.not_found);
      list = keepTold(list, seen, (r) => r.schema === 2, (r) => lower(r.heading) === w);
    }
    if (flags.under !== undefined) {
      ctxNeedRule(ctx, 'graph', 'the full subtree');
      const under = new Set(ctx.core.descendantsOf(graphItem(ctx, flags.under, {}).raw));
      list = list.filter((x) => under.has(x.raw));
    }
    if (flags.parent !== undefined) {
      const p = findItem(ctx, String(flags.parent), {});
      if (ctx.core.childrenOf) {
        const direct = new Set(ctx.core.childrenOf(p.raw));
        list = list.filter((x) => direct.has(x.raw));
      } else list = list.filter((x) => x.raw.parentItem === p.raw);
    }
    // His screen's views and its search box: the core's own tests.
    if (flags.view !== undefined) { const v = oneOf('view', ctx.core.VIEWS.map((x) => x.id)); const view = ctx.core.VIEWS.find((x) => x.id === v); const f = { view: v, cutoff: flags.top === undefined ? undefined : Number(flags.top) }; list = list.filter((x) => view.test(x.raw, f)); }
    if (flags.search !== undefined) list = list.filter((x) => ctx.core.matches(x.raw, String(flags.search)));
  }
  if (flags['no-group']) { cantTell(seen, list.filter(on2), 'new', 'workstream list'); list = list.filter((x) => inGroups(x) && !x.group); }
  if (flags['team-facing']) list = list.filter((x) => x.teamFacing);
  if (flags.overdue) list = list.filter((x) => isOverdue(x, ctx));
  if (flags['due-within'] !== undefined) {
    const n = /^[0-9]+$/.test(String(flags['due-within'])) ? Number(flags['due-within']) : NaN;
    if (!Number.isInteger(n)) throw usage(`--due-within wants whole days, not "${flags['due-within']}".`, 'Write --due-within 7.');
    list = list.filter((x) => x.due !== null && dueIn(x, ctx) <= n);
  }
  if (flags.silent) {
    if (ctx.core.SILENT_DAYS === undefined) ctxNeedRule(ctx, 'silent', 'the silent rule');
    list = list.filter((x) => (ctx.core.silent ? ctx.core.silent(x, t) : isOpen(x) && x.updated !== null && Math.round((t - x.updated) / dayMs) >= ctx.core.SILENT_DAYS));
  }
  if (flags.routes !== undefined) {
    const m = String(flags.routes).replace(/^\/+|\/+$/g, '');
    list = list.filter((x) => x.routes.some((r) => r.split('#')[0] === m));
  }
  if (flags.match !== undefined) {
    const words = String(flags.match).toLowerCase().split(/\s+/).filter(Boolean);
    list = list.filter((x) => words.every((w) => x.title.toLowerCase().includes(w)));
  }
  list.sort(ctx.core.screenOrder);
  // Featured reads in its rank (Work Journal's score), unless an order is asked.
  if (flags.sort === undefined && flags.view === 'featured' && list.every((x) => x.raw && Number.isInteger(x.raw.featuredRank))) return list.sort((a, b) => a.raw.featuredRank - b.raw.featuredRank);
  if (flags.sort === undefined) return list;
  const s = K.parseSort(flags.sort, classesOf(ctx));
  return list.sort((a, b) => s.compare((x) => valuesIn(ctx, x, s.id))(a, b) || ctx.core.screenOrder(a, b));
}
let ctxNeedRule = () => {};
const NEW_FILTERS = ['role', 'horizon', 'system', 'workstream', 'heading', 'parent', 'under', 'view', 'search'];
// Keep what matches, and count the ones that can't be told (not migrated) among what was asked, once.
function keepTold(list, seen, told, want) {
  cantTell(seen, list.filter((x) => !told(x.raw)), 'old', 'item list --schema 1');
  return list.filter((x) => told(x.raw) && want(x.raw));
}
const on2 = (x) => !!x.raw && x.raw.schema === 2;
function cantTell(seen, items, which, call) { for (const x of items) if (!seen.has(x.path)) seen.set(x.path, { which, call }); }
// What a list couldn't tell, said: how many, on which schema, and the call that has them.
function cantTellText(seen, flags) {
  const asked = ['is', 'group', 'no-group', 'kind', 'priority', ...NEW_FILTERS].filter((k) => flags[k] !== undefined).map((k) => `--${k}`).join(', ');
  const part = (which, words) => {
    const hits = [...seen.values()].filter((x) => x.which === which);
    if (!hits.length) return null;
    const calls = [...new Set(hits.map((x) => x.call))].map((c) => (c.startsWith('--') ? `item list ${c}` : c));
    return `${hits.length} ${hits.length === 1 ? 'record is' : 'records are'} ${words}, so ${asked} can't tell ${hits.length === 1 ? 'it' : 'them'}: ${calls.join('; ')} ${calls.length === 1 ? 'has' : 'have'} them`;
  };
  const parts = [part('old', 'still on schema 1'), part('new', 'on schema 2, which has workstreams, not groups, and its own kinds and horizons')].filter(Boolean);
  return parts.length ? `${parts.join('. ')}.` : null;
}
const streamNames = (ctx) => [...new Set([...(ctx.data.lists ? ctx.data.lists.headings.flatMap((h) => h.workstreams.map((w) => w.name)) : []), ...ctx.items.filter((x) => x.raw && x.raw.schema === 2).map((x) => x.raw.workstream || NO_STREAM)])];
const headingNames = (ctx) => [...new Set([...(ctx.data.lists ? ctx.data.lists.headings.map((h) => h.name) : []), ...ctx.items.filter((x) => x.raw && x.raw.schema === 2 && x.raw.heading).map((x) => x.raw.heading)])];
// A workstream by its name: as written first, then in any case; two in one case are named, never the first taken.
function streamNamed(ctx, ref) {
  const r = String(ref).trim();
  const names = streamNames(ctx);
  if (names.includes(r)) return { id: r, label: r, stream: true };
  const hits = names.filter((n) => n.toLowerCase() === r.toLowerCase());
  if (hits.length > 1) throw new CliError('ambiguous', `${hits.length} workstreams answer to "${ref}".`, 'Name one exactly: ' + hits.join(', '), EXIT.not_found, { candidates: hits });
  return hits.length ? { id: hits[0], label: hits[0], stream: true } : null;
}

/* ── The board, summary first ── */

// The board within budget, by steps, least value cut first. Needs You and overdue are kept whole: they're
// the last cut, only when nothing else is left, and then counted like every cut.
//  1 lean rows; 2 each group's calm items cut; 3 groups to counts; 4 on him cut to its urgent (high,
//  overdue, can't tell); 5 on him to its count; 6 Needs You and overdue rows slimmed (each said once);
//  7, last: Needs You and overdue cut at their tails, his screen's order kept.
// Every cut is counted (*_more, truncated), and each says the call that lists the rest.
const STEPS = [
  { level: 0 }, { level: 1, lean: true }, { level: 2, lean: true, groups: 'urgent' }, { level: 3, lean: true, groups: 0 },
  { level: 4, lean: true, groups: 0, onHim: 'urgent' }, { level: 5, lean: true, groups: 0, onHim: 0 },
  { level: 6, lean: true, groups: 0, onHim: 0, slim: true },
];
const LAST = { level: 7, lean: true, groups: 0, onHim: 0, slim: true };
const q = F.shq;
// The call that lists what a board group shows (its open deliverables, or a section's kind), in pages.
const REST = { kind: 'item list --kind <kind>', none: 'item list --no-group --kind deliverable', group: 'item list --group <id> --kind deliverable' };
const REST2 = { kind: 'item list --kind <kind> --schema 1', none: REST.none, group: REST.group, workstream: 'item list --workstream <id>' };
// Over both schemas, the Asks and Owed sections hold schema 1's only (schema 2's sit in the tree).
const restsOf = (ctx) => (ctx.items.some(on2) ? REST2 : REST);
const restKey = (sec, g) => (sec.kind === 'tree' ? 'workstream' : ['ask', 'owed', 'practice'].includes(sec.kind) ? 'kind' : sec.kind === 'stray' && g.id === '(none)' ? 'none' : 'group');
function restOf(env, sec, g, ctx) {
  return F_ENV.callOf(env, restsOf(ctx)[restKey(sec, g)].replace('<kind>', sec.kind).replace('<id>', q(g.id)));
}
function boardOf(ctx, flags, env = {}) {
  const d = ctx.data;
  const c = d.counts;
  const counts = { all: c.all, open: c.open, high: c.high, overdue: c.overdue, you: c.you, waiting: c.waiting, owed: c.owed, silent: c.silent, done: c.done, done_this_week: c.doneWeek, team_facing: c.teamFacing, stalled: c.stalled, unmigrated: c.unmigrated };
  const unread = ctx.unreadable.length;
  const cantTellOpen = d.items.filter((it) => isOpen(it) && brokenOf(it, ctx).length).length;
  const headline = c.open
    ? `${c.you} on him, ${c.overdue} overdue, ${c.high} high, ${c.waiting} waiting; ${c.open} open${cantTellOpen ? ` (${cantTellOpen} of them can't be told)` : ''}${unread ? `; ${unread} record ${unread === 1 ? 'file or folder' : 'files or folders'} unread` : ''}${ctx.check.errorFiles ? `; ${ctx.check.errorFiles} that ${ctx.check.errorFiles === 1 ? 'breaks' : 'break'} the schema` : ''}`
    : (c.all ? 'Nothing open' : (unread ? 'No record could be read' : 'No open items yet'));
  // Not migrated is counted in counts.unmigrated; problem list still names each.
  const warned = new Set(ctx.check.problems.filter((p) => p.rule !== 'schema-old' && ctx.core.RULES[p.rule] && ctx.core.RULES[p.rule].level === 'warning').map((p) => p.path)).size;
  const problems = { error_files: ctx.check.errorFiles, warning_files: warned, by_rule: Object.fromEntries(Object.entries(ctx.check.byRule).filter(([k]) => k !== 'schema-old').map(([k, v]) => [k, v.files.length])) };
  if (!ctx.scope.content) return F_ENV.envelope(ctx, { headline, counts, groups: d.groups.length, problems });
  const onHimItems = d.items.filter((it) => onHim(it, ctx)).sort(ctx.core.screenOrder);
  if (flags.full) return F_ENV.envelope(ctx, { headline, counts, on_him: onHimItems.map((it) => itemLine(it, ctx)), needs_you: briefOut(ctx), sections: d.sections.map((x) => ({ name: x.name, kind: x.kind, groups: x.groups.map((g) => ({ id: g.id, label: g.label, items: g.items.map((it) => itemWhole(it, ctx)) })) })), due: d.due.map((it) => itemLine(it, ctx)), problems });
  // In a summary, can't-tell is said as cant_tell: true, so pruning never drops it.
  const lean = (x) => prune(Object.assign({}, x, { group: null, abs_path: null, kind: null, tone: null, screen_state: null, can_tell: null, cant_tell: !x.can_tell, schema: null, workstream: null, horizon: null, role: null, waiting_on: null, stalled: x.stalled === true }));
  const slim = (x) => prune({ ref: x.ref, title: x.title, priority: x.priority, state: x.state, due: x.due, owner: x.owner, cant_tell: !x.can_tell });
  const isUrgent = urgent(ctx);
  // On him, every item needs him; its urgent are the high, the overdue and those it can't tell.
  const onHimUrgent = (x) => !!(x.overdue || x.priority === 'high' || x.can_tell === false);
  // A list cut to n, the urgent kept first; n may be 'urgent' (keep only those) or a number.
  const cut = (lines, n, u = isUrgent) => (n === undefined ? lines : urgentFirst(lines, n === 'urgent' ? lines.filter(u).length : n, u));
  const onHimAll = onHimItems.map((it) => itemLine(it, ctx));
  const needsAll = briefOut(ctx);
  const overdueAll = d.items.filter((it) => isOverdue(it, ctx)).sort((a, b) => a.due - b.due).map((it) => itemLine(it, ctx));
  const build = (step, keep) => {
    const show = (x) => (step.lean ? slim(x) : lean(x));
    let cutCount = 0;
    const sections = d.sections.map((sec) => (sec.kind !== 'tree' ? sec : Object.assign({}, sec, { groups: sec.groups.filter((g) => g.items.some(isOpen)) }))).filter((sec) => sec.kind !== 'tree' || sec.groups.length).map((sec) => ({
      name: sec.name, kind: sec.kind,
      groups: sec.groups.map((g) => {
        const open = g.items.filter(isOpen);
        const lines = open.map((it) => itemLine(it, ctx));
        const shown = cut(lines, step.groups);
        cutCount += lines.length - shown.length;
        const more = lines.length - shown.length;
        return prune({ id: g.id, label: g.label, open: open.length, high: open.filter((x) => x.priority === 'high').length, overdue: open.filter((x) => isOverdue(x, ctx)).length, on_him: open.filter((x) => onHim(x, ctx)).length,
          // From step 6, one pattern (rest_pattern) stands for every group's call, but for an id the shell would split.
          items: shown.map(show), stalled: g.items.filter((x) => isOpen(x) && x.raw && x.raw.stalled === true).length, items_more: more || null, rest: more && (!step.slim || q(g.id) !== g.id) ? restOf(env, sec, g, ctx) : null,
          // His board shows a group's deliverables here; its asks, owed items and practices sit in their own sections.
          elsewhere: sec.kind === 'groups' ? ctx.items.filter((x) => x.group === g.id && isOpen(x) && x.kind !== 'deliverable' && !(x.raw && x.raw.schema === 2)).length || null : null }, ['items']);
      }),
    }));
    const onHimCut = cut(onHimAll, step.onHim, onHimUrgent);
    const needs = keep ? needsAll.slice(0, keep) : needsAll;
    const overdue = keep ? overdueAll.slice(0, keep) : overdueAll;
    cutCount += (onHimAll.length - onHimCut.length) + (needsAll.length - needs.length) + (overdueAll.length - overdue.length);
    // Slimmed, each row is said once: Needs You's words carry its title, and every overdue item is in Needs You.
    const needRow = (n) => (step.slim ? prune({ text: n.text, ref: n.ref, path: n.ref ? null : n.path, cant_tell: n.cant_tell }) : n);
    const overdueRow = (x) => (step.slim ? prune({ ref: x.ref, due: x.due }) : show(x));
    return prune({
      headline, counts, groups_found: d.groupsFound,
      on_him: onHimCut.map(show), on_him_more: onHimAll.length - onHimCut.length || null, on_him_rest: onHimAll.length > onHimCut.length ? F_ENV.callOf(env, ctx.items.some(on2) ? 'item list --filter you' : 'item list --needs Dom') : null,
      needs_you: needs.map(needRow), needs_you_more: needsAll.length - needs.length || null, needs_you_rest: needsAll.length > needs.length ? F_ENV.callOf(env, 'needs-you', `--from ${needs.length + 1} --snapshot ${F.snapshotOf(needsAll)}`) : null,
      overdue: overdue.map(overdueRow), overdue_more: overdueAll.length - overdue.length || null, overdue_rest: overdueAll.length > overdue.length ? F_ENV.callOf(env, 'item list --overdue') : null,
      rest_pattern: step.slim ? Object.fromEntries(Object.entries(restsOf(ctx)).map(([k, v]) => [k, F_ENV.callOf(env, v)])) : null,
      sections, problems,
      truncated: step.level ? { level: step.level, cut: cutCount, hint: 'Shortened to read inline; each cut list says the call that lists the rest (rest, *_rest). board --full has every item and field.' } : null,
      more: 'open-items item get <id> has an item whole; item list filters and lists them.',
    }, ['on_him', 'needs_you', 'overdue', 'sections']);
  };
  // Measured whole, as it prints (compact, with its envelope).
  const fits = (x) => JSON.stringify(F_ENV.summaryEnvelope(ctx, x)).length <= BUDGET;
  let s = build(STEPS[0]);
  for (const step of STEPS.slice(1)) { if (fits(s)) break; s = build(step); }
  // Last, and only if nothing else is left to cut: the tails of Needs You and overdue, counted.
  // The cap wins over "never cut" only here, at the last: the most rows that fit, found by halving; the rest is
  // counted and reached page by page (needs_you_rest).
  if (!fits(s)) {
    let lo = 1;
    let hi = Math.max(needsAll.length, overdueAll.length);
    while (lo < hi) { const mid = Math.ceil((lo + hi) / 2); if (fits(build(LAST, mid))) lo = mid; else hi = mid - 1; }
    s = build(LAST, lo);
  }
  return F_ENV.summaryEnvelope(ctx, s);
}

// His screen's Needs You list (overdue, due soon, asks and high on him, silent; the check's lines first),
// each row with what an agent needs to act on it.
function briefOut(ctx) {
  return ctx.data.brief.map((b) => {
    if (!b.item) return prune({ tone: b.tone, text: b.text, path: b.path || null });
    const x = itemLine(b.item, ctx);
    return prune({ tone: b.tone, text: b.text, ref: x.ref, title: x.title, priority: x.priority, status: x.status, needs: x.needs, owner: x.owner, due: x.due, cant_tell: !x.can_tell });
  });
}

/* ── The commands ── */

function pageLimit(flags) {
  let limit = 50;
  if (flags.limit !== undefined) {
    limit = /^[0-9]+$/.test(String(flags.limit)) ? Number(flags.limit) : NaN;
    if (!Number.isInteger(limit) || limit < 1) throw usage(`--limit wants a whole number above 0, not "${flags.limit}".`, 'Write --limit 20.');
  }
  return limit;
}

function itemList(ctx, flags, env = {}) {
  const seen = new Map();
  const list = selectItems(ctx, flags, seen);
  if (!ctx.scope.content) {
    const by = {};
    for (const it of list) by[it.status] = (by[it.status] || 0) + 1;
    return F_ENV.envelope(ctx, prune({ total: list.length, by_status: by, not_told: seen.size || null }, ['total', 'by_status']));
  }
  const limit = pageLimit(flags);
  const lines = list.map((it) => Object.assign(flags.full ? itemWhole(it, ctx) : itemLine(it, ctx), flags.owner !== undefined ? { owner_by: ownedBy(it, String(flags.owner).trim().toLowerCase()) } : {}));
  let hint = null;
  const notTold = seen.size;
  if (notTold) hint = cantTellText(seen, flags);
  // Nothing matched a name: say which names hold that word, so "none" is never a silent wrong answer.
  if (!lines.length) for (const key of ['owner', 'needs', 'person', 'agent', 'waiting-on', 'system']) {
    if (flags[key] === undefined) continue;
    const word = String(flags[key]).trim().toLowerCase();
    const from = (x) => (key === 'owner' ? (x.raw && x.raw.schema === 2 ? (x.raw.steps || []).flatMap((s) => s.who) : String(x.owner || '').split(',')) : key === 'needs' ? [x.needs || '', ...waitsOn(x)]
      : key === 'person' || key === 'agent' ? namesOf(x, key) : key === 'waiting-on' ? waitsOn(x) : x.raw ? x.raw.systems || [] : []);
    const names = [...new Set(ctx.items.flatMap((x) => from(x).map((n) => n.trim())).filter((n) => n && n.toLowerCase().includes(word) && n.toLowerCase() !== word))].slice(0, 5);
    if (names.length) hint = `${hint ? hint + ' ' : ''}No ${key} is exactly "${flags[key]}"; ${key} names with that word: ${names.join(', ')}.`;
  }
  // A page in his screen's order, from --from, at most --limit, the most that fits; each page names its next.
  return F_ENV.page(lines, { from: F_ENV.fromOf(flags), limit, budget: !flags.full, env, render: (shown, pg) => F_ENV.envelope(ctx, prune({ total: lines.length, from: pg.from, shown: shown.length, items: shown, more: pg.more || null, next: pg.next, not_told: notTold || null,
    hint: hint || (pg.next ? `Next page: ${pg.next}; or narrow with --group, --filter, --owner or --match.` : null) }, ['items'])) }).out;
}

// A group is every item whose group property names it, of every kind. His board shows a group's deliverables
// under it, and its asks, owed items and practices in their own sections: `by_kind` says how many of each.
const inGroups = (x) => !(x.raw && x.raw.schema === 2);
function groupRow(g, section, ctx) {
  const all = ctx.items.filter((x) => inGroups(x) && x.group === g.id);
  const open = all.filter(isOpen);
  const byKind = {};
  for (const x of open) byKind[x.kind] = (byKind[x.kind] || 0) + 1;
  return { id: g.id, label: g.label, section, open: open.length, by_kind: byKind, high: open.filter((x) => x.priority === 'high').length, overdue: open.filter((x) => isOverdue(x, ctx)).length, on_him: open.filter((x) => onHim(x, ctx)).length, closed: all.length - open.length };
}
function groupList(ctx) {
  const d = ctx.data;
  const listed = new Set(d.groups.map((g) => g.id));
  const strays = [...new Set(ctx.items.filter(inGroups).map((x) => x.group).filter((g) => g && !listed.has(g)))].sort();
  return F_ENV.envelope(ctx, { groups_found: d.groupsFound, groups: d.groups.map((g) => groupRow(g, g.section, ctx)), not_in_groups_md: strays.map((id) => groupRow({ id, label: id }, null, ctx)),
    moved_to_workstreams: ctx.items.filter((x) => on2(x) && isOpen(x)).length || undefined });
}

// A group by its id, a group value records carry, or the label his board shows. Exact names win: a listed id
// or a value on records; then a label written exactly; then any of these in another case. Two at one tier are
// named as ambiguous, never the first taken.
function groupNamed(ctx, ref) {
  const r = String(ref).trim();
  const want = r.toLowerCase();
  const listed = ctx.data.groups;
  const strays = [...new Set(ctx.items.filter(inGroups).map((x) => x.group).filter((g) => g && !listed.some((l) => l.id === g)))].map((id) => ({ id, label: id, section: null }));
  const tiers = [
    listed.filter((x) => x.id === r).concat(strays.filter((x) => x.id === r)),
    listed.filter((x) => String(x.label).trim() === r),
    listed.filter((x) => x.id.toLowerCase() === want || String(x.label).trim().toLowerCase() === want).concat(strays.filter((x) => x.id.toLowerCase() === want)),
  ];
  for (const hits of tiers) {
    const uniq = [...new Map(hits.map((h) => [h.id, h])).values()];
    if (uniq.length > 1) throw new CliError('ambiguous', `${uniq.length} groups answer to "${ref}".`, 'Name one by its exact id: ' + uniq.map((x) => x.id).join(', '), EXIT.not_found, { candidates: uniq.map((x) => x.id) });
    if (uniq.length) return uniq[0];
  }
  return null;
}

function groupGet(ctx, ref, flags = {}, env = {}) {
  if (!ref) throw usage('group get needs a group id or its label.', 'List them with: open-items group list');
  const g = groupNamed(ctx, ref);
  const id = g ? g.id : ref;
  if (!g && streamNamed(ctx, ref)) return streamGet(ctx, ref, flags, env);
  if (!g) throw new CliError('not_found', `No group ${id}.`, 'Groups: ' + ctx.data.groups.map((x) => x.id).join(', '), EXIT.not_found);
  const lines = ctx.items.filter((x) => inGroups(x) && x.group === id && isOpen(x)).sort(ctx.core.screenOrder).map((it) => itemLine(it, ctx));
  const moved = ctx.items.filter((x) => on2(x) && isOpen(x)).length;
  const said = moved ? `${moved} open ${moved === 1 ? 'record is' : 'records are'} on schema 2, which has workstreams, not groups, so this group may have had some: workstream list has them.` : null;
  return F_ENV.page(lines, { from: F_ENV.fromOf(flags), env, render: (shown, pg) => F_ENV.envelope(ctx, prune({ group: groupRow(g, g.section, ctx), total: lines.length, from: pg.from, items: shown, more: pg.more || null, next: pg.next, not_told: moved || null,
    hint: [pg.next ? `Next page: ${pg.next}.` : null, said].filter(Boolean).join(' ') || null }, ['items'])) }).out;
}

// The tree: headings, each with its workstreams and their counts, as his screen rolls them up.
const streamRow = (w, heading) => ({ name: w.name, heading, open: w.counts.items, on_him: w.counts.you, waiting: w.counts.waiting, stalled: w.counts.stalled, steps: `${w.counts.done} of ${w.counts.total}` });
// The unlisted ones with something open, rolled up as the core rolls up a listed one.
const awayOf = (ctx) => ctx.data.away.map((w) => ({ name: w.name, items: w.items.filter(isOpen) })).filter((w) => w.items.length).map((w) => ({ name: w.name, items: w.items, counts: ctx.core.roll(w.items.map((x) => x.raw)) }));
function streamList(ctx) {
  if (!ctx.core.v2) ctxNeedRule(ctx, 'schema2', 'workstreams (schema 2)');
  const headings = ctx.data.tree.filter((h) => !h.unmigrated && !h.stray).map((h) => ({ name: h.name, listed: true, workstreams: h.workstreams.map((w) => streamRow(w, h.name)) }));
  const away = awayOf(ctx);
  if (away.length) headings.push({ name: 'Not listed', listed: false, workstreams: away.map((w) => streamRow(w, 'Not listed')) });
  return F_ENV.envelope(ctx, { headings, unmigrated: ctx.data.counts.unmigrated });
}
// One workstream's open items, in the tree's order: each project, then its parts (parent names it).
function streamGet(ctx, ref, flags = {}, env = {}) {
  if (!ctx.core.v2) ctxNeedRule(ctx, 'schema2', 'workstreams (schema 2)');
  if (!ref) throw usage('workstream get needs a workstream.', 'List them with: open-items workstream list');
  const name = streamNamed(ctx, ref);
  if (!name) throw new CliError('not_found', `No workstream ${ref}.`, 'Workstreams: ' + streamNames(ctx).join(', '), EXIT.not_found);
  let row = null;
  let members;
  let flat = [];
  for (const h of ctx.data.tree) if (!h.unmigrated && !h.stray) for (const w of h.workstreams) if (w.name === name.id) {
    row = streamRow(w, h.name);
    members = w.all;
    if (!members || !ctx.core.childrenOf) flat = w.items.flatMap((t) => [[t.item, null], ...t.subs.map((s) => [s, t.item])]).map(([raw, up]) => [ctx.data.of.get(raw.path), up && ctx.data.of.get(up.path)]);
  }
  if (!row) for (const w of awayOf(ctx)) if (w.name === name.id) { row = streamRow(w, 'Not listed'); members = w.items.map((x) => x.raw); flat = w.items.map((x) => [x, x.raw.parentItem ? ctx.data.of.get(x.raw.parentItem.path) : null]); }
  if (members && ctx.core.childrenOf) {
    const here = new Set(members);
    flat = [];
    const pending = members.filter((x) => !here.has(x.parentItem)).sort(ctx.core.v2.screenOrder).reverse();
    while (pending.length) {
      const raw = pending.pop();
      const it = ctx.data.of.get(raw.path);
      flat.push([it, raw.parentItem && ctx.data.of.get(raw.parentItem.path)]);
      for (const child of ctx.core.childrenOf(raw).reverse()) {
        if (here.has(child) && child.parentItem === raw) pending.push(child);
      }
    }
  }
  const lines = flat.map(([it, up]) => Object.assign(itemLine(it, ctx), { depth: ctx.core.depthOf ? ctx.core.depthOf(it.raw) : up ? 2 : 1 }, up ? { parent: keyOf(up, ctx) } : null));
  return F_ENV.page(lines, { from: F_ENV.fromOf(flags), env, render: (shown, pg) => F_ENV.envelope(ctx, prune({ workstream: row || { name: name.id, heading: 'Not listed', open: lines.length }, total: lines.length, from: pg.from, items: shown, more: pg.more || null, next: pg.next,
    hint: pg.next ? `Next page: ${pg.next}.` : null }, ['items'])) }).out;
}

// What a new item might repeat: the core's own nearest, each with why, and whether it must be answered for (create's
// fold check asks the same).
function nearOf(ctx, title, flags = {}, env = {}) {
  if (typeof ctx.core.near !== 'function') ctxNeedRule(ctx, 'near', 'the nearest items');
  const t = String(title || '').trim();
  if (!t) throw usage('item near needs a title.', 'Write item near "<the new item\'s title>".');
  const ask = { title: t, people: String(flags.people || '').split(',').map((x) => x.trim()).filter(Boolean), workstream: flags.workstream === undefined ? '' : String(flags.workstream), meeting: flags.meeting === undefined ? '' : String(flags.meeting) };
  const found = ctx.core.near(ctx.items.map((x) => x.raw), ask, today(ctx));
  expect(Array.isArray(found) && found.every((x) => x && x.item && typeof x.score === 'number' && Array.isArray(x.why) && typeof x.over === 'boolean'), 'near');
  const rows = found.map((x) => { const it = ctx.data.of.get(x.item.path); const l = itemLine(it, ctx); return { ref: l.ref, title: l.title, status: l.status, state: l.state, score: x.score, over: x.over, why: x.why }; });
  const must = rows.filter((x) => x.over).map((x) => x.ref);
  return F_ENV.page(rows, { from: F_ENV.fromOf(flags), env, render: (shown, pg) => F_ENV.envelope(ctx, prune({ asked: prune(ask, ['title']), threshold: (ctx.core.NEAR || {}).threshold, must_answer: must, total: rows.length, from: pg.from, items: shown, more: pg.more || null, next: pg.next,
    hint: pg.next ? `Next page: ${pg.next}.` : null }, ['must_answer', 'items', 'total'])) }).out;
}

// Every class the data's own file lists, with its values and how many open items have each.
function classList(ctx) {
  const open = ctx.items.filter(isOpen);
  const classes = classesOf(ctx).map((c) => {
    const n = K.countsOf(c, open.map((x) => valuesIn(ctx, x, c.id)));
    return prune({ id: c.id, label: c.label, filter: `--is ${c.id}=${c.number ? `${c.number.min}-${c.number.min + 1}` : c.values.length ? c.values[0].id : '<value>'}`, property: c.property, worked_out: !!c.worked, many: !!c.many, max: c.max, required: !!c.required, number: c.number, outside: COUNTABLE.has(c.id) ? 'counts' : 'refused', values: n.values, none: n.none || null, unlisted: n.unlisted || null }, ['id', 'label', 'values', 'outside']);
  });
  return F_ENV.envelope(ctx, { open: open.length, classes, hint: 'Filter: item list --is <class>=<value>[,<value>] (either within a class; give --is again for another class, and all hold). Order: --sort <class>, or --sort -<class>.' });
}

function nextId(ctx, files) {
  let max = 0;
  for (const it of ctx.items) { const m = /^OI-(\d+)/.exec(it.id); if (m) max = Math.max(max, Number(m[1])); }
  for (const p of ctx.check.problems) { const m = /(?:^|\/)OI-(\d+)/.exec(p.path); if (m) max = Math.max(max, Number(m[1])); }
  // Every file named for an id in any open-items folder, at any depth (an archive too): names only.
  for (const r of ctx.rels || []) { const m = /(?:^|\/)open-items\/(?:.*\/)?OI-(\d+)[^/]*$/i.exec(r); if (m) max = Math.max(max, Number(m[1])); }
  return F_ENV.envelope(ctx, { next_id: `OI-${String(max + 1).padStart(4, '0')}`, highest: max ? `OI-${String(max).padStart(4, '0')}` : null });
}

function contractOf(ctx) {
  const c = ctx.core;
  // The contract is open to every caller; what a class may hold isn't, unless it's one that may be counted.
  const held = (s) => s.kind === 'class' && !ctx.scope.content && !COUNTABLE.has(s.class);
  const props = (list) => list.map(([key, s]) => ({ key, kind: s.kind, required: !!s.required, values: held(s) ? null : s.values || null, values_withheld: held(s) ? true : undefined, max_words: s.maxWords || null, many: s.kind === 'class' ? !!s.many : undefined, max: s.max || undefined, number: s.number || undefined }));
  const contracts = c.contractsFor && c.contractsFor(ctx.data.classes);
  let graph;
  if (ctx.data.linkKinds) {
    const kinds = ctx.data.linkKinds;
    contracts[2] = c.contract2(ctx.data.classes, ctx.scope.content ? kinds : []);
    graph = { max_depth: c.MAX_DEPTH, link_kind_count: kinds.length, ...(ctx.scope.content ? { link_kinds: kinds } : {}) };
  }
  return F_ENV.envelope(ctx, {
    ...graph, type: 'open-item', schema: c.SCHEMA, home: "Work Journal's agent/FORMAT.md, \"The open-item records\"",
    // Over the migration: both, by number. `properties` is the one a new record follows.
    schemas: c.contractsFor ? Object.fromEntries(Object.entries(contracts).map(([n, list]) => [n, { properties: props(list) }])) : undefined,
    // What the names a caller already reads hold on a record of either schema.
    aliases: c.v2 ? aliasesOf(c.v2) : undefined,
    writer: 'Work Journal, through its own writer. Surfaces never write.',
    properties: props(contracts ? contracts[c.SCHEMA] : c.CONTRACT),
    tokens: c.TOKENS || null, sections: c.SECTIONS || null, statuses: c.STATUSES || null,
    rules: Object.fromEntries(Object.entries(c.RULES).map(([k, v]) => [k, { level: v.level, says: v.says }])),
    states: STATES,
  });
}

/* ── Text ── */

function human(cmd, out) {
  const L = [];
  const say = (s = '') => L.push(s);
  const fresh = () => say(`read ${new Date(out.as_of).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })} from the files in ${out.vault.name}${out.today ? `, worked out for ${out.today}` : ''}${out.unreadable_count ? `; ${out.unreadable_count} record ${out.unreadable_count === 1 ? 'file or folder' : 'files or folders'} couldn't be read, so counts may be short` : ''}`);
  const line = (x) => `  ${String(x.ref).padEnd(10)} ${String(x.priority || '').padEnd(9)} ${x.title}${x.can_tell === false || x.cant_tell ? '  (its file breaks the schema)' : ''}\n      ${x.state}${x.due ? ` · due ${x.due}` : ''}${x.owner ? ` · owner ${x.owner}` : ''}${x.urgency ? ` · ${x.urgency}${x.difficulty ? `, difficulty ${x.difficulty}` : ''}` : ''}`;
  if (out.scope && out.scope.content === false && (cmd === 'board get' || cmd === 'item list')) {
    if (cmd === 'board get') say(out.headline); else say(`${out.total} items: ${Object.entries(out.by_status).map(([k, v]) => `${v} ${k}`).join(', ') || 'none'}`);
    say(out.scope.why);
    fresh();
    return L.join('\n');
  }
  switch (cmd) {
    case 'board get': {
      say(out.headline);
      say();
      // Today's words until a record is on schema 2; then on him is his screen's On me now, which needs: Dom isn't.
      const moved = out.counts.unmigrated !== undefined && out.counts.unmigrated < out.counts.open;
      if (out.counts.you) { say(`On him (${moved ? "his screen's On me now" : 'needs: Dom'}), ${out.counts.you}: his to move`); (out.on_him || []).forEach((x) => say(line(x))); if (out.on_him_more) say(`  ${out.on_him && out.on_him.length ? `and ${out.on_him_more} more` : `all ${out.on_him_more}`} on him: ${out.on_him_rest}`); say(); }
      if (out.needs_you && out.needs_you.length) { say("His screen's Needs You: what needs his eye now (overdue, due soon, asks and high on him, silent), whoever holds it"); out.needs_you.forEach((n) => say(`  • ${n.text}${n.ref ? `  [${n.ref}]` : n.path ? `  (${n.path})` : ''}`)); if (out.needs_you_more) say(`  and ${out.needs_you_more} more: ${out.needs_you_rest}`); say(); }
      if (out.overdue && out.overdue.length) { say('Overdue'); out.overdue.forEach((x) => say(x.title ? line(x) : `  ${String(x.ref).padEnd(10)} due ${x.due} (its words are in Needs You)`)); if (out.overdue_more) say(`  and ${out.overdue_more} more overdue: ${out.overdue_rest}`); say(); }
      if (out.rest_pattern) { say(`Each group's items, a page at a time: ${out.rest_pattern.group}; Asks, Owed and Practices: ${out.rest_pattern.kind}; no group: ${out.rest_pattern.none}`); say(); }
      for (const s of out.sections || []) {
        say(s.name);
        for (const g of s.groups) {
          say(`  ${g.label} · ${g.open || 0} open here${g.high ? ` · ${g.high} high` : ''}${g.overdue ? ` · ${g.overdue} overdue` : ''}${g.on_him ? ` · ${g.on_him} on him` : ''}${g.stalled ? ` · ${g.stalled} stalled` : ''}${g.elsewhere ? ` (and ${g.elsewhere} more of this group under Asks, Owed or Practices)` : ''}`);
          (g.items || []).forEach((x) => say(`    ${String(x.ref).padEnd(10)} ${String(x.priority || '').padEnd(9)} ${x.title}  · ${x.state}${x.due ? ` · due ${x.due}` : ''}${x.owner ? ` · ${x.owner}` : ''}${x.cant_tell ? '  (its file breaks the schema)' : ''}`));
          if (g.items_more) say(`    ${g.items && g.items.length ? `and ${g.items_more} more` : `${g.items_more} open`}${g.rest ? `: ${g.rest}` : ''}`);
        }
        say();
      }
      if (out.problems && (out.problems.error_files || out.problems.warning_files)) { say(`Problems: ${[out.problems.error_files ? `${out.problems.error_files} record ${out.problems.error_files === 1 ? 'file' : 'files'} with errors` : null, out.problems.warning_files ? `${out.problems.warning_files} with warnings` : null].filter(Boolean).join(', ')} (open-items problem list)`); say(); }
      if (out.counts.unmigrated && out.counts.unmigrated < out.counts.open) { say(`${out.counts.unmigrated} open ${out.counts.unmigrated === 1 ? 'record is' : 'records are'} still on schema 1.`); say(); }
      if (out.truncated) say(`Shortened to read inline (step ${out.truncated.level}, ${out.truncated.cut} items left out): board --full has every item.`);
      say('An item whole: open-items item get <id>.');
      fresh();
      break;
    }
    case 'needs-you list':
      say(`${out.total} on his screen's Needs You${F_ENV.rangeText(out, out.items.length)}`);
      out.items.forEach((n) => say(`  • ${n.text}${n.ref ? `  [${n.ref}]` : n.path ? `  (${n.path})` : ''}`));
      if (out.next) say(`  and ${out.more} more; next: ${out.next}`);
      fresh();
      break;
    case 'item list':
      say(`${out.total} ${out.total === 1 ? 'item' : 'items'}${F_ENV.rangeText(out, out.shown)}`);
      out.items.forEach((x) => say(line(x)));
      if (out.next) say(`  and ${out.more} more; next: ${out.next}`);
      if (out.hint && (out.not_told || !out.next)) say(`  ${out.hint}`);
      fresh();
      break;
    case 'item get': {
      const x = out.item;
      say(`${x.ref}: ${x.title}`);
      say(`  state      ${x.state}`);
      if (x.schema === 2) {
        if (x.one_line) say(`  what       ${x.one_line}`);
        say(`  workstream ${x.workstream || '—'}${x.heading ? ` (${x.heading})` : ''} · ${x.kind} · ${x.priority}${x.team_facing ? ' · team-facing' : ''}`);
        say(`  role       ${x.role || '—'} · ${x.horizon || '—'}`);
        say(`  status     ${x.status}${x.status_in_file ? ` (the file says ${x.status_in_file})` : ''}${x.waiting_on.length ? ` · waiting on ${x.waiting_on.join(', ')}` : ''}`);
        if (x.people.length || x.agents.length) say(`  with       ${[...x.people, ...x.agents].join(', ')}`);
        for (const [id, v] of Object.entries(x.classes || {}).filter(([k]) => !['people', 'agents', 'workstreams', 'type'].includes(k))) say(`  ${id.padEnd(10)} ${v.join(', ')}${(x.estimated || []).includes(id) ? ' (an estimate)' : ''}`);
        if (x.quick_win) say('  quick win  yes');
        for (const [k, l] of [['we_wait_on', 'we wait on'], ['waiting_on_us', 'waiting on us']]) if ((x[k] || []).length) say(`  ${l.padEnd(10)} ${x[k].join(', ')}`);
        if (x.chain && x.chain.length) say(`  in         ${x.chain.join(' › ')}`);
        for (const edge of x.graph?.links || []) say(`  ${edge.label}  ${edge.ref || edge.link} ${edge.title || ''}${edge.why ? ' (' + edge.why + ')' : ''}`);
        if (x.graph && x.graph.why) say(`  chain      ${x.graph.why}`);
        if (x.parent && !x.chain?.length) say(`  in         ${x.parent.ref ? `${x.parent.ref} ${x.parent.title}` : `${x.parent.link} (not found)`}`);
        for (const s of x.steps) say(`  ${s.id === x.next_step ? 'next' : 'step'}       ${s.id} ${s.state} ${s.what} · ${s.who.join(', ') || '—'}${s.to ? ` → ${s.to.join(', ')}` : ''}${s.by ? ` · by ${s.by}` : ''}${s.after ? ` · after ${s.after.join(', ')}` : ''}${s.moved ? ` · moved ${s.moved}` : ''}`);
        for (const s of x.subs) say(`  holds      ${s.ref} ${s.title} (${s.status})`);
        for (const [k, l] of [['transcripts', 'said in'], ['slack', 'slack'], ['entries', 'journal'], ['prompts', 'prompt'], ['links', 'link'], ['records', 'record']]) for (const r of x[k] || []) say(`  ${l.padEnd(10)} ${r}`);
      } else {
        say(`  group      ${x.group || '—'} · ${x.kind} · ${x.priority}${x.team_facing ? ' · team-facing' : ''}`);
        say(`  status     ${x.status} · needs ${x.needs || '—'}${x.owner ? ` · owner ${x.owner}` : ''}`);
        say(`  next       ${x.next || '—'}`);
      }
      say(`  due        ${x.due ? `${x.due}${x.overdue ? ', overdue' : ''}` : 'no due date'}`);
      say(`  dates      created ${x.created || '—'} · updated ${x.updated || '—'}${x.days_since_update !== null ? ` (${x.days_since_update} ${x.days_since_update === 1 ? 'day' : 'days'} ago)` : ''}${x.closed ? ` · closed ${x.closed}` : ''}`);
      if (x.linear.length) say(`  linear     ${x.linear.join(', ')}`);
      if (x.routes.length) say(`  routes     ${x.routes.join(', ')}`);
      if (x.related.length) say(`  related    ${x.related.map((r) => (r.ref ? `${r.ref} (${r.status}${r.ambiguous ? '; the link names more than one file' : ''})` : `${r.link} (${r.not_item ? `not an item: ${r.path}` : r.ambiguous ? 'names more than one file' : 'not found'})`)).join(', ')}`);
      if (x.his_word) say(`  his word   ${x.his_word}`);
      say(`  file       ${x.abs_path}`);
      for (const p of x.problems) say(`  problem    ${p.key ? p.key + ' ' : ''}${p.value !== null ? JSON.stringify(p.value) + ' ' : ''}is ${p.says}${p.allowed ? ` (allowed: ${p.allowed.join(' | ')})` : ''}  (rule: ${p.rule}; Work Journal fixes it)`);
      fresh();
      break;
    }
    case 'item near':
      say(`${out.total} alike${F_ENV.rangeText(out, out.items.length)}; ${out.must_answer.length} to answer for (${out.threshold} and up)`);
      out.items.forEach((x) => say(`  ${String(x.ref).padEnd(10)} ${x.over ? '!' : ' '} ${x.score.toFixed(3)} ${x.title} · ${x.state}\n      ${x.why.join(', ')}`));
      if (out.next) say(`  and ${out.more} more; next: ${out.next}`);
      fresh();
      break;
    case 'item chain':
    case 'item children':
    case 'item links':
      say(`${out.total} ${cmd.split(' ')[1]} · ${Object.entries(out.by_status).map(([k, n]) => `${n} ${k}`).join(', ') || 'none by status'}`);
      if (out.why) say(out.why);
      for (const row of out.items || []) say([row.label, row.ref || row.link, row.title, row.status, row.why].filter(Boolean).join(' · '));
      if (out.next) say(`Next page: ${out.next}`);
      fresh();
      break;
    case 'item next-id':
      say(`${out.next_id}${out.highest ? ` (the highest now is ${out.highest})` : ''}`);
      break;
    case 'group list':
      if (!out.groups_found) say("GROUPS.md isn't found or in shape, so groups can't be put in order (open-items problem list).");
      out.groups.concat(out.not_in_groups_md || []).forEach((g) => say(`  ${String(g.section || 'not in GROUPS.md').padEnd(18)} ${g.id.padEnd(22)} ${g.label} · ${g.open} open${Object.keys(g.by_kind).length > 1 ? ` (${Object.entries(g.by_kind).map(([k, n]) => `${n} ${k}`).join(', ')})` : ''}${g.high ? ` · ${g.high} high` : ''}${g.overdue ? ` · ${g.overdue} overdue` : ''}${g.on_him ? ` · ${g.on_him} on him` : ''}`));
      fresh();
      break;
    case 'group get':
      if (out.workstream) return human('workstream get', out);
      say(`${out.group.label} (${out.group.section || 'not in GROUPS.md'}) · ${out.group.open} open${Object.keys(out.group.by_kind).length ? ` (${Object.entries(out.group.by_kind).map(([k, n]) => `${n} ${k}`).join(', ')})` : ''} · ${out.group.closed} closed`);
      out.items.forEach((x) => say(line(x)));
      if (out.next) say(`  and ${out.more} more; next: ${out.next}`);
      fresh();
      break;
    case 'class list':
      for (const c of out.classes) { say(`${c.label} (${c.id})${c.required ? ', required' : ''}${c.worked_out ? ', worked out' : ''}${c.max ? `, ${c.max} at most` : ''}${c.outside === 'refused' ? ', content' : ''}`); say(`  ${c.values.map((x) => `${x.id}${x.label && x.label !== x.id ? ` ${x.label}` : ''} ${x.count}`).join(' · ') || 'no values listed'}${c.none ? ` · none ${c.none}` : ''}${c.unlisted ? ` · not listed ${c.unlisted}` : ''}`); }
      say(out.hint);
      fresh();
      break;
    case 'workstream list':
      for (const h of out.headings) {
        say(`${h.name}${h.listed ? '' : ' (not in WORKSTREAMS.md)'}`);
        for (const w of h.workstreams) say(`  ${w.name} · ${w.open} open${w.on_him ? ` · ${w.on_him} on him` : ''}${w.waiting ? ` · ${w.waiting} waiting` : ''}${w.stalled ? ` · ${w.stalled} stalled` : ''} · steps ${w.steps}`);
      }
      if (out.unmigrated) say(`${out.unmigrated} open still on schema 1 (open-items group list).`);
      fresh();
      break;
    case 'workstream get':
      say(`${out.workstream.name} (${out.workstream.heading}) · ${out.total} open`);
      out.items.forEach((x) => say('  '.repeat(Math.max(0, (x.depth || 1) - 1)) + line(x)));
      if (out.next) say(`  and ${out.more} more; next: ${out.next}`);
      fresh();
      break;
    case 'problem list':
      F_ENV.problemText(out).forEach((l) => say(l));
      fresh();
      break;
    case 'contract get':
      say(`open-item, schema ${out.schema}. Home: ${out.home}. Writer: ${out.writer}`);
      if (out.max_depth) say(`Maximum depth ${out.max_depth} · ${out.link_kind_count} link kinds`);
      for (const k of out.link_kinds || []) say(`  ${k.property} · ${k.label} / ${k.inverse}`);
      out.properties.forEach((p) => say(`  ${p.key.padEnd(12)} ${p.kind.padEnd(8)} ${p.required ? 'required' : 'optional'} ${p.values ? p.values.join(' | ') : ''}`));
      if (out.aliases) say(`On a moved record: ${Object.entries(out.aliases).filter(([k]) => !['kind', 'priority'].includes(k)).map(([k, x]) => `${k} is ${k === 'group' ? 'its ' : ''}${x.schema_2}`).join('; ')}.`);
      break;
    default:
      say(JSON.stringify(out, null, 2));
  }
  return L.join('\n');
}

/* ── The surface ── */

const LIST_FLAGS = {
  top: { value: '<n>', help: "With --view featured: how many of the top by Work Journal's score (default his screen's 12)." },
  filter: { value: '<id>', help: "His screen's filter: open, you, high, overdue, waiting, owed, team, closed, all. Default: open." },
  group: { content: true, value: '<id>', help: 'Only this group (open-items group list names them), or this workstream.' },
  workstream: { content: true, value: '<name>', help: 'Schema 2: only this workstream (open-items workstream list names them).' },
  heading: { content: true, value: '<name>', help: 'Schema 2: only workstreams under this heading.' },
  view: { value: '<id>', help: `His screen's view: ${OWN_VIEWS.join(', ')}. In place of --filter.` },
  role: { value: '<role>', help: 'Schema 2: doing, driving, aware or handed-off.' },
  horizon: { value: '<horizon>', help: 'now, next, later or tabled (a schema 1 long-term item is later).' },
  kind: { value: '<kind,...>', help: `${KINDS.join(', ')}.` },
  priority: { value: '<priority,...>', help: `${PRIORITIES.join(', ')}.` },
  status: { value: '<status,...>', help: `${STATUSES.join(', ')}.` },
  needs: { content: true, value: '<name>', help: 'needs is exactly this: Dom, "in hand", or who it waits on.' },
  'waiting-on': { content: true, value: '<name>', help: 'It waits on this name (Dom, a person or an agent), alone or with others.' },
  owner: { content: true, value: '<name>', help: 'Whose it is. Dom: the cards his role is doing or driving (not everything he has to do: that is --view me, or needs-you). Anyone else: an open step names them (on a closed card, any step). A closed schema 1 card: its owner string. Each row says why, in owner_by. Agents by Berth title, people by first name; --agent and --person list everyone named.' },
  person: { content: true, value: '<name>', help: 'In people (schema 1: in owner, which names people and agents alike).' },
  agent: { content: true, value: '<name>', help: 'In agents (schema 1: in owner).' },
  system: { content: true, value: '<name>', help: 'Schema 2: touches this system.' },
  parent: { content: true, value: '<OI-0123>', help: 'Direct children only.' },
  under: { content: (ref) => !/^OI-\d+$/i.test(ref), value: '<OI-0123>', help: 'Descendants at every depth, subject to the other list filters.' },
  is: { many: true, content: (v) => namesContent(v), value: '<class>=<value,...>', help: 'In a class the data defines (open-items class list names them): --is urgency=high,extreme, --is difficulty=1-2, --is scope=none. Either value within one; give it again for another class. The named flags (--kind, --status, --role, --horizon and the rest) are the contract\'s own fields, fixed in the CLI; --is is for what the data\'s TAGS.md defines.' },
  sort: { content: (v) => namesContent(v), value: '<class>', help: 'In the order of a class, or -<class> for the other way; what has none is last.' },
  schema: { value: '<1|2>', help: 'Only records on this schema, while they move from 1 to 2.' },
  'team-facing': { help: 'Only team-facing items.' },
  'no-group': { help: 'Only items with no group (his board puts their deliverables under Not in GROUPS.md).' },
  overdue: { help: 'Only open items past their due date.' },
  'due-within': { value: '<days>', help: 'Only items due within this many days (overdue included).' },
  silent: { help: "Only open items not updated for 14 days or more (the core's rule)." },
  routes: { content: true, value: '<meeting_folder>', help: 'Only items whose routes name a task in this meeting.' },
  match: { content: true, value: '<words>', help: 'Only items whose title holds every one of these words.' },
  search: { content: true, value: '<words>', help: "His screen's search box: every word in its id, title, one line, workstream, people, agents or systems." },
  limit: { value: '<n>', help: 'At most this many on a page. Default 50.' },
  from: { value: '<n>', help: 'Start at this row (1 is the first); each page names its next.' },
  full: { help: 'Every field of each item.' },
};

const cli = F.makeCli({
  // Still 1: schema 2 adds names and takes none away (a breaking change would raise it).
  name: 'open-items', version: VERSION, jsonContract: 1, set: SET, dataOwner: DATA_OWNER,
  fix: 'Work Journal fixes these files, by its own writer; its FORMAT.md holds both schemas.', getCall: 'item get <id>',
  about: 'his open items, as his Open Items dashboard shows them.',
  writes: "Changes go through Work Journal's writer, never this.",
  rules: { filters: 'FILTERS', silent: 'SILENT_DAYS', schema2: 'CONTRACT2', near: 'near', classes: 'contract2', graph: 'chainOf' },
  // A record's problems are judged by its own schema's values.
  contractFor: (ctx, rel) => { const it = ctx.core.contractsFor && ctx.data.of && ctx.data.of.get(rel); return it ? ctx.core.contractsFor(ctx.data.classes)[it.raw.schema] : null; },
  states: STATES, counts: COUNTS,
  examples: [
    'open-items --vault Work-Journal board                    what\'s on him, overdue, and each group, summary first',
    'open-items --vault Work-Journal needs-you                 his Needs You list, in his screen\'s order',
    'open-items --vault Work-Journal item get OI-0123          one item whole (never its body)',
    'open-items --vault Work-Journal item list --owner "<you>" what\'s yours; --match "<words>" finds by title',
  ],
  helpMore: (lines, noun) => {
    if (noun && !['item', 'board'].includes(noun)) return;
    lines.push('States (his screen\'s, each item\'s `state` says it in words):');
    for (const [s, m] of Object.entries(STATES)) lines.push(`  ${s.padEnd(10)} ${m}`);
    lines.push('An item is named by its id (OI-0123), its path, or its exact title; a title or id two files share is named, never guessed.');
  },
  surface: {
    board: { help: "His dashboard in one call, summary first: what's on him, overdue, and each section's groups with their open items.", default: 'get',
      verbs: { get: { help: 'The board, bounded to read inline; whole records come from item get.', args: [], flags: { full: { help: 'Every field of every item (unbounded).' } } } } },
    'needs-you': { help: "His screen's Needs You list, in its order: each item once, at its most urgent reason.", default: 'list',
      verbs: { list: { help: 'The list, a page at a time.', args: [], flags: { from: { value: '<n>', help: 'Start at this row (1 is the first); each page names its next.' } }, content: true } } },
    item: { help: 'Open items, each in one line, in his screen\'s order; or one whole.', default: 'list',
      verbs: {
        list: { help: 'Items, filtered, bounded and counted.', args: [], flags: LIST_FLAGS },
        get: { help: 'One item whole: every property, its state, its problems, related items, routes and Linear ids, and its file. Never its body.', args: ['<OI-0123|path|title>'], flags: {}, content: true },
        ...Object.fromEntries(['chain', 'children', 'links'].map((verb) => [verb, {
          help: { chain: 'Ancestors, top first.', children: 'Direct children in screen order.', links: 'Incoming and outgoing relationships.' }[verb],
          args: ['<id>'], flags: { from: LIST_FLAGS.from, limit: LIST_FLAGS.limit,
            ...(verb === 'children' ? { deep: { help: 'Include the full subtree.' } } : {}) },
        }])),
        near: { help: 'What a new item might repeat: the nearest open items (and ones closed in the last 30 days), each with its score, why, and whether it must be answered for.', args: ['<title>'], flags: { people: { value: '<name, …>', help: 'Who it is with.' }, workstream: { value: '<name>', help: 'Its workstream.' }, meeting: { value: '<meeting_folder>', help: 'The meeting it came from.' }, from: { value: '<n>', help: 'Start at this row (1 is the first); each page names its next.' } }, content: true },
        'next-id': { help: 'The next free id, for Work Journal\'s writer.', args: [], flags: {}, content: true },
      } },
    class: { help: 'The classes an item is tagged by (urgency, difficulty, scope and the rest), as the data owner lists them: what --is and --sort ask by.', default: 'list',
      verbs: { list: { help: 'Every class with its values in order, how many open items have each, and whether it may be counted from outside.', args: [], flags: {}, content: true } } },
    workstream: { help: "Schema 2's tree: each heading's workstreams with their counts; or one workstream's open items, each project with its parts.", default: 'list',
      verbs: { list: { help: 'Every heading and workstream, in WORKSTREAMS.md\'s order.', args: [], flags: {}, content: true },
        get: { help: "One workstream's open items, a page at a time.", args: ['<name>'], flags: { from: { value: '<n>', help: 'Start at this row (1 is the first); each page names its next.' } }, content: true } } },
    group: { help: "GROUPS.md's groups, in order, with their counts; or one group's items.", default: 'list',
      verbs: { list: { help: 'Every group, by section, with open, high, overdue and on-him counts.', args: [], flags: {}, content: true },
        get: { help: "One group's open items, a page at a time.", args: ['<id>'], flags: { from: { value: '<n>', help: 'Start at this row (1 is the first); each page names its next.' } }, content: true } } },
    problem: { help: 'Records and lists that break their schema, by rule, property and path, never by value (open to every caller). Work Journal fixes them.', default: 'list',
      verbs: { list: { help: 'Every problem, worst first.', args: [], flags: { level: { value: '<error|warning|all>', help: 'Default: all.' }, rule: { value: '<rule>', help: 'Only this rule.' }, counts: { help: 'Counts by rule only, no paths.' }, strict: { help: 'Exit 1 when any error is found.' } } } } },
    contract: { help: 'The schemas as data: properties, kinds, values, tokens, sections and rules.', default: 'get', verbs: { get: { help: 'The contract.', args: [], flags: {} } } },
  },
  // Everything the CLI reads from the core's answer, in the shape it reads it: a drift anywhere here is a broken
  // core, and the CLI's own core answers, never a confident wrong one.
  validate: (ctx) => {
    const str = (x) => typeof x === 'string';
    const day = (x) => x === null || (typeof x === 'number' && Number.isFinite(x));
    const strs = (x) => Array.isArray(x) && x.every(str);
    expect(Array.isArray(ctx.items) && ctx.items.every((x) => x && str(x.id) && str(x.path) && str(x.basename) && str(x.title) && str(x.group) && str(x.needs) && str(x.next) && str(x.owner)
      && STATUSES.includes(x.status) && KINDS.includes(x.kind) && PRIORITIES.includes(x.priority) && typeof x.teamFacing === 'boolean'
      && ['due', 'created', 'updated', 'closed'].every((k) => day(x[k])) && ['related', 'routes', 'linear', 'sources'].every((k) => strs(x[k]))), 'items');
    const d = ctx.data;
    expect(d && typeof d.today === 'number' && Number.isFinite(d.today), 'today');
    expect(d.counts && ['all', 'open', 'high', 'overdue', 'you', 'waiting', 'owed', 'silent', 'done', 'doneWeek', 'teamFacing'].every((k) => Number.isInteger(d.counts[k])), 'counts');
    expect(Array.isArray(d.items) && Array.isArray(d.due) && Array.isArray(d.groups) && d.groups.every((g) => g && str(g.id) && str(g.label)), 'analysis');
    expect(Array.isArray(d.sections) && d.sections.every((x) => x && str(x.name) && str(x.kind) && Array.isArray(x.groups) && x.groups.every((g) => g && str(g.id) && str(g.label) && Array.isArray(g.items))), 'sections');
    expect(Array.isArray(d.brief) && d.brief.every((b) => b && str(b.text) && str(b.tone) && ((b.item && str(b.item.path)) || (!b.item && (b.path === undefined || b.path === null || str(b.path))))), 'brief');
  },
  commands: {
    'board get': (ctx, flags, args, env) => ({ out: boardOf(ctx, flags, env) }),
    'needs-you list': (ctx, flags, args, env) => {
      // His screen's order is its urgency. Rows whole if they fit; else slimmed (its words carry each); then a page,
      // printed compact, and the next named.
      const all = briefOut(ctx);
      const from = F_ENV.fromOf(flags);
      const answer = (rows, slim) => F_ENV.page(rows, { from, env, render: (shown, pg) => Object.assign(F_ENV.envelope(ctx, prune({ total: all.length, from: pg.from, items: shown, slim: slim || null, more: pg.more || null, next: pg.next,
        hint: pg.next ? `Next page: ${pg.next}.` : null }, ['items'])), { summary: true }) });
      let r = answer(all, false);
      if (r.cut) r = answer(all.map((n) => prune({ text: n.text, ref: n.ref, path: n.ref ? null : n.path, cant_tell: n.cant_tell })), true);
      return { out: r.out };
    },
    'item list': (ctx, flags, args, env) => ({ out: itemList(ctx, flags, env) }),
    'item get': (ctx, flags, args, env) => ({ out: F_ENV.envelope(ctx, { item: itemWhole(findItem(ctx, args[0], env), ctx) }) }),
    ...Object.fromEntries(['chain', 'children', 'links'].map((verb) => [`item ${verb}`, (ctx, flags, args, env) =>
      ({ out: graphQuery(ctx, verb, args[0], flags, env) })])),
    'item near': (ctx, flags, args, env) => ({ out: nearOf(ctx, args[0], flags, env) }),
    'item next-id': (ctx) => ({ out: nextId(ctx) }),
    'class list': (ctx) => ({ out: classList(ctx) }),
    'workstream list': (ctx) => ({ out: streamList(ctx) }),
    'workstream get': (ctx, flags, args, env) => ({ out: streamGet(ctx, args[0], flags, env) }),
    'group list': (ctx) => ({ out: groupList(ctx) }),
    'group get': (ctx, flags, args, env) => ({ out: groupGet(ctx, args[0], flags, env) }),
    'problem list': (ctx, flags, args, env) => cli.problemList(ctx, flags, env),
    'contract get': (ctx) => ({ out: contractOf(ctx) }),
  },
  human,
  probe: (c) => {
    human('board get', boardOf(c, {}));
    boardOf(c, { full: true });
    human('item list', itemList(c, { filter: undefined }));
    human('group list', groupList(c));
    if (c.core.v2) human('workstream list', streamList(c));
    human('problem list', cli.problemList(c, {}).out);
    for (const it of c.items) itemWhole(it, c);
  },
  doctor: (ctx, add) => {
    if (ctx.core.v2) {
      const open = ctx.items.filter(isOpen);
      const old = open.filter((x) => x.raw.schema === 1).length;
      add('migration', true, old ? `${old} open ${old === 1 ? 'record' : 'records'} still on schema 1, ${open.length - old} on schema 2` : 'every open record is on schema 2');
      const missing = ['workstreams', 'tags', 'systems'].filter((k) => !(k === 'tags' && ctx.data.lists.tags.classes ? ctx.data.lists.tags.classes : ctx.data.lists[k]).found).map((k) => `${ctx.core.LISTS[k].file}.md`);
      if (open.length - old) add('lists', missing.length === 0, missing.length ? `${missing.join(', ')} ${missing.length === 1 ? "isn't" : "aren't"} found, so names can't be checked (the data's: Work Journal keeps them)` : 'WORKSTREAMS.md, TAGS.md and SYSTEMS.md read');
      if (!old) return;
    }
    add('groups', ctx.data.groupsFound, ctx.data.groupsFound ? `GROUPS.md read: ${ctx.data.groups.length} groups` : "GROUPS.md isn't found or in shape, so groups can't be checked or put in order (the data's: Work Journal keeps it)", ctx.data.groupsFound ? {} : { data: true });
  },
});
const F_ENV = cli;
ctxNeedRule = (ctx, key, what) => cli.needRule(ctx, key, what);

if (require.main === module) cli.main();
module.exports = cli;
