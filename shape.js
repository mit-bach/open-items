'use strict';
/*
 * The Open Items core as the CLI reads it, whichever core the vault has (2026-11-25). Today's core (schema 1) is used
 * as it is. The v2 core (it has VIEWS) is read into the same shape, so every answer agents already use keeps its names
 * and, over schema 1 records, its content: the counts, Needs You, the groups' sections, the state words and the
 * filters. What's new in schema 2 is on each item's `raw`, the core's own item. Nothing here decides what's waiting,
 * stalled or next: the core does. What is kept here is today's words and arrangement, until the migration ends.
 */

const KINDS1 = ['deliverable', 'ask', 'owed', 'practice'];
const PRIORITIES1 = ['high', 'medium', 'low', 'long-term'];
const TOKENS = { dom: 'Dom', inHand: 'in hand' };
const SECTIONS = ['Focus', 'HYPHENATE', 'The rest'];
const CLOSED = new Set(['done', 'dropped']);
const live = (it) => !CLOSED.has(it.status);
const PRIORITY_RANK = { high: 0, medium: 1, low: 2, 'long-term': 3 };
const STATUS_RANK = { 'in-progress': 0, waiting: 1, 'not-started': 2, done: 3, dropped: 4 };

// What the adapter reads of a v2 core. One that lacks any of it isn't adapted, and the reader names what it lacks.
const NEEDS = ['read', 'screenOrder', 'VIEWS', 'CONTRACT1', 'CONTRACT2', 'RULES', 'DataCore', 'YOU', 'SILENT_DAYS', 'brief', 'filter', 'matches', 'nextLine', 'KINDS', 'ROLES', 'HORIZONS', 'PRIORITIES', 'LISTS', 'roll'];
const isV2 = (core) => !!core && Array.isArray(core.VIEWS) && NEEDS.every((k) => core[k] !== undefined);

// The core's own items in the shape the adapter and the CLI read them: what's false here is a broken core.
const str = (x) => typeof x === 'string';
const strs = (x) => Array.isArray(x) && x.every(str);
const num = (x) => x === null || (typeof x === 'number' && Number.isFinite(x));
const stepOk = (s) => !!s && str(s.id) && str(s.state) && str(s.what) && strs(s.who) && strs(s.to) && strs(s.after);
function rawOk(r) {
  if (!r || (r.schema !== 1 && r.schema !== 2) || !str(r.id) || !str(r.path) || !str(r.title) || !str(r.status)) return false;
  if (!strs(r.waiting) || typeof r.isYou !== 'boolean' || typeof r.teamFacing !== 'boolean' || !str(r.workstream)) return false;
  if (![true, false, null].includes(r.stalled) || !num(r.movedDays) || !num(r.due)) return false;
  if (!['people', 'agents', 'systems', 'transcripts', 'slack', 'entries', 'links', 'records', 'related', 'routes', 'linear'].every((k) => strs(r[k]))) return false;
  if (!Array.isArray(r.steps) || !r.steps.every(stepOk)) return false;
  if (r.schema === 1) { const l = r.legacy; return !!l && ['group', 'needs', 'next', 'owner', 'priority', 'kind'].every((k) => str(l[k])) && strs(l.sources); }
  return str(r.oneLine) && str(r.computed) && (r.next === null || stepOk(r.next)) && (r.total === null || (Number.isInteger(r.total) && Number.isInteger(r.done)));
}

// The core's item, with today's names beside it. The first of waiting_on stands for `needs`, and the names in people
// and agents for `owner` (a comma list, as owners are written today); a step's words for `next`.
function itemOf(raw, core) {
  const old = raw.schema === 1;
  const l = raw.legacy || {};
  return {
    path: raw.path, basename: raw.basename, mtime: raw.mtime, id: raw.id, title: raw.title, raw,
    group: old ? l.group : raw.workstream,
    kind: old ? (KINDS1.includes(l.kind) ? l.kind : 'deliverable') : raw.kind,
    priority: old ? (PRIORITIES1.includes(l.priority) ? l.priority : 'medium') : raw.priority,
    // Where the file and its steps disagree, the steps: one answer everywhere (item get says what the file has).
    status: old ? raw.status : raw.computed, rawStatus: old || raw.rawStatus !== raw.status ? raw.rawStatus : raw.computed,
    // Closed, it waits on no one, whatever its steps were left at.
    needs: old ? l.needs : CLOSED.has(raw.status) ? TOKENS.inHand : raw.isYou ? core.YOU : raw.waiting[0] || TOKENS.inHand,
    next: old ? l.next : (raw.next ? raw.next.what : ''),
    due: raw.due, owner: old ? l.owner : [...raw.people, ...raw.agents].join(', '), teamFacing: raw.teamFacing,
    linear: raw.linear, from: raw.from, sources: old ? l.sources : [...raw.transcripts, ...raw.slack, ...raw.entries, ...raw.links], routes: raw.routes, related: raw.related,
    created: raw.created, updated: raw.updated, closed: raw.closed, hisWord: raw.hisWord,
  };
}

// What each of today's names holds on a record of either schema: the contract says it, beside both schemas.
const contractsOf = (core, classes) => ({ 1: core.CONTRACT1, 2: typeof core.contract2 === 'function' ? core.contract2(classes || []) : core.CONTRACT2 });
const aliasesOf = (core) => {
  const has = (n, k) => core[n].some(([key]) => key === k);
  const values = (n, k) => core[n].find(([key]) => key === k)[1].values.join(', ');
  return {
    group: { schema_1: 'group', schema_2: 'workstream' },
    owner: { schema_1: 'owner, a comma list of people and agents', schema_2: 'people, then agents, as a comma list' },
    needs: { schema_1: 'needs: Dom, in hand, or who it waits on', schema_2: 'Dom when a step that can start is his, else the first of waiting_on, else in hand' },
    next: { schema_1: 'next', schema_2: "next_step's words (the first step that can start)" },
    sources: { schema_1: 'sources', schema_2: 'transcripts, slack, entries and links, in one list, then prompts as the caller may see them' },
    kind: { schema_1: values('CONTRACT1', 'kind'), schema_2: values('CONTRACT2', 'kind') },
    priority: { schema_1: values('CONTRACT1', 'priority'), schema_2: has('CONTRACT2', 'priority') ? `${values('CONTRACT2', 'priority')} (long-term is horizon: later)` : 'from urgency: extreme and high are high, then medium, low' },
  };
};

// Where an item stands, in today's words (and schema 2's, from the core's own lines).
function stateLabel(it, today, core) {
  const D = core.DataCore;
  if (it.status === 'done') return { label: it.closed !== null ? `Done ${D.dayLabel(it.closed, today)}` : 'Done', tone: 'done' };
  if (it.status === 'dropped') return { label: 'Dropped', tone: 'dropped' };
  if (it.due !== null && it.due < today) return { label: `Overdue · was due ${D.dayLabel(it.due, today)}`, tone: 'late' };
  if (it.raw.schema === 1) {
    if (it.status === 'waiting') return { label: `Waiting on ${it.needs}`, tone: 'waiting' };
    if (it.needs === TOKENS.dom) return { label: it.status === 'in-progress' ? 'In progress · needs you' : 'Needs you', tone: 'you' };
    if (it.status === 'in-progress') return { label: 'In progress', tone: 'moving' };
    return { label: 'Not started', tone: 'idle' };
  }
  const r = it.raw;
  const who = r.waiting;
  const still = r.stalled === true ? ` · stalled ${D.plural(r.movedDays, 'day')}` : '';
  if (r.horizon === 'tabled') return { label: `Tabled${who.length ? ` · ${r.isYou ? 'yours' : `waiting on ${who.join(', ')}`} when it's back` : ''}`, tone: 'idle' };
  if (r.isYou) return { label: (who.length > 1 ? `Needs you, with ${who.filter((n) => n !== core.YOU).join(', ')}` : 'Needs you') + still, tone: 'you' };
  if (who.length) return { label: `Waiting on ${who.join(', ')}${still}`, tone: 'waiting' };
  const n = core.nextLine(r, today);
  if (n.label === 'scheduled' && n.text) return { label: `Scheduled · ${n.text}`, tone: 'moving' };
  if (it.status === 'in-progress') return { label: `In progress${still}`, tone: 'moving' };
  return { label: 'Not started', tone: 'idle' };
}

// What schema 2 adds to a row: nothing for a record not migrated.
function rowMore(it, onHim) {
  const r = it.raw;
  if (!r || r.schema !== 2) return null;
  return { schema: 2, on_him: onHim(it), workstream: r.workstream || null, role: r.role, horizon: r.horizon, waiting_on: CLOSED.has(r.status) ? [] : r.waiting.slice(), steps: r.total === null ? null : `${r.done} of ${r.total}`, stalled: r.stalled };
}

// What an item get adds: the schema, and for schema 2 every property and what the core works out from its steps.
// find(raw) gives the CLI's item; ref(item) its name.
function wholeMore(it, core, { iso, find, ref, classes, prompt }) {
  const r = it.raw;
  if (!r) return null;
  if (r.schema !== 2) return { schema: 1 };
  const named = (x) => { const i = x && find(x); return i ? { ref: ref(i), title: i.title, status: i.status } : null; };
  const steps = r.steps.map((s) => {
    const out = { id: s.id, state: s.state, who: s.who.slice(), what: s.what };
    if (s.to.length) out.to = s.to.slice();
    if (s.after.length) out.after = s.after.slice();
    if (s.by) out.by = s.by;
    if (s.moved) out.moved = s.moved;
    return out;
  });
  return Object.assign(rowMore(it, core.onHim), {
    heading: r.heading || null, one_line: r.oneLine || null, people: r.people, agents: r.agents, systems: r.systems,
    // Every class it says something in, stored or worked out, by the class's id; which are estimates; and who it waits
    // on and who waits on it, as his screen's three rows say them.
    classes: classes ? Object.fromEntries(classes.map((c) => [c.id, core.classOf(r, c.id).map(String)]).filter(([, v]) => v.length)) : undefined,
    estimated: r.estimated ? [...r.estimated] : undefined, quick_win: typeof core.quickWin === 'function' ? core.quickWin(r) : undefined,
    ...(typeof core.peopleRows === 'function' ? (({ involved, waitOn, waitingOnUs }) => ({ involved, we_wait_on: waitOn, waiting_on_us: waitingOnUs }))(core.peopleRows(r)) : {}),
    steps, steps_done: r.done, steps_total: r.total, next_step: r.next ? r.next.id : null, moved_days: r.movedDays, sent_days: r.sentDays === undefined ? null : r.sentDays, scheduled_for: iso(r.scheduledFor === undefined ? null : r.scheduledFor),
    // What the file says, only when its steps give another status.
    status_in_file: r.computed !== r.status ? r.status : null,
    parent: named(r.parentItem) || (r.parent ? { ref: null, link: r.parent, found: false } : null), subs: (r.subs || []).map(named).filter(Boolean),
    transcripts: r.transcripts, slack: r.slack, entries: r.entries, links: r.links, records: r.records, no_source: r.noSource === true,
    // His prompts, as the caller may see them (the CLI's prompt-ref.js shown): whole only in their own root, and left
    // out when no caller's view is given.
    ...(Array.isArray(r.prompts) && typeof prompt === 'function' ? { prompts: r.prompts.map(prompt) } : {}),
  });
}

// Who an item is with: people and agents, or schema 1's owner (a comma list, which says neither which).
function namesOf(it, kind) {
  const r = it.raw;
  if (!r || r.schema === 1) return String(it.owner || '').split(',').map((x) => x.trim()).filter(Boolean);
  return kind === 'person' ? r.people : kind === 'agent' ? r.agents : [...r.people, ...r.agents];
}
// Everyone it waits on now; schema 1 says one, in needs.
const waitsOn = (it) => (it.raw && it.raw.schema === 2 ? (CLOSED.has(it.raw.status) ? [] : it.raw.waiting) : it.needs && it.needs !== TOKENS.inHand ? [it.needs] : []);

// On him: schema 1's needs, and schema 2's own view (never tabled, never put off to later).
const onHimOf = (core) => { const me = core.VIEWS.find((v) => v.id === 'me'); return (it) => live(it) && (it.raw.schema === 1 ? it.needs === TOKENS.dom : me ? me.test(it.raw) : it.raw.isYou); };
const tabled = (it) => !!it.raw && it.raw.schema === 2 && it.raw.horizon === 'tabled';
// Nothing moved for a while. A tabled item is put aside on purpose.
const silentOf = (core, today) => (it) => live(it) && !tabled(it) && it.updated !== null && Math.round((today - it.updated) / core.DataCore.DAY) >= core.SILENT_DAYS;
// Today's filters, on either schema's item.
const filtersOf = (onHim) => [
  ['open', 'Open', (it) => live(it)],
  ['you', 'On you', (it) => onHim(it)],
  ['high', 'High', (it) => live(it) && it.priority === 'high'],
  ['overdue', 'Overdue', (it, today) => live(it) && it.due !== null && it.due < today],
  ['waiting', 'Waiting', (it) => live(it) && it.status === 'waiting'],
  ['owed', 'Owed to you', (it) => live(it) && it.kind === 'owed'],
  ['team', 'Team-facing', (it) => live(it) && it.teamFacing],
  ['closed', 'Done', (it) => !live(it)],
  ['all', 'All', () => true],
];

const NO_STREAM = '(none)';
// Schema 2 records whose workstream WORKSTREAMS.md doesn't list, by the name they carry.
function strayStreams(items, listed, order) {
  const by = new Map();
  for (const it of items) if (it.raw.schema === 2 && !listed.has(it.raw.workstream)) { const k = it.raw.workstream || NO_STREAM; if (!by.has(k)) by.set(k, []); by.get(k).push(it); }
  return [...by].sort((a, b) => a[0].localeCompare(b[0])).map(([name, list]) => ({ name, items: list.sort((a, b) => Number(live(b)) - Number(live(a)) || order(a, b)) }));
}

// What today's core worked out for the board, from the v2 core's answer.
function dataOf(out, items, core, now, files) {
  const D = core.DataCore;
  const today = D.startOfDay(now);
  const daysAgo = (ms) => Math.round((today - ms) / D.DAY);
  const dueIn = (it) => Math.round((it.due - today) / D.DAY);
  const open = items.filter(live);
  const onHim = onHimOf(core);
  const order = (a, b) => (PRIORITY_RANK[a.priority] - PRIORITY_RANK[b.priority]) || (STATUS_RANK[a.status] - STATUS_RANK[b.status]) ||
    ((a.due === null ? Infinity : a.due) - (b.due === null ? Infinity : b.due)) || (D.idNumber(a.id) - D.idNumber(b.id)) || a.path.localeCompare(b.path);
  const counts = {
    all: items.length, open: open.length,
    high: open.filter((it) => it.priority === 'high').length,
    overdue: open.filter((it) => it.due !== null && it.due < today).length,
    you: open.filter(onHim).length,
    waiting: open.filter((it) => it.status === 'waiting').length,
    owed: open.filter((it) => it.kind === 'owed').length,
    silent: open.filter(silentOf(core, today)).length,
    done: items.filter((it) => it.status === 'done').length,
    doneWeek: items.filter((it) => it.status === 'done' && it.closed !== null && daysAgo(it.closed) >= 0 && daysAgo(it.closed) < 7).length,
    teamFacing: open.filter((it) => it.teamFacing).length,
  };

  // The groups' sections, for the records still on schema 1, then the tree's headings for the ones that have moved.
  const groups = out.groups || { groups: [], found: false };
  const sectionNames = [...new Set(groups.groups.map((g) => g.section).filter(Boolean))];
  const old = items.filter((it) => it.raw.schema === 1);
  const byGroup = new Map();
  for (const it of old) if (it.kind === 'deliverable') { if (!byGroup.has(it.group)) byGroup.set(it.group, []); byGroup.get(it.group).push(it); }
  const sections = [];
  for (const name of sectionNames) sections.push({ name, kind: 'groups', groups: groups.groups.filter((g) => g.section === name).map((g) => ({ id: g.id, label: g.label, items: (byGroup.get(g.id) || []).sort(order) })) });
  for (const [kind, name] of [['ask', 'Asks'], ['owed', 'Owed to you'], ['practice', 'Practices']]) {
    const these = old.filter((it) => it.kind === kind).sort(order);
    if (these.length) sections.push({ name, kind, groups: [{ id: kind, label: name, items: these }] });
  }
  const listed = new Set(groups.groups.map((g) => g.id));
  const strays = [...byGroup.keys()].filter((g) => !listed.has(g)).sort();
  if (strays.length) sections.push({ name: 'Not in GROUPS.md', kind: 'stray', groups: strays.map((g) => ({ id: g || '(none)', label: g || '(no group)', items: byGroup.get(g).sort(order) })) });
  const of = new Map(items.map((it) => [it.path, it]));
  // The tree holds what's open; each workstream's closed records follow (a summary leaves them out, board --full has them).
  const shut = items.filter((it) => it.raw.schema === 2 && !live(it)).sort(order);
  const listedStreams = new Set((out.data.tree || []).filter((h) => !h.unmigrated && !h.stray).flatMap((h) => h.workstreams.map((w) => w.name)));
  for (const h of out.data.tree || []) {
    if (h.unmigrated || h.stray) continue;
    const gs = h.workstreams.map((w) => {
      const members = new Set(w.all);
      const rows = [];
      const pending = w.items.slice().reverse();
      while (pending.length) {
        const { item, subs } = pending.pop();
        rows.push(of.get(item.path));
        for (let i = subs.length - 1; i >= 0; i--) {
          const child = subs[i];
          const nested = core.childrenOf ? core.childrenOf(child).filter((x) => x.parentItem === child && members.has(x)) : [];
          pending.push({ item: child, subs: nested });
        }
      }
      return { id: w.name, label: w.name, items: rows.concat(shut.filter((it) => it.raw.workstream === w.name)) };
    });
    if (gs.some((g) => g.items.length)) sections.push({ name: h.name, kind: 'tree', groups: gs.filter((g) => g.items.length) });
  }
  const away = strayStreams(items, listedStreams, order);
  if (away.length) sections.push({ name: 'Not listed', kind: 'tree', groups: away.map((w) => ({ id: w.name, label: w.name, items: w.items })) });

  // Needs You: the core's rule, with the check's own lines first, said as they are today.
  const brief = core.brief(out.items, today).map((b) => Object.assign({}, b, { item: of.get(b.path) }));
  const check = out.check;
  // The records' line, then the lists', then GROUPS.md's: each put first, so GROUPS.md's leads, as today.
  if (out.data.checkLine) brief.unshift({ tone: 'warn', icon: 'file-warning', path: out.data.checkPath, text: out.data.checkLine });
  if (check.byRule.lists) brief.unshift({ tone: 'warn', icon: 'file-warning', path: undefined, text: out.data.listLine });
  if (check.byRule.groups) {
    const named = files.find((f) => f.basename === 'GROUPS');
    const why = groups.found ? 'shape' : !named ? 'missing' : named.fm ? 'shape' : 'unreadable';
    const says = { missing: "There's no GROUPS.md beside the records, so their groups can't be checked or put in order. Work Journal keeps it.",
      unreadable: "GROUPS.md can't be read, so the groups can't be checked or put in order. Work Journal's check names it.",
      shape: "GROUPS.md doesn't follow its shape, so some groups can't be checked. Work Journal's check names it." };
    brief.unshift({ tone: 'warn', icon: 'file-warning', path: why === 'missing' ? undefined : named && named.path, text: says[why] });
  }

  const due = open.filter((it) => it.due !== null && dueIn(it) <= 14).sort((a, b) => a.due - b.due || order(a, b));
  counts.stalled = open.filter((it) => it.raw.stalled === true).length;
  counts.unmigrated = open.filter((it) => it.raw.schema === 1).length;
  return { today, items, counts, sections, brief, due, groups: groups.groups, groupsFound: !!groups.found, check, tree: out.data.tree, of, lists: out.lists, away, classes: Array.isArray(out.classes) ? out.classes : null };
}

/** A core the CLI can read: today's as it is, the v2 one in today's shape, with the v2 core as `v2`. */
// Whether his feedback waits on a card, by the core's own rule from its text (true, false, or null for none); nothing on a
// core that doesn't read it. Never his words.
const fromText = (text, core, rel) => { const c = core && core.v2 ? core.v2 : core; if (c && typeof c.isEodFile === 'function' && c.isEodFile(rel)) return null; return c && typeof c.feedbackInText === 'function' ? { feedback: c.feedbackInText(text) } : null; };
function adapt(core) {
  if (!isV2(core)) return core;
  const read = ({ files, resolveLink, now }) => {
    const out = core.read({ files, resolveLink, now });
    if (!out || !Array.isArray(out.items) || !out.items.every(rawOk)) throw new TypeError("the core's items aren't in the shape the CLI reads");
    const items = out.items.map((raw) => itemOf(raw, core));
    return { items, data: dataOf(out, items, core, now, files), check: out.check, lists: out.lists, classes: Array.isArray(out.classes) ? out.classes : null, v2out: out };
  };
  return Object.assign({}, core, {
    read, v2: core,
    // His screen's order is the core's, on the items themselves.
    screenOrder: (a, b) => core.screenOrder(a.raw, b.raw),
    stateLabel: (it, today) => stateLabel(it, today, core),
    SCHEMA: 2, CONTRACT: core.CONTRACT2, CONTRACTS: contractsOf(core, null), contractsFor: (classes) => contractsOf(core, classes), TOKENS, SECTIONS, FILTERS: filtersOf(onHimOf(core)), live,
    onHim: onHimOf(core), silent: (it, today) => silentOf(core, today)(it),
    KINDS: [...new Set([...KINDS1, ...core.KINDS])], PRIORITIES: PRIORITIES1,
  });
}

module.exports = { adapt, fromText, isV2, aliasesOf, NO_STREAM, itemOf, rowMore, wholeMore, namesOf, waitsOn, KINDS1, PRIORITIES1 };
