'use strict';
/*
 * open-items-write: the open-items set on the shared writer engine (../_data-layer/writer.js). Work Journal's
 * entry point, in its unit and off PATH, calls main(argv, { policy, dataDir }) with its own policy; this file holds
 * none. Built to Work Journal's yes on writer design 1 (2026-11-21).
 *
 *   open-items-write [--vault <name> | --root <folder>] [--json] [--dry-run] [--today <YYYY-MM-DD>] <verb> …
 *   (who writes is the entry point's to say, never a flag's)
 *     create --title "…" --group <id> --kind <kind> --priority <p> --needs "…" [--next "…"] [--due <date>]
 *            [--owner "…"] [--team-facing] [--linear <id>]… [--from "[[…]]"] [--sources "…"]… [--routes <ref>]…
 *            [--related "[[…]]"]… [--his-word "…" --source "<where>"] [--status <s>] [--log "<line>"]
 *     create … on a schema 2 core: --title --one-line --workstream --kind --role --step '<json>'… --set <class>=<value>… (each required class)
 *            --quote "…" --who <name> (--transcripts | --slack [--via-app] | --entries | --prompts) <ref>  --compared none|<ids> [--why "…"]
 *            [--horizon … --people … --agents … --estimated … --systems … --parent --due --linear … --what "…" --stands "…" --log "…"]
 *     update <OI-0123> --set <key>=<value>… [--stands "…"] [--log "<line>"] [--evidence "<link|PR|file|his words>"] [--source "…"]
 *            (a list property's value may be JSON: --set 'linear=["ENG-1","ENG-2"]'; any other value is as written)
 *     close <OI-0123> --as done|dropped --evidence "<…>"
 *     log <OI-0123> "<line>"
 *     step <OI-0123> add --what "…" --who <name>… [--to <name>…] [--after <s1>…] [--by <date>] [--state <s>]   (schema 2)
 *     step <OI-0123> <s2> [--state <s>] [--moved-from <ref>] [--what …] [--who …]… [--to …|none] [--after …|none] [--by <date>|none]
 *     cite <OI-0123> --quote "<words>" --who <name> (--transcripts <ref> | --slack <permalink> [--via-app] | --entries <ref> | --prompts <ref>)
 *            (--prompts: his own prompt in this vault's root's store, "<Root>:<store>/<YYYY-MM-DD>/<file>.md#L<line>", --who him;
 *            the writer reads that one file for its header and line, and hooks.promptIsHis({ ref, root, path, line, id })
 *            must answer true too; the record is never team-facing, and team_facing: false is set)
 *            (the entry point's hooks.quoteStands({ kind, ref, words, who, id }) says whether the words stand there)
 *     render <OI-0123>
 *     migrate <OI-0123> --supply '<json>' [--context-to history]      schema 1 to 2, one record
 *     migrate --file <batch.json> [--context-to history] [--dry-run]   {"OI-0123": {…}, …}, in order; stops at the first refused
 *            [--content <file.json>]…  the data owner's content, an entry per record (content.js says its form)
 *            supplied: workstream, kind, role, horizon, one_line, people, agents, tags, systems, parent, step { what, who }
 *            (hooks.isBoilerplate(text): a Context that is only the sentence every record was made with; hooks.classOf(ref): shared | private)
 *     undo --batch <id>                                              every record of a batch, or none
 *     review <OI-0123> [--log "…"]                                      read and found as it stands: reviewed stamped, one History line
 *     feedback <OI-0123> [--take <sha256> [--log "…"]]                  whether his words wait, and their hash; --take empties exactly those
 *     score <OI-0123> <0-1000> --why "…" | score --batch <file.json> [--dry-run]   unique among open records; no change of the card's own
 *     backfill-changed [--dry-run]                                    once: changed from each record's last non-review write in the log
 *     check <OI-0123> | --file <draft.md>
 *     next-id
 *     undo --undo '<the undo a write answered, as JSON>'
 */

const fs = require('fs');
const path = require('path');
const os = require('os');
const reader = require('../_data-layer/reader.js');
const F = require('../_data-layer/frame.js');
const W = require('../_data-layer/writer.js');
const { adapt } = require('./shape.js');
const S2 = require('./schema2.js');
const M = require('./migrate.js');
const C = require('./content.js');
const PR = require('./prompt-ref.js');

const MAIN = path.join(__dirname, 'main.js');
const ITEM_FILE = reader.loadCore(MAIN).ITEM_FILE;
const SET = { plugin: 'open-items', name: 'Open Items', main: MAIN, api: ['read', 'screenOrder', 'stateLabel', 'CONTRACT', 'RULES', 'SCHEMA'], adapt, read: 'read', candidate: (rel) => ITEM_FILE.test(rel) };
const CORE = adapt(reader.loadCore(MAIN));
// A record's own schema, where the vault's core reads both (the v2 core); a new record follows the newest.
const schemaFor = (core, it, out) => {
  const n = it && it.raw ? it.raw.schema : core.SCHEMA;
  const contract = core.contractsFor ? core.contractsFor(out && out.classes)[n] : core.CONTRACT;
  return n === 2 ? { schema: 2, contract, heading: S2.HEADINGS.history, sectionOrder: S2.SECTION_ORDER, stamped: S2.STAMPED, stampedHint: S2.STAMPED_HINT } : { schema: n, contract };
};
// A class's value, checked by the class as the data's own file lists it; what the record has already is left.
const K = require('./classes.js');
const classOfKey = (out, key) => (out && Array.isArray(out.classes) ? out.classes.find((c) => c.property === key) : null);
function valueFor({ key, spec, value, it, out }) {
  if (!spec || spec.kind !== 'class') return undefined;
  const c = classOfKey(out, key);
  let v = value;
  if (c.many && typeof v === 'string') { const t = v.trim(); if (t.startsWith('[')) { try { v = JSON.parse(t); } catch (e) { throw F.usage(`${key}: a list given as JSON must be JSON.`, `Write --set '${key}=["a","b"]', or ${key}=a,b.`); } } else v = t.split(',').map((x) => x.trim()).filter(Boolean); }
  const had = it && it.raw && it.raw.stored ? it.raw.stored[c.id] || [] : [];
  return K.checkClass(c, v, had);
}
// Its classes are read from the data's own file, or nothing of them can be held to it.
function needClasses(out, what) {
  const t = out && out.lists && out.lists.tags;
  if (!t || !t.classes || !t.classes.found) throw S2.refused(`TAGS.md isn't read as classes (type: open-item-classes), so ${what} can't be held to them.`, 'Nothing was written. Work Journal keeps it beside the records.');
}

// What's marked an estimate is a class a record has.
function estimates(out, names) {
  const props = (out.classes || []).filter((c) => c.property).map((c) => c.property);
  const bad = (names || []).filter((x) => !props.includes(x));
  if (bad.length) throw F.usage(`estimated names ${bad.join(', ')}, which no class is.`, `Classes: ${props.join(', ')}.`);
}

// A new record on a schema 2 core: its quote, its steps and the fold check, or nothing is made. Null on an older core.
function creating({ fields, core, out, date, opts }) {
  if (!core.v2) return null;
  const f = opts.flags || {};
  const contract = new Map(core.CONTRACT);
  needClasses(out, 'a new record');
  if (!fields.horizon) fields.horizon = 'now'; // unless he said otherwise
  for (const k of ['title', 'one_line', 'workstream', 'kind', 'role']) if (!fields[k]) throw F.usage(`create needs --${k.replace(/_/g, '-')}.`, `Write --${k.replace(/_/g, '-')} "…".`);
  for (const c of out.classes) if (c.property && c.required && (fields[c.property] === undefined || fields[c.property] === null || (Array.isArray(fields[c.property]) && !fields[c.property].length))) throw F.usage(`create needs ${c.property}: --set ${c.property}=<value>.`, `${c.label}: ${c.values.map((x) => x.id).join(', ')}.`);
  for (const k of ['title', 'one_line']) { const n = String(fields[k]).trim().split(/\s+/).length; if (n > contract.get(k).maxWords) throw F.usage(`${k} is ${n} words, and at most ${contract.get(k).maxWords}.`, `Write ${k} shorter.`); }
  const people = fields.people || []; const agents = fields.agents || [];
  const both = people.filter((x) => agents.includes(x));
  if (both.length) throw F.usage(`${both.join(', ')} is in both people and agents.`, 'Put each name in one.');
  M.listed('systems', fields.systems || [], [], out.lists, core);
  if (fields.team_facing === true) throw F.usage("A new record isn't team-facing: it's made from a quote, and no quote goes on a team-facing one.", 'Leave --team-facing out.');
  if (!(f.step || []).length) throw F.usage('create needs a step: --step.', 'Write --step \'{"what":"…","who":["Dom"]}\', once for each.');
  let steps = [];
  for (const text of f.step) { const s = S2.stepFrom(text, core); S2.noConcept(out.classes, [...(s.who || []), ...(s.to || [])]); steps = S2.addStep(steps, s, core).steps; }
  estimates(out, fields.estimated);
  const q = S2.quote({ it: { id: 'A new record', raw: null }, core, date, flags: f, stands: opts.hooks && opts.hooks.quoteStands, placeOf: opts.hooks && opts.hooks.placeOf, teamFacing: false, prompt: promptStore(opts.root, opts.home), isHis: opts.hooks && opts.hooks.promptIsHis });
  const ref = f.transcripts !== undefined ? String(f.transcripts).trim() : '';
  const c = S2.fold({ core, out, date, ask: { title: fields.title, people: [...people, ...agents], workstream: fields.workstream, meeting: S2.meetingOf(ref, core) }, compared: f.compared, why: f.why });
  const raw = Object.assign({ schema: 2, status: 'not-started', legacy: null, steps: [], horizon: fields.horizon, people, agents, tags: [], estimated: new Set(), stored: {}, systems: fields.systems || [], transcripts: [], slack: [], entries: [], prompts: [], links: [], records: [], due: null, oneLine: fields.one_line, title: fields.title, workstream: fields.workstream, heading: '', id: '', waiting: [], storedWaiting: [] }, q.changes);
  const g = S2.given(raw, steps, core, date);
  const H = S2.HEADINGS;
  return {
    values: Object.assign({ cssclasses: ['open-item-record'], steps: S2.stepsLines(steps, core, 'A new record'), status: g.status, waiting_on: g.waiting, records: [], links: [] }, q.changes),
    body: ['', `# ${W.mdText(fields.title)}`, '', H.what, '', H.steps, '', H.evidence, '', H.history, '', H.folded, ''].join('\n'),
    sections: [...(f.stands !== undefined ? [S2.stands(f.stands, date)] : []), ...(f.what !== undefined ? [{ heading: H.what, mode: 'replace', value: f.what }] : []), S2.section(steps, core.YOU), q.section],
    log: `Made. ${c.log}${f.log ? ` ${f.log}` : ''}`,
    answer: { said_on: q.day, compared: c.ids, status: g.status, waiting_on: g.waiting },
  };
}
const on2 = (it) => !!(it && it.raw && it.raw.schema === 2);
// His prompt store, as a quote reads it: the root this vault lives in, and his home (prompt-ref.js).
const promptStore = (vaultRoot, home) => { const h = home || os.homedir(); return { root: PR.rootOf(vaultRoot, h), home: h }; };
// What an update also sets on a schema 2 record, or why it isn't taken: the steps give the status (done and dropped by
// close), and opening a closed one clears its closing day.
function updating({ it, changes, sections, core, out, body, hooks }) {
  // A closed record stays on schema 1 for good, and one to be opened again moves first.
  if (core.v2 && !on2(it) && S2.CLOSED.has(it.status) && 'status' in changes && !S2.CLOSED.has(changes.status)) throw S2.refused(`${it.id} is closed, and still on schema 1.`, `Nothing was written. migrate ${it.id} moves it first; then it can be opened.`);
  if (!on2(it)) {
    if (sections.some((s) => s.mode === 'lead')) throw S2.refused(`${it.id} is still on schema 1, which has no summary callout.`, `Nothing was written. migrate ${it.id} moves it first.`);
    return {};
  }
  const gone = sections.find((s) => [SECTIONS.context.heading, SECTIONS.links.heading].includes(s.heading));
  if (gone) throw F.usage(`Schema 2 has no ${gone.heading.replace(/^#+ /, '')} section (--${gone.heading === SECTIONS.links.heading ? 'links' : 'context'}).`, gone.heading === SECTIONS.links.heading ? `Write update ${it.id} --set 'links=["https://…"]'.` : `Write update ${it.id} --stands "…", --what "…" or --log "…".`);
  // Each kind of pointer has its own property; a wrong one names the right one.
  for (const x of changes.records || []) { if (/^https?:\/\//i.test(x)) throw F.usage(`records holds a file or a commit, and "${x}" is a URL.`, 'Put it in links.'); if (/^[A-Z][A-Z0-9]*(-[A-Z][A-Z0-9]*)*-\d+$/.test(x)) throw F.usage(`records holds a file or a commit, and "${x}" is a Linear id.`, 'Put it in linear.'); }
  for (const x of changes.links || []) if (!/^https:\/\/\S+$/.test(x)) throw F.usage(`links holds https URLs, and "${x}" isn't one.`, /^[A-Z][A-Z0-9-]*-\d+$/.test(x) ? 'A Linear id goes in linear.' : 'A file or a commit goes in records.');
  if (changes.team_facing === true && !it.teamFacing) { const why = S2.teamFacingWhy([...it.raw.transcripts, ...it.raw.slack, ...it.raw.entries], hooks, body, it.raw.prompts || []); if (why) throw S2.refused(`${it.id} can't be team-facing: ${why}.`); }
  if ('estimated' in changes) estimates(out, changes.estimated);
  if ('systems' in changes) M.listed('systems', changes.systems || [], it.raw.systems, out.lists, core);
  if (!('status' in changes)) return {};
  const shut = S2.CLOSED.has(it.status);
  if (S2.CLOSED.has(changes.status)) throw F.usage(`status=${changes.status} is close's to set.`, `Write close ${it.id} --as ${changes.status} --evidence "<link>".`);
  if (it.raw.steps.length && !shut) throw F.usage(`status isn't typed on a record with steps: its steps give ${it.raw.computed}.`, `Change a step: step ${it.id} <step> --state <state>.`);
  if (changes.status === 'waiting' && !it.raw.steps.length) throw F.usage("status=waiting isn't typed: a step says who it waits on.", `Write step ${it.id} add --what "…" --who <name>.`);
  if (!shut) return {};
  const g = S2.given(Object.assign({}, it.raw, { status: changes.status }), it.raw.steps, core, '2000-01-01');
  return { status: it.raw.steps.length ? g.status : changes.status, waiting_on: g.waiting, closed: null };
}
const TOKENS = CORE.TOKENS || { dom: 'Dom', inHand: 'in hand' };
const writer = W.makeWriter({
  set: SET, schemaFor, valueFor, updating, creating, closing: (it) => (on2(it) ? { waiting_on: [] } : {}), quiet: ['schema-old'], dataOwner: 'Work Journal', folder: 'open-items', anchor: 'GROUPS.md', idPrefix: 'OI', idWidth: 4,
  // Work Journal's format: the Log is dated lines, newest first; a record's body is its title and four sections.
  logHeading: '## Log', logOrder: 'newest-first',
  createBody: (r) => `\n# ${W.mdText(r.title || r.id)}\n\n## What it is\n\n## Context\n\n## Log\n\n## Links\n`,
  sectionOrder: ['## What it is', '## Context', '## Log', '## Links'],
  // His own words on the card, at the same place on either schema; emptying it is Work Journal's (its `done`).
  kept: S2.FEEDBACK,
  // Work Journal's contract (2026-11-28): every write that changes a schema 2 record stamps changed, a time with its zone; a
  // review stamps reviewed alone (review below). Schema 1 has neither.
  stamp: (verb, of) => (of && of.schema === 2 ? { changed: W.isoZone() } : {}),
  statusKey: 'status', defaultStatus: 'not-started', closedStates: ['done', 'dropped'],
  createdKey: 'created', updatedKey: 'updated', closedKey: 'closed',
  // Closed, nothing waits: a needs that names someone goes back to "in hand" (the core's state rule).
  needsKey: 'needs', needsOnClose: TOKENS.inHand, namesSomeone: (v) => !!String(v).trim() && ![TOKENS.dom, TOKENS.inHand].includes(String(v).trim()),
});
const LIST_KEYS = new Set((CORE.CONTRACTS ? Object.values(CORE.CONTRACTS).flat() : CORE.CONTRACT).filter(([, sp]) => ['refs', 'links', 'sources', 'texts', 'list'].includes(sp.kind)).map(([k]) => k));

// The body's prose (Work Journal, 11-23): What it is is replaced, Context builds up a paragraph at a time, Links
// gains one bullet per --links (a link already there is skipped).
const SECTIONS = { what: { heading: '## What it is', mode: 'replace' }, context: { heading: '## Context', mode: 'append' }, links: { heading: '## Links', mode: 'bullet' } };
const sectionsOf = (flags) => [
  ...(flags.what !== undefined ? [Object.assign({ value: flags.what }, SECTIONS.what)] : []),
  ...(flags.context !== undefined ? [Object.assign({ value: flags.context }, SECTIONS.context)] : []),
  ...(flags.links || []).map((v) => Object.assign({ value: v }, SECTIONS.links)),
];
// What create reads on a schema 2 core, and not before it; and what only schema 1 has.
const NEW_FIELDS = ['one-line', 'workstream', 'systems', 'parent', 'role', 'horizon', 'people', 'agents', 'estimated'];
const NEW_CREATE = [...NEW_FIELDS, 'set', 'step', 'quote', 'who', 'transcripts', 'slack', 'entries', 'prompts', 'via-app', 'compared', 'why', 'stands'];
const OLD_CREATE = ['group', 'needs', 'next', 'owner', 'sources', 'status', 'priority', 'context', 'links', 'evidence', 'source'];
const FIELD_FLAGS = ['title', 'group', 'kind', 'priority', 'needs', 'next', 'due', 'owner', 'team-facing', 'linear', 'from', 'sources', 'routes', 'related', 'his-word', 'status'];
const LISTS = new Set(['linear', 'sources', 'routes', 'related', 'links', 'who', 'to', 'after', 'step', 'people', 'agents', 'estimated', 'systems', 'content']);
const VALUED = new Set(['vault', 'root', 'today', 'set', 'log', 'take', 'evidence', 'source', 'as', 'file', 'undo', 'what', 'context', 'links', 'who', 'to', 'after', 'by', 'state', 'moved-from', 'quote', 'transcripts', 'slack', 'entries', 'prompts', 'supply', 'context-to', 'content', 'batch', 'step', 'compared', 'why', 'stands', ...NEW_FIELDS, ...FIELD_FLAGS.filter((f) => f !== 'team-facing')]);
const SWITCHES = new Set(['json', 'dry-run', 'team-facing', 'via-app', 'help']);
const GLOBAL = ['vault', 'root', 'today', 'json', 'dry-run', 'help'];
// The flags each verb reads: any other is refused, never dropped.
const BY_VERB = {
  create: [...FIELD_FLAGS, ...NEW_CREATE, 'log', 'evidence', 'source', 'what', 'context', 'links'],
  update: ['set', 'log', 'evidence', 'source', 'what', 'context', 'links', 'stands'],
  close: ['as', 'evidence'],
  log: ['log'],
  'order-log': [],
  review: ['log'],
  feedback: ['take', 'log'],
  score: ['why', 'batch'],
  'backfill-changed': [],
  step: ['what', 'who', 'to', 'after', 'by', 'state', 'moved-from', 'log', 'evidence', 'source'],
  render: [],
  cite: ['quote', 'who', 'transcripts', 'slack', 'entries', 'prompts', 'via-app', 'log'],
  migrate: ['supply', 'file', 'context-to', 'content'],
  check: ['file'],
  'next-id': [],
  undo: ['undo', 'batch'],
};
const snake = (f) => f.replace(/-/g, '_');

function parse(argv) {
  const words = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) { words.push(a); continue; }
    const eq = a.indexOf('=');
    const name = eq < 0 ? a.slice(2) : a.slice(2, eq);
    if (SWITCHES.has(name)) { if (eq >= 0) throw F.usage(`--${name} is a switch: it takes no value.`, `Write --${name} alone.`); flags[name] = true; continue; }
    if (name === 'entry') { const value = eq >= 0 ? a.slice(eq + 1) : argv[++i]; if (value === undefined) throw F.usage('--entry needs a value.', 'Write --entry <ref>.'); if ('entries' in flags) throw F.usage('--entry is given twice.', 'Give it once.'); flags.entries = value; continue; } // one entry, by either name
    if (name === 'prompt') { const value = eq >= 0 ? a.slice(eq + 1) : argv[++i]; if (value === undefined) throw F.usage('--prompt needs a value.', 'Write --prompt <ref>.'); if ('prompts' in flags) throw F.usage('--prompt is given twice.', 'Give it once.'); flags.prompts = value; continue; } // one prompt, by either name
    if (!VALUED.has(name)) throw F.usage(`No flag --${name}.`, 'See the head of open-items/write.js for the surface.');
    const value = eq >= 0 ? a.slice(eq + 1) : argv[++i];
    if (value === undefined) throw F.usage(`--${name} needs a value.`, `Write --${name} <value>.`);
    if (name === 'set' || LISTS.has(name)) (flags[name] = flags[name] || []).push(value);
    else if (name in flags) throw F.usage(`--${name} is given twice.`, `Give --${name} once.`);
    else flags[name] = value;
  }
  return { words, flags };
}
// A list property's value may be JSON; any other is as written (a link like [[note]] included).
const valueOf = (key, v) => { const t = String(v); if (LIST_KEYS.has(key) && t.trim().startsWith('[') && !t.trim().startsWith('[[')) { try { return JSON.parse(t); } catch (e) { throw F.usage(`${key}: a list given as JSON must be JSON, and ${t} isn't.`, `Write --set '${key}=["a","b"]', or give one entry.`); } } return t; };

// Scores (his 19:34 correction, 2026-11-28; Work Journal's design): a whole number from 0 to 1000, unique among open records
// (a closed record's blocks no one), with one line of why. Set here only, one or a whole batch, checked whole before anything is
// written; never a change of the card's own: no changed, no updated, no History, and the file keeps its save time.
function scoreVerb(base, ref, rest, flags) {
  const c2 = reader.screenCore(base.root, SET).core;
  const st = reader.readVault(base.root, SET, { core: c2 });
  const spec = new Map(c2.contractsFor ? c2.contractsFor(st.classes)[2] : []).get('score');
  if (!spec) throw new F.CliError('not_available', "The Open Items core this vault runs has no score.", 'Its next release brings it.', F.EXIT.not_available, { reason: 'UNBUILT', owner: F.CLI_OWNER });
  let map;
  if (flags.batch !== undefined) {
    if (ref || rest.length || flags.why !== undefined) throw F.usage('A batch file holds each record\'s score and why.', 'Write score --batch <file.json>.');
    let text;
    try { text = fs.readFileSync(path.resolve(base.cwd || '/', flags.batch), 'utf8'); } catch (e) { throw new F.CliError(e.code === 'ENOENT' ? 'not_found' : 'unreadable', `The score file ${flags.batch} can't be read (${e.code || reader.kindOf(e)}).`, 'Name a file that exists.', e.code === 'ENOENT' ? F.EXIT.not_found : F.EXIT.unreadable); }
    try { map = JSON.parse(text); } catch (e) { throw F.usage('The score file must be JSON.', 'Write {"OI-0123": {"score": 812, "why": "…"}}.'); }
    if (!map || typeof map !== 'object' || Array.isArray(map) || !Object.keys(map).length) throw F.usage('The score file is an object of records.', 'Write {"OI-0123": {"score": 812, "why": "…"}}.');
  } else {
    if (!ref || rest.length !== 1) throw F.usage('score takes one record and its score.', 'Write score OI-0123 812 --why "…", or score --batch <file.json>.');
    map = { [ref]: { score: rest[0], why: flags.why } };
  }
  // Each one whole, then all of them together, before a byte is written.
  const plan = [];
  for (const [id, x] of Object.entries(map)) {
    if (!x || typeof x !== 'object' || Array.isArray(x)) throw F.usage(`${id}: its entry is {"score": n, "why": "…"}.`, 'Nothing was written.');
    const odd = Object.keys(x).filter((k) => !['score', 'why'].includes(k));
    if (odd.length) throw F.usage(`${id}: ${odd.join(', ')} isn't a score's.`, 'An entry has score and why.');
    const it = st.items.find((i) => i.id === id);
    if (!it) throw new F.CliError('not_found', `No record ${id}.`, 'Nothing was written. Name records by their ids.', F.EXIT.not_found);
    if (!it.raw || it.raw.schema !== 2) throw S2.refused(`${id} is on schema 1, which has no score.`, 'Nothing was written.');
    const n = W.checkValue('score', spec, x.score === undefined ? '' : x.score);
    if (n === null || n === undefined) throw F.usage(`${id}: a score is a whole number from 0 to 1000.`, 'Nothing was written.');
    const why = x.why === undefined || x.why === null ? '' : String(x.why);
    if (!why.trim()) throw F.usage(`${id}: a score says why, in one line: --why "…".`, 'Nothing was written.');
    if (/[\r\n\u2028\u2029]/.test(why)) throw F.usage(`${id}: the why is one line.`, 'Nothing was written.');
    if (why.trim().split(/\s+/).length > 40) throw F.usage(`${id}: the why is at most 40 words.`, 'Nothing was written.');
    plan.push({ id, it, score: n, why: why.replace(/\s+/g, ' ').trim(), open: !S2.CLOSED.has(it.raw.status) });
  }
  const scoreOf = (it) => { const v = (st.propsOf(it.path) || {}).score; return Number.isInteger(v) ? v : typeof v === 'string' && /^\d+$/.test(v.trim()) ? Number(v) : null; };
  const named = new Set(plan.map((p) => p.id));
  for (const p of plan.filter((x) => x.open)) {
    const twin = plan.find((q) => q !== p && q.open && q.score === p.score);
    if (twin) throw S2.refused(`${[p.id, twin.id].sort().join(' and ')} both have ${p.score}: a score is unique among open records.`, 'Nothing was written.');
    const held = st.items.find((i) => !named.has(i.id) && i.raw && i.raw.schema === 2 && !S2.CLOSED.has(i.raw.status) && scoreOf(i) === p.score);
    if (held) throw S2.refused(`${held.id} holds ${p.score}, and a score is unique among open records.`, `Nothing was written. Score ${held.id} in the same batch, or give ${p.id} another.`);
  }
  const ids = plan.map((p) => p.id);
  if (base.dryRun) return { code: 0, json: { ok: true, verb: 'score', dry_run: true, would: ids }, text: `score, a dry run: ${ids.length} would be scored.` };
  const batch = plan.length > 1 || flags.batch !== undefined ? `${new Date().toISOString().slice(0, 10)}-${require('crypto').randomBytes(4).toString('hex')}` : null;
  const done = [];
  let last = null;
  for (const p of plan) {
    try { last = writer.amend(Object.assign({}, base, { id: p.id }), { verb: 'score', build: () => ({ changes: { score: p.score, score_why: p.why }, untimed: true, keepMtime: true, noted: batch ? { batch } : undefined }) }); done.push(p.id); } catch (e) {
      const left = ids.slice(done.length + 1);
      const command = batch && done.length ? `open-items-write undo --batch ${batch}` : null;
      const why = e instanceof F.CliError ? e.message : `Something broke inside open-items-write (${reader.kindOf(e)}).`;
      return { code: e instanceof F.CliError ? F.EXIT.errors_found : F.EXIT.internal, json: { ok: false, verb: 'score', batch, done, refused: { id: p.id, message: why }, left, undo_command: command, error: { code: 'refused', message: `Stopped at ${p.id}: ${why}`, hint: command ? `The ones done are put back by ${command}.` : 'Nothing was written.' } }, text: `score: ${done.length} scored; stopped at ${p.id}: ${why}${command ? `\n  undo: ${command}` : ''}` };
    }
  }
  if (!batch) return { code: 0, json: last, text: `score ${ids[0]}: done.\nundo: open-items-write undo --undo '${JSON.stringify(last.undo)}'` };
  const command = `open-items-write undo --batch ${batch}`;
  return { code: 0, json: { ok: true, verb: 'score', batch, done, undo_command: command }, text: `score, batch ${batch}: ${done.length} scored.\n  undo: ${command}` };
}

// Once, for the records moved before the writer stamped: changed from each one's last write in the writer's own log that
// wasn't a review (nor one that didn't land), as one batch that one undo puts back. Stamps nothing else, and writes no History.
function backfillChanged(base, ctx) {
  const st = reader.readVault(base.root, SET, { core: reader.screenCore(base.root, SET).core });
  let lines = [];
  try { lines = fs.readFileSync(path.join(base.dataDir, 'writes.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch (e) { return null; } }).filter(Boolean); } catch (e) { if (e.code !== 'ENOENT') throw e; }
  const failed = new Set(lines.filter((w) => w.verb === 'not-landed').map((w) => `${w.id}|${w.after_sha256}`));
  const lastOf = (id) => lines.filter((w) => w.id === id && !['review', 'not-landed'].includes(w.verb) && !failed.has(`${w.id}|${w.after_sha256}`) && typeof w.at === 'string' && /Z|[+-]\d{2}:?\d{2}$/.test(w.at) && Number.isFinite(Date.parse(w.at))).sort((a, b) => Date.parse(a.at) - Date.parse(b.at)).pop() || null;
  const would = []; const without = []; const already = [];
  for (const it of st.items.filter((x) => x.raw && x.raw.schema === 2).sort((a, b) => a.id.localeCompare(b.id))) {
    const has = st.propsOf(it.path); if (has && typeof has.changed === 'string' && has.changed.trim()) { already.push(it.id); continue; }
    const w = lastOf(it.id); if (w) would.push({ id: it.id, changed: w.at }); else without.push(it.id);
  }
  const said = { without_write: without, already };
  if (base.dryRun) return { code: 0, json: Object.assign({ ok: true, verb: 'backfill-changed', dry_run: true, would }, said), text: `backfill-changed, a dry run: ${would.length} would be stamped; ${without.length} with no write in the log${without.length ? ` (${without.join(', ')})` : ''}; ${already.length} already stamped.` };
  if (!would.length) return { code: 0, json: Object.assign({ ok: true, verb: 'backfill-changed', done: [] }, said), text: 'backfill-changed: nothing to stamp.' };
  const batch = `${new Date().toISOString().slice(0, 10)}-${require('crypto').randomBytes(4).toString('hex')}`;
  const command = `open-items-write undo --batch ${batch}`;
  const done = [];
  for (const x of would) {
    try { writer.amend(Object.assign({}, base, { id: x.id }), { verb: 'backfill-changed', build: () => ({ changes: { changed: x.changed }, untimed: true, keepMtime: true, noted: { batch } }) }); done.push(x.id); } catch (e) {
      const left = would.slice(done.length + 1).map((y) => y.id);
      const why = e instanceof F.CliError ? e.message : `Something broke inside open-items-write (${reader.kindOf(e)}).`;
      return { code: e instanceof F.CliError ? F.EXIT.errors_found : F.EXIT.internal, json: Object.assign({ ok: false, verb: 'backfill-changed', batch, done, refused: { id: x.id, message: why }, left, undo_command: done.length ? command : null, error: { code: 'refused', message: `Stopped at ${x.id}: ${why}`, hint: done.length ? `The ones done are put back by ${command}.` : 'Nothing was written.' } }, said), text: `backfill-changed, batch ${batch}: ${done.length} stamped; stopped at ${x.id}: ${why}${done.length ? `\n  undo: ${command}` : ''}` };
    }
  }
  return { code: 0, json: Object.assign({ ok: true, verb: 'backfill-changed', batch, done, undo_command: command }, said), text: `backfill-changed, batch ${batch}: ${done.length} stamped.\n  undo: ${command}` };
}

// A batch in the file's order: stopped at the first record refused, with what's done, what's left, and the one command
// that puts it all back. A dry run plans every record and names each that would stop it.
function migrateBatch(map, move, dryRun, content) {
  const ids = Object.keys(map);
  // An entry no record of the batch takes is said: a mistyped id would move its record without its content.
  const by = content.size ? { with_content: ids.filter((i) => content.has(i)), without_content: ids.filter((i) => !content.has(i)), content_unused: [...content.keys()].filter((i) => !ids.includes(i)) } : {};
  const spare = (by.content_unused || []).length ? `\n  content no record here takes: ${by.content_unused.join(', ')}` : '';
  if (!ids.length) throw F.usage('The batch file names no record.', 'Write {"OI-0123": {…}}.');
  // What breaks, a refusal or not, stops the batch and is said with it: what moved, what's left, and the one command back.
  const why = (e) => (e instanceof F.CliError ? { message: e.message, hint: e.hint || null, problems: (e.extra || {}).problems } : { message: `Something broke inside open-items-write (${reader.kindOf(e)}).`, hint: 'Tell the Obsidian Dashboard CLI Developer.', internal: true });
  if (dryRun) {
    const would = []; const refused = [];
    for (const id of ids) { try { move(id, map[id], null, true); would.push(id); } catch (e) { refused.push(Object.assign({ id }, why(e))); } }
    const json = Object.assign({ ok: !refused.length, verb: 'migrate', dry_run: true, would, refused }, by);
    if (refused.length) json.error = { code: 'refused', message: `${refused.length} of ${ids.length} would be refused: ${refused.map((r) => r.id).join(', ')}.`, hint: 'Nothing was written. Each says why in refused.' };
    return { code: refused.length ? F.EXIT.errors_found : 0, json, text: `migrate, a dry run: ${would.length} would move${refused.length ? `; ${refused.length} refused:\n${refused.map((r) => `  ${r.id}: ${r.message}`).join('\n')}` : '.'}${spare}` };
  }
  const batch = `${new Date().toISOString().slice(0, 10)}-${require('crypto').randomBytes(4).toString('hex')}`;
  const done = [];
  const command = `open-items-write undo --batch ${batch}`;
  for (const id of ids) {
    try { move(id, map[id], batch, false); done.push(id); } catch (e) {
      const r = Object.assign({ id }, why(e));
      const left = ids.slice(done.length + 1);
      return { code: r.internal ? F.EXIT.internal : F.EXIT.errors_found, json: Object.assign({ ok: false, verb: 'migrate', batch, done, refused: r, left, undo_command: done.length ? command : null, error: { code: r.internal ? 'internal' : 'refused', message: `Stopped at ${id}: ${r.message}`, hint: r.hint } }, by), text: `migrate, batch ${batch}: ${done.length} moved; stopped at ${id}: ${r.message}\n  left: ${left.join(', ') || 'none'}${done.length ? `\n  undo: ${command}` : ''}${spare}` };
    }
  }
  return { code: 0, json: Object.assign({ ok: true, verb: 'migrate', batch, done, left: [], undo_command: command }, by), text: `migrate, batch ${batch}: ${done.length} moved.\n  undo: ${command}${spare}` };
}

/*
 * main(argv, { policy, dataDir, caller, cwd, home, registry }) → { code, json, text }.
 *   policy: a function, as W.standardPolicy makes; dataDir: the data owner's folder for backups and writes.jsonl;
 *   caller: who writes (the entry point's: Work Journal), unless --by names another (policy decides).
 */
function main(argv, ctx) {
  try {
    const { words, flags } = parse(argv);
    const [verb, ref, ...rest] = words;
    if (verb && BY_VERB[verb]) for (const f of Object.keys(flags)) if (!GLOBAL.includes(f) && !BY_VERB[verb].includes(f)) throw F.usage(`${verb} doesn't read --${f}.`, verb === 'update' && FIELD_FLAGS.includes(f) ? `Write update <id> --set ${f.replace(/-/g, '_')}=<value>.` : `${verb} reads: ${BY_VERB[verb].map((x) => '--' + x).join(' ') || 'no flags'}.`);
    let cwd = ctx.cwd;
    if (cwd === undefined) { try { cwd = process.cwd(); } catch (e) { cwd = null; } }
    const env = { cwd, home: ctx.home };
    const w = reader.findVault({ vault: flags.vault, root: flags.root, cwd: env.cwd || '/', registry: ctx.registry });
    if (w.error) throw new F.CliError(w.error.code === 'ambiguous' ? 'ambiguous' : 'not_found', w.error.message, w.error.hint, F.EXIT.not_found);
    const base = { root: w.root, cwd: env.cwd, home: env.home, caller: ctx.caller, today: flags.today, dryRun: !!flags['dry-run'], policy: ctx.policy, dataDir: ctx.dataDir, hooks: ctx.hooks || {} };
    let out;
    switch (verb) {
      case 'create': {
        if (ref) throw F.usage('create takes flags only.', 'Write create --title "…" --group <id> ….');
        // Which schema a new record here is: the vault's own core says.
        const v2 = !!reader.screenCore(w.root, SET).core.v2;
        const wrong = (v2 ? OLD_CREATE : NEW_CREATE).filter((f) => flags[f] !== undefined);
        if (wrong.length) throw F.usage(v2 ? `A new record is schema 2, which has no --${wrong[0]}.` : `--${wrong[0]} is schema 2's, and this vault's Open Items core makes schema 1.`, v2 ? 'See the head of open-items/write.js for what create reads.' : 'The next Open Items release brings schema 2 to every vault.');
        const fields = {};
        for (const f of v2 ? [...FIELD_FLAGS, ...NEW_FIELDS] : FIELD_FLAGS) if (flags[f] !== undefined) fields[snake(f)] = f === 'team-facing' ? true : LISTS.has(f) ? flags[f] : flags[f];
        // A class is set by its own property, as an update sets it: --set urgency=high.
        for (const kv of v2 ? flags.set || [] : []) { const at = kv.indexOf('='); if (at < 1) throw F.usage(`--set wants key=value, not "${kv}".`, 'Write --set urgency=high.'); const key = kv.slice(0, at); if (key in fields) throw F.usage(`${key} is given twice.`, `Give ${key} once.`); fields[key] = valueOf(key, kv.slice(at + 1)); }
        if (fields.team_facing === undefined) fields.team_facing = false;
        out = writer.create(Object.assign(base, { fields, log: flags.log, evidence: flags.evidence, source: flags.source, sections: sectionsOf(flags), flags }));
        break;
      }
      case 'update': {
        const changes = {};
        for (const kv of flags.set || []) {
          const at = kv.indexOf('=');
          if (at < 1) throw F.usage(`--set wants key=value, not "${kv}".`, 'Write --set priority=high.');
          changes[kv.slice(0, at)] = valueOf(kv.slice(0, at), kv.slice(at + 1));
        }
        const sections = sectionsOf(flags);
        if (flags.stands !== undefined) sections.push(S2.stands(flags.stands, flags.today || new Date(Date.now() - new Date().getTimezoneOffset() * 60000).toISOString().slice(0, 10)));
        out = writer.update(Object.assign(base, { id: ref, changes, log: flags.log, evidence: flags.evidence, source: flags.source, sections }));
        break;
      }
      case 'step': {
        const [which, ...more] = rest;
        if (!ref || !which || more.length) throw F.usage('step takes a record and a step.', 'Write step OI-0123 s2 --state done, or step OI-0123 add --what "…" --who <name>.');
        const words = [flags.log, flags.evidence ? `evidence: ${flags.evidence}` : null, flags.source ? `source: ${flags.source}` : null].filter(Boolean).join('; ');
        out = writer.amend(Object.assign(base, { id: ref }), { verb: 'step', act: { evidence: flags.evidence, source: flags.source }, build: ({ it, core, out: read, fm, date }) => {
          S2.need(it, core, 'step');
          const c = S2.changeStep({ it: Object.assign({}, it, { rawSteps: fm.steps }), core, date, ref: which, flags, classes: read && read.classes });
          const w = S2.stepsWrite({ it, core, steps: c.steps, date });
          return { changes: w.changes, sections: w.sections, log: words || null, answer: { step: c.step, status: w.given.status, waiting_on: w.given.waiting, next_step: w.given.next } };
        } });
        break;
      }
      case 'migrate': {
        if (flags['context-to'] !== undefined && flags['context-to'] !== 'history') throw F.usage(`--context-to is history, not "${flags['context-to']}".`, 'Write --context-to history.');
        if (rest.length || (ref && flags.file) || (!ref && !flags.file)) throw F.usage('migrate takes one id, or a batch file.', "Write migrate OI-0123 --supply '<json>', or migrate --file <batch.json>.");
        const json = (text, what) => { let v; try { v = JSON.parse(text); } catch (e) { throw F.usage(`${what} must be JSON.`, 'Write an object.'); } if (!v || typeof v !== 'object' || Array.isArray(v)) throw F.usage(`${what} must be a JSON object.`, 'Write an object.'); return v; };
        // The data owner's content files, each entry by its record's id; one id in two entries is refused.
        const content = new Map();
        for (const name of flags.content || []) {
          let text;
          try { text = fs.readFileSync(path.resolve(env.cwd || '/', name), 'utf8'); } catch (e) { throw new F.CliError(e.code === 'ENOENT' ? 'not_found' : 'unreadable', `The content file ${name} can't be read (${e.code || reader.kindOf(e)}).`, 'Name a content file that exists.', e.code === 'ENOENT' ? F.EXIT.not_found : F.EXIT.unreadable); }
          let j;
          try { j = JSON.parse(text); } catch (e) { throw F.usage(`The content file ${name} must be JSON.`, 'Nothing was written.'); }
          for (const e of C.entriesOf(j, name)) { if (content.has(e.id)) throw F.usage(`${e.id} has a content entry twice (the second in ${name}).`, 'Keep one.'); content.set(e.id, e); }
        }
        const move = (id, supplied, batch, dryRun) => writer.rewrite(Object.assign({}, base, { id, dryRun }), { verb: 'migrate', build: (x) => {
          const p = M.plan(Object.assign({}, x, { supplied, contextTo: flags['context-to'], hooks: ctx.hooks || {}, vault: path.basename(w.root), content: content.get(id) }));
          return { fm: p.fm, body: p.body, noted: Object.assign(batch ? { batch } : {}, { moved: p.accounting }), answer: Object.assign({ accounting: p.accounting, team_facing_dropped: p.teamFacingDropped || undefined }, batch ? { batch } : {}) };
        } });
        if (!flags.file) { out = move(ref, json(flags.supply === undefined ? '' : flags.supply, '--supply'), null, base.dryRun); break; }
        if (flags.supply !== undefined) throw F.usage('A batch file holds what each record is supplied.', 'Leave --supply out.');
        let text;
        try { text = fs.readFileSync(path.resolve(env.cwd || '/', flags.file), 'utf8'); } catch (e) { throw new F.CliError(e.code === 'ENOENT' ? 'not_found' : 'unreadable', `The batch file ${flags.file} can't be read (${e.code || reader.kindOf(e)}).`, 'Name a batch file that exists.', e.code === 'ENOENT' ? F.EXIT.not_found : F.EXIT.unreadable); }
        return migrateBatch(json(text, 'The batch file'), move, base.dryRun, content);
      }
      case 'cite':
        if (!ref || rest.length) throw F.usage('cite takes one id.', 'Write cite OI-0123 --quote "…" --who <name> --transcripts <ref>.');
        out = writer.amend(Object.assign(base, { id: ref }), { verb: 'cite', build: ({ it, core, date }) => {
          S2.need(it, core, 'cite', { closedToo: true });
          const q = S2.quote({ it, core, date, flags, stands: ctx.hooks && ctx.hooks.quoteStands, placeOf: ctx.hooks && ctx.hooks.placeOf, teamFacing: it.teamFacing, prompt: promptStore(w.root, env.home), isHis: ctx.hooks && ctx.hooks.promptIsHis });
          return { changes: q.changes, sections: [q.section], log: flags.log || null, note: 'that quote is already there', answer: { said_on: q.day } };
        } });
        break;
      case 'review':
        // Read and found as it stands: reviewed stamped, one History line; nothing it says changes, so changed and updated stay.
        if (rest.length) throw F.usage('review takes one id.', 'Write review OI-0123 [--log "<what was checked>"].');
        out = writer.amend(Object.assign(base, { id: ref }), { verb: 'review', build: ({ it, core }) => { S2.need(it, core, 'review', { closedToo: true }); return { changes: { reviewed: W.isoZone() }, log: `Reviewed.${flags.log ? ` ${String(flags.log).replace(/\s+/g, ' ').trim()}` : ''}`, untimed: true }; } });
        break;
      case 'feedback': {
        // His words are only ever taken whole, the ones read: by their hash, so a word he typed since stops it.
        if (!ref || rest.length) throw F.usage('feedback takes one id.', 'Write feedback OI-0123, then feedback OI-0123 --take <its sha256>.');
        const hashOf = (t) => require('crypto').createHash('sha256').update(t).digest('hex');
        if (flags.take === undefined) {
          const st = reader.readVault(w.root, SET, { core: reader.screenCore(w.root, SET).core });
          const it = st.items.find((x) => x.id === ref);
          if (!it) throw new F.CliError('not_found', `No record ${ref}.`, 'Name a record by its id, as the CLI lists it.', F.EXIT.not_found);
          const r = W.splitRecord(fs.readFileSync(path.join(w.root, it.path), 'utf8'));
          const c = r && !r.mixed ? W.cutKept(r.body, S2.FEEDBACK) : { why: 'its file has no properties block Obsidian reads' };
          if (c.why) throw S2.refused(`${ref}: ${c.why}.`, 'Nothing was read. Work Journal reads the card by hand.');
          out = { ok: true, verb: 'feedback', id: ref, has_section: c.text !== null, has_words: c.text !== null && /[^ \t\n]/.test(c.text.split('\n').slice(1).join('\n')), sha256: c.text === null ? null : hashOf(c.text) };
          return { code: 0, json: out, text: `feedback ${ref}: ${!out.has_section ? 'no section' : out.has_words ? `his words wait (sha256 ${out.sha256})` : 'empty'}.` };
        }
        if (!/^[0-9a-f]{64}$/.test(String(flags.take))) throw F.usage('--take wants the sha256 of his section, as feedback <id> answers it.', `Write feedback ${ref} first.`);
        out = writer.amend(Object.assign(base, { id: ref }), { verb: 'feedback', build: ({ kept }) => {
          if (kept === null) throw S2.refused(`${ref} has no "## Your feedback" section.`, 'Nothing was written.');
          // Only spaces and blank lines under its heading: nothing of his to take, and History stays true.
          if (!/[^ \t\n]/.test(kept.split('\n').slice(1).join('\n'))) return { note: 'his section has no words in it' };
          if (hashOf(kept) !== flags.take) throw new F.CliError('busy', `${ref}: his feedback has changed since it was read.`, `Nothing was written. Read it again (feedback ${ref}) and take what's there now.`, F.EXIT.unreadable, { retriable: true });
          return { kept: S2.FEEDBACK.empty, log: `Took your feedback.${flags.log ? ` ${String(flags.log).replace(/\s+/g, ' ').trim()}` : ''}` };
        } });
        break;
      }
      case 'score': return scoreVerb(base, ref, rest, flags);
      case 'backfill-changed': {
        if (ref || rest.length) throw F.usage('backfill-changed takes no record: it stamps every one that has no changed.', 'Write backfill-changed [--dry-run].');
        return backfillChanged(base, ctx);
      }
      case 'render':
        if (rest.length) throw F.usage('render takes one id.', 'Write render OI-0123.');
        out = writer.amend(Object.assign(base, { id: ref }), { verb: 'render', build: ({ it, core }) => { S2.need(it, core, 'render', { closedToo: true }); return { sections: [S2.section(it.raw.steps, core.YOU)], note: 'Steps already reads as its property' }; } });
        break;
      case 'close': out = writer.close(Object.assign(base, { id: ref, as: flags.as, evidence: flags.evidence })); break;
      case 'order-log':
        if (rest.length) throw F.usage('order-log takes one id.', 'Write order-log OI-0123.');
        out = writer.orderLog(Object.assign(base, { id: ref }));
        break;
      case 'log': out = writer.log(Object.assign(base, { id: ref, line: rest.length ? [ref, ...rest].slice(1).join(' ') : flags.log })); break;
      case 'check': {
        if (!flags.file) { out = writer.check(Object.assign(base, { id: ref })); break; }
        let text;
        try { text = fs.readFileSync(path.resolve(env.cwd || '/', flags.file), 'utf8'); } catch (e) { throw new F.CliError(e.code === 'ENOENT' ? 'not_found' : 'unreadable', `The draft ${flags.file} can't be read (${e.code || reader.kindOf(e)}).`, 'Name a draft file that exists.', e.code === 'ENOENT' ? F.EXIT.not_found : F.EXIT.unreadable); }
        out = writer.check(Object.assign(base, { text }));
        break;
      }
      case 'next-id': out = { ok: true, next_id: writer.nextId(base) }; break;
      case 'undo': {
        if (flags.batch !== undefined) {
          if (flags.undo !== undefined || ref) throw F.usage('undo takes one write, or a batch.', 'Write undo --batch <id>.');
          out = writer.undoBatch(Object.assign(base, { batch: flags.batch }));
          break;
        }
        let u;
        try { u = JSON.parse(flags.undo || ''); } catch (e) { throw F.usage('undo wants the undo a write answered, as JSON.', "Write undo --undo '<json>'."); }
        out = writer.undo(Object.assign(base, { undo: u }));
        break;
      }
      default: throw F.usage(`No verb "${verb || ''}".`, 'Verbs: create, update, close, log, step, cite, render, review, feedback, score, migrate, backfill-changed, order-log, check, next-id, undo.');
    }
    // check answers what the core says; every other verb, what it did.
    if (verb === 'check') {
      const n = out.problems.length;
      return { code: 0, json: out, text: `check ${out.id || out.path}: ${n ? `${n} ${n === 1 ? 'problem' : 'problems'}: ${out.problems.map((p) => `${p.key ? p.key + ' ' : ''}${p.rule} (${p.level})`).join('; ')}` : 'no problems'}.` };
    }
    if (out.batch && out.verb === 'undo') return { code: 0, json: out, text: out.dry_run ? `undo of batch ${out.batch}: a dry run; it would put back ${out.would.length}: ${out.would.join(', ')}.` : `undo of batch ${out.batch}: ${out.undone.length} put back as they were: ${out.undone.join(', ')}.` };
    if (out.unchanged) return { code: 0, json: out, text: `${out.verb} ${out.id}: ${out.note || 'already in order'}; nothing written.` };
    const text = out.dry_run ? `${out.verb} ${out.id}: a dry run; nothing written.${out.text ? '\n' + out.text : ''}` : out.next_id ? out.next_id : `${out.verb} ${out.id || out.path}: done${out.warnings && out.warnings.length ? ` (warnings: ${out.warnings.map((p) => `${p.key || ''} ${p.rule}`).join(', ')})` : ''}.${out.undo ? `\nundo: open-items-write undo --undo '${JSON.stringify(out.undo)}'` : ''}`;
    return { code: 0, json: out, text };
  } catch (e) {
    if (!(e instanceof F.CliError)) e = new F.CliError('internal', `Something broke inside open-items-write (${reader.kindOf(e)}${e && e.message ? ': ' + e.message : ''}).`, 'Tell the Obsidian Dashboard CLI Developer.', F.EXIT.internal);
    const { owner, ...extra } = e.extra || {};
    const error = F.owned(Object.assign({ code: e.code, message: e.message, hint: e.hint || null, retriable: false }, extra), owner || (e.code === 'internal' ? F.CLI_OWNER : null));
    return { code: e.exit, json: { ok: false, error }, text: `open-items-write: ${e.message}${error.hint ? '\n  next: ' + error.hint : ''}` };
  }
}

const VERSION = '0.4.0';

module.exports = { writer, main, SET, VERSION };
