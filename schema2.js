'use strict';
/*
 * Schema 2's own rules for the open-items writer (Work Journal's answers of 2026-11-25; WRITER-V2.md). Pure: it reads
 * no file and writes none. What a step, a status or a waiting list means is the vault's core's: this only changes the
 * list of steps and asks the core what it gives.
 */

const reader = require('../_data-layer/reader.js');
const F = require('../_data-layer/frame.js');
const { Lines } = require('../_data-layer/writer.js');
const { whenOf, callout } = require('../_data-layer/cite.js');
const { renderSteps } = require('./steps-section.js');
const PR = require('./prompt-ref.js');

const { CliError, usage, EXIT } = F;
const OWNER = 'Work Journal';
const refused = (message, hint) => new CliError('refused', message, hint || 'Nothing was written.', EXIT.errors_found, { owner: OWNER });
const CLOSED = new Set(['done', 'dropped']);
const HEADINGS = { what: '## What it is', steps: '## Steps', evidence: '## Evidence', history: '## History', folded: '## Folded in and related' };
// Where he types (2026-11-25): from this line to the line "## What it is", whatever is between.
const FEEDBACK = { heading: '## Your feedback', before: HEADINGS.what, empty: '## Your feedback\n\n' };
const SECTION_ORDER = [HEADINGS.what, HEADINGS.steps, HEADINGS.evidence, HEADINGS.history, HEADINGS.folded];
// Never a caller's to set: the writer stamps them, or the steps give them.
const STAMPED = ['updated', 'changed', 'reviewed', 'score', 'score_why', 'closed', 'steps', 'waiting_on', 'cssclasses'];
const STAMPED_HINT = { score: 'Set it with score <id> <0-1000> --why "…", or score --batch: a score is unique among open records.', score_why: 'score sets it, with the score.', changed: 'The writer stamps it on every write but a review (backfill-changed puts in a past one).', reviewed: 'review stamps it.', steps: 'Steps are written by step (and render).', waiting_on: 'The steps say who it waits on: change a step.', updated: 'The writer stamps it.', closed: 'close stamps it.', cssclasses: 'The writer sets it.' };

// A schema 2 record in a vault whose core reads schema 2, still open; or why not.
function need(it, core, verb, { closedToo = false } = {}) {
  if (!core.v2) throw new CliError('not_available', `The Open Items core this vault runs doesn't hold schema 2, which ${verb} writes.`, 'The next Open Items release brings it, and the kit puts that in every vault.', EXIT.not_available, { reason: 'UNBUILT', owner: F.CLI_OWNER });
  if (!it.raw || it.raw.schema !== 2) throw refused(`${it.id} is still on schema 1, and ${verb} writes schema 2.`, `Nothing was written. migrate ${it.id} moves it first.`);
  if (!closedToo && CLOSED.has(it.status)) throw refused(`${it.id} is closed (${it.status}).`, `Nothing was written. Reopen it first: update ${it.id} --set status=in-progress --evidence "<why>".`);
}

// The steps as the core would have them, or why they can't be written: nothing is ever formatted with a problem in it.
function problemsText(problems, steps, core) {
  return problems.map((p) => `${p.index >= 0 && steps[p.index] ? `step ${steps[p.index].id || p.index + 1}: ` : ''}${core.RULES[p.rule] ? core.RULES[p.rule].says : p.rule} (${p.rule})`).join('; ');
}
function stepsLines(steps, core, id) {
  let lines;
  try { lines = core.v2.steps.format(steps); } catch (e) { throw refused(`${id}'s steps can't be written: ${e.message}.`); }
  const back = reader.YAML.parse(`steps:\n${lines.join('\n')}`, null, { logLevel: 'error' });
  const parsed = core.v2.steps.parse(lines.length ? back.steps : []);
  if (parsed.problems.length) throw refused(`${id}'s steps would be out of shape: ${problemsText(parsed.problems, parsed.steps, core)}.`);
  if (JSON.stringify(parsed.steps) !== JSON.stringify(steps)) throw new CliError('internal', `${id}'s steps wouldn't read back as they were written.`, 'Nothing was written. Tell the Obsidian Dashboard CLI Developer.', EXIT.internal);
  return new Lines(lines);
}

// What the core says of this record with these steps: its status and who it waits on.
function given(raw, steps, core, date) {
  const [y, m, d] = date.split('-').map(Number);
  const today = new Date(y, m - 1, d).getTime();
  const x = core.v2.derive(Object.assign({}, raw, { steps, stepProblems: [] }), today);
  return { status: x.computed, waiting: x.waiting.slice(), next: x.next ? x.next.id : null };
}
const section = (steps, you) => ({ heading: HEADINGS.steps, mode: 'lines', value: renderSteps(steps, { you }) });

// What a list of steps sets on its record: the property, the status and waiting_on it gives, and the section.
function stepsWrite({ it, core, steps, date }) {
  const g = given(it.raw, steps, core, date);
  const changes = { steps: stepsLines(steps, core, it.id) };
  if (!CLOSED.has(it.status)) {
    if (g.status !== it.raw.rawStatus) changes.status = g.status;
    if (JSON.stringify(g.waiting) !== JSON.stringify(it.raw.storedWaiting)) changes.waiting_on = g.waiting;
  }
  return { changes, sections: [section(steps, core.YOU)], given: g };
}

// The day a state changed: today, or the day its source names. Never later than today.
function movedDay(from, date) {
  if (from === undefined) return date;
  const w = whenOf(from);
  if (w.why) throw usage(`--moved-from can't date it: ${w.why}.`, 'Give a Slack permalink, or a transcript ref whose folder names one day.');
  if (w.day > date) throw usage(`--moved-from is ${w.day}, later than today (${date}).`, 'Nothing was written.');
  return w.day;
}

// A concept the classes list, by its id or its label: an idea, never someone.
const conceptIn = (classes, n) => { const c = (classes || []).find((x) => x.id === 'concepts'); const t = String(n).trim().toLowerCase(); return c ? c.values.find((x) => x.id.toLowerCase() === t || x.label.toLowerCase() === t) || null : null; };
function noConcept(classes, names) { for (const n of names) if (conceptIn(classes, n)) throw usage(`"${n}" is a concept, and a step is with a person or an agent.`, 'Name who does it; a concept goes in concepts.'); }

const clean = (list) => [...new Set(list.map((x) => String(x).trim()).filter(Boolean))];
const listOf = (v) => (v === undefined ? undefined : v.length === 1 && String(v[0]).trim() === 'none' ? [] : clean(v));
const dayOf = (v, core) => {
  if (v === undefined) return undefined;
  if (v === 'none') return '';
  if (core.DataCore.parseDate(v) === null || !/^\d{4}-\d{2}-\d{2}$/.test(v)) throw usage(`--by wants a real date like 2026-12-01, not "${v}".`, 'Write --by 2026-12-01, or --by none.');
  return v;
};
function stateOf(v, core, allowed) {
  if (v === undefined) return undefined;
  const all = allowed || core.v2.steps.STATES;
  if (!all.includes(v)) throw usage(`--state is ${all.join(', ')}, not "${v}".`, `Write --state ${all[0]}.`);
  return v;
}

// One step added to a list: the next id, never one used before.
function addStep(steps, { what, who, to, after, by, state }, core) {
  if (what === undefined || !String(what).trim()) throw usage('A step needs its words: what.', 'Write step OI-0123 add --what "<the step>" --who <name>.');
  if (!who || !who.length) throw usage('A step needs who it is with: who.', 'Write --who Dom, a person or an agent.');
  const s = { id: `s${steps.reduce((m, x) => Math.max(m, Number((/^s(\d+)$/.exec(x.id) || [])[1] || 0)), 0) + 1}`, state: stateOf(state, core, core.v2.steps.STATES.filter((x) => !CLOSED.has(x))) || 'todo', who, to: to || [], what: String(what), after: after || [], by: by || '', moved: '', extra: [] };
  return { steps: checkNew([...steps, s], s, core), step: s.id };
}
// A step given as JSON (create's): its own keys only. The writer sets its id, and moved is never typed.
function stepFrom(text, core) {
  let j;
  try { j = JSON.parse(text); } catch (e) { throw usage('--step is JSON.', 'Write --step \'{"what":"…","who":["Dom"]}\'.'); }
  if (!j || typeof j !== 'object' || Array.isArray(j)) throw usage('--step is a JSON object.', 'Write --step \'{"what":"…","who":["Dom"]}\'.');
  const bad = Object.keys(j).filter((k) => !['what', 'who', 'to', 'after', 'by', 'state'].includes(k));
  if (bad.length) throw usage(`--step takes what, who, to, after, by and state, not ${bad.join(', ')}.`, 'The writer sets the rest.');
  const names = (v) => (v === undefined ? undefined : clean([].concat(v)));
  return { what: j.what, who: names(j.who), to: names(j.to), after: names(j.after), by: dayOf(j.by === undefined ? undefined : String(j.by), core), state: j.state };
}

// step <id> add …, or step <id> <step> …: the new list of steps, and what it did.
function changeStep({ it, core, date, ref, flags, classes }) {
  const old = core.v2.steps.parse(rawSteps(it));
  if (old.problems.length) throw refused(`${it.id}'s steps have problems, so none can be changed by the writer: ${problemsText(old.problems, old.steps, core)}.`, `Nothing was written. ${OWNER} fixes them by hand first (check ${it.id} names them).`);
  const steps = old.steps.map((s) => Object.assign({}, s));
  const by = dayOf(flags.by, core);
  const who = listOf(flags.who);
  const to = listOf(flags.to);
  const after = listOf(flags.after);
  noConcept(classes, [...(who || []), ...(to || [])]);
  if (flags.what !== undefined && !String(flags.what).trim()) throw usage('--what is never empty.', 'Write --what "<the step>".');
  if (ref === 'add') {
    if (flags['moved-from'] !== undefined) throw usage('--moved-from dates a change of state, and making a step changes none.', 'Leave it out.');
    if (flags.what === undefined) throw usage('step add needs --what.', 'Write step OI-0123 add --what "<the step>" --who <name>.');
    if (!who || !who.length) throw usage('step add needs --who.', 'Write --who Dom, a person or an agent.');
    return addStep(steps, { what: flags.what, who, to, after, by, state: flags.state }, core);
  }
  const s = steps.find((x) => x.id === ref);
  if (!s) throw new CliError('not_found', `${it.id} has no step ${ref || '(none named)'}.`, `Its steps: ${steps.map((x) => x.id).join(', ') || 'none'}. Add one: step ${it.id} add --what "…" --who <name>.`, EXIT.not_found);
  const state = stateOf(flags.state, core);
  if ([state, flags.what, who, to, after, by].every((x) => x === undefined)) throw usage('step has nothing to change.', `Write step ${it.id} ${ref} --state done, or --what, --who, --to, --after or --by.`);
  const turned = state !== undefined && state !== s.state;
  if (flags['moved-from'] !== undefined && !turned) throw usage('--moved-from dates a change of state, and this changes none.', 'Give --state too, or leave it out.');
  if (who !== undefined && !who.length) throw usage('A step always has someone: --who is never none.', 'Write --who <name>.');
  if (flags.what !== undefined) s.what = String(flags.what);
  if (who !== undefined) s.who = who;
  if (to !== undefined) s.to = to;
  if (after !== undefined) s.after = after;
  if (by !== undefined) s.by = by;
  if (state !== undefined) s.state = state;
  if (turned) s.moved = movedDay(flags['moved-from'], date);
  return { steps: checkNew(steps, s, core), step: s.id };
}
function checkNew(steps, s, core) {
  if (s.state === 'sent' && !s.to.length) throw usage(`A step that's sent says who to: give --to.`, 'Write --state sent --to <name>.');
  if (s.state === 'scheduled' && !s.by) throw usage(`A step that's scheduled says for when: give --by.`, 'Write --state scheduled --by 2026-12-01.');
  for (const a of s.after) if (!steps.some((x) => x.id === a)) throw usage(`There's no step ${a} for ${s.id} to come after.`, `Its steps: ${steps.map((x) => x.id).join(', ')}.`);
  return steps;
}
// The steps as the file has them, unparsed: what the core read is the item's own, and its problems are its own too.
const rawSteps = (it) => it.rawSteps;

/* ── A quote ── */

const SOURCES = ['transcripts', 'slack', 'entries', 'prompts'];
// Where one person's words are another's to share: only his own are quoted from these.
const PRIVATE_PLACE = /(^|\/)(1-on-1s|huddles)\//i;

/*
 * What a quote writes: its callout under Evidence and its source in the record's property, or why not. `stands` is the
 * data owner's check that the words are on that line: it's given the ref and the words, and answers true, or why not.
 * Its own errors say nothing here, since they could hold a transcript's words. A prompt of his (`prompts`) also needs
 * `prompt`: { root, home } of the vault, and `isHis`, the data owner's check of the file's header; the writer reads that
 * one file itself too, for its header and the line, and both must say yes. It never goes on a team-facing record, and
 * every write that adds one sets team_facing: false.
 */
function quote({ it, core, date, flags, stands, placeOf: namedBy, teamFacing, prompt, isHis }) {
  const kinds = SOURCES.filter((k) => flags[k] !== undefined);
  if (!kinds.length) throw usage('A quote names its source: --transcripts, --slack, --entries or --prompts.', 'Write --transcripts "<vault>:<path>#L<line>".');
  if (kinds.length > 1) throw usage('A quote has one source.', 'Cite each in its own call.');
  const [kind] = kinds;
  const ref = String(flags[kind]).trim();
  const words = flags.quote === undefined ? '' : String(flags.quote);
  if (!words.trim()) throw usage('A quote needs its words: --quote.', 'Write --quote "<the words, as said>".');
  if (/[\n\r\u0085\u2028\u2029]/.test(words)) throw usage('A quote holds no line break: cite one passage at a time.', 'Nothing was written.');
  const who = flags.who && flags.who.length === 1 ? String(flags.who[0]).trim() : '';
  if (!who) throw usage('A quote needs who said it, one name: --who.', 'Write --who <name>.');
  if (flags['via-app'] && kind !== 'slack') throw usage('--via-app is for a Slack message posted through his app.', 'Leave it out.');
  if (teamFacing) throw refused(`${it.id} is team-facing, and no quote goes on a team-facing record.`);
  const spec = new Map(core.CONTRACTS[2]).get(kind);
  if (kind === 'prompts' && !spec) throw new CliError('not_available', "The Open Items core this vault runs doesn't hold prompts, a quote's source in his prompt store.", 'The next Open Items release brings it.', EXIT.not_available, { reason: 'UNBUILT', owner: F.CLI_OWNER });
  // His prompt: his words alone, in his root's own store (prompt-ref.js), checked before the general shape of a ref.
  if (kind === 'prompts' && who !== core.YOU) throw refused(`A prompt is his own words: --who is ${core.YOU}.`);
  const pr = kind === 'prompts' ? PR.parse(ref, prompt && prompt.root) : null;
  if (pr && pr.why) throw usage(`--prompts isn't one of his prompts here: ${pr.why}.`, 'Write --prompts "<Root>:<store>/<YYYY-MM-DD>/<file>.md#L<line>".');
  if (spec && spec.pattern && !spec.pattern.test(ref)) throw usage(`--${kind} isn't a ${kind} ref.`, kind === 'slack' ? 'Give a Slack permalink.' : 'Write <vault>:<path>#L<line>, with @<chunk> when there is one.');
  const parsed = kind === 'slack' ? null : core.v2.refs.parse(ref);
  if (kind !== 'slack' && (!parsed || parsed.line === null)) throw usage('A quote names the line it stands on.', 'Write <vault>:<path>#L<line>.');
  if (kind === 'entries' && who !== core.YOU) throw refused(`A journal line is his own words: --who is ${core.YOU}.`);
  if (parsed && PRIVATE_PLACE.test(`${parsed.path}`) && who !== core.YOU) throw refused(`From a 1-on-1 or a huddle only ${core.YOU}'s own words are quoted.`);
  const when = whenOf(ref);
  if (when.why) throw usage(`The quote can't be dated: ${when.why}.`, 'Nothing was written.');
  if (when.day > date) throw usage(`The quote is dated ${when.day}, later than today (${date}).`, 'Nothing was written.');
  if (typeof stands !== 'function') throw refused("This entry point gives no check that a quote stands on its line, so none is taken.");
  if (pr) {
    // The writer's own look, at the one file by its exact path: its header is his, and the words are on the line.
    const got = PR.read(prompt.home, pr);
    if (got.why) throw refused(`The prompt can't be quoted: ${got.why}.`);
    const own = PR.check(got.text, pr.line, words);
    if (own !== true) throw refused(`The prompt can't be quoted: ${own}.`);
    // And the data owner's: its own reading of the header.
    if (typeof isHis !== 'function') throw refused("This entry point gives no check of a prompt's header, so no prompt is quoted.");
    let his;
    try { his = isHis({ ref, root: pr.root, path: pr.rel, line: pr.line, id: it.id }); } catch (e) { throw refused("The check of the prompt's header didn't run."); }
    if (his !== true) throw refused(typeof his === 'string' && his.trim() && his.trim().length <= 120 && !/[\n\r]/.test(his) ? `The prompt isn't his to quote: ${his.trim()}.` : "The check of the prompt's header didn't say it's his.");
  }
  let held;
  try { held = stands({ kind, ref, words, who, id: it.id }); } catch (e) { throw refused("The check that the quote stands on its line didn't run."); }
  if (held !== true) throw refused(typeof held === 'string' && held.trim() ? `The quote doesn't stand: ${held.trim()}.` : "The check didn't say the quote stands on its line.");
  // A prompt has no link: the store isn't a vault, and Obsidian can't open it.
  const url = kind === 'slack' ? ref : pr ? null : core.v2.refs.url(ref);
  // Where it stands, as a place: the data owner's own name for it when it gives one, else the meeting and line.
  let said = null;
  try { const n = typeof namedBy === 'function' ? namedBy({ kind, ref }) : null; if (typeof n === 'string' && n.trim() && n.trim().length <= 60 && !/[\n\r]/.test(n)) said = n.trim(); } catch (e) { /* its own name is a nicety */ }
  const label = said || (pr ? PR.label(pr) : kind === 'slack' ? 'Slack' : `${kind === 'entries' ? 'Journal' : placeOf(parsed.path)}, line ${parsed.line}`);
  // He reads the card, so he is "You" on it; the check had his name.
  const c = callout({ who: who === core.YOU ? 'You' : who, day: when.day, label, url, words, viaApp: !!flags['via-app'], plain: !!pr });
  if (c.why) throw refused(`The quote can't be written: ${c.why}.`);
  const have = it.raw ? it.raw[kind] : [];
  // A core that knows a kind reads it as a list; one that doesn't would drop what the card has, so nothing is written.
  if (!Array.isArray(have)) throw new CliError('not_available', `The Open Items core this vault runs doesn't read ${kind} on ${it.id}.`, 'The next Open Items release brings it.', EXIT.not_available, { reason: 'UNBUILT', owner: F.CLI_OWNER });
  const add = have.includes(ref) ? {} : { [kind]: [...have, ref] };
  return { changes: pr && Object.keys(add).length ? Object.assign(add, { team_facing: false }) : add, section: { heading: HEADINGS.evidence, mode: 'block', value: c.lines }, day: when.day };
}
// A meeting as a place: its own folder, without the date and the folders above ("Weekly", not "syncs/weekly").
const placeOf = (p) => { const parts = p.split('/').slice(0, -1).filter((x) => !/^(\d{2}-\d{2}-\d{2}|\d{4}-\d{2}-\d{2}.*)$/.test(x)); const last = parts[parts.length - 1] || 'transcript'; return last.charAt(0).toUpperCase() + last.slice(1); };

/* ── Where it stands ── */

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
// The summary callout under the title, stamped with the day it's written.
function stands(text, date) {
  // Each of its lines is a line of the callout.
  const t = String(text === undefined || text === null ? '' : text).split(/\r?\n/).map((l) => l.replace(/\s+/g, ' ').trim()).filter(Boolean);
  if (!t.length) throw usage('--stands is never empty.', 'Write --stands "<where it stands>".');
  const [y, m, d] = date.split('-').map(Number);
  return { heading: 'the summary', mode: 'lead', value: [`> [!summary] Where it stands · ${d} ${MONTHS[m - 1]} ${y}`, ...t.map((l) => `> ${l}`)] };
}

/* ── The fold check ── */

// Computed, never declared: every item the core finds near enough has to be named, with one why; none is taken only
// when there are none. Answers the log's words and the ids compared.
function fold({ core, out, date, ask, compared, why }) {
  if (typeof core.v2.near !== 'function') throw new CliError('not_available', "The Open Items core this vault runs doesn't hold near, which the fold check asks.", 'The next Open Items release brings it.', EXIT.not_available, { reason: 'UNBUILT', owner: F.CLI_OWNER });
  const [y, m, d] = date.split('-').map(Number);
  const must = core.v2.near(out.items.map((x) => x.raw), ask, new Date(y, m - 1, d).getTime()).filter((x) => x.over).map((x) => x.item.id);
  const see = must.length ? `Near enough to answer for: ${must.join(', ')}.` : 'Nothing is near enough to answer for.';
  if (compared === undefined || !String(compared).trim()) throw usage(`create needs --compared: what this might repeat. ${see}`, must.length ? `Look at each, then write --compared ${must.join(',')} --why "<why it stands alone>", or add to one of them instead.` : 'Write --compared none.');
  const given = String(compared).trim();
  if (given === 'none') {
    if (must.length) throw refused(`--compared none, but ${must.join(', ')} ${must.length === 1 ? 'is' : 'are'} near enough to answer for.`, `Look at each, then write --compared ${must.join(',')} --why "<why it stands alone>", or add to one of them instead.`);
    return { ids: [], log: 'Compared with nothing: none is near.' };
  }
  const ids = [...new Set(given.split(',').map((x) => x.trim().toUpperCase()).filter(Boolean))];
  const strange = ids.filter((x) => !out.items.some((it) => it.id.toUpperCase() === x));
  if (strange.length) throw usage(`--compared names ${strange.join(', ')}, which no record is.`, see);
  const missing = must.filter((x) => !ids.includes(x.toUpperCase()));
  if (missing.length) throw refused(`--compared leaves out ${missing.join(', ')}, near enough to answer for.`, `Look at ${missing.length === 1 ? 'it' : 'each'}, then name ${missing.length === 1 ? 'it' : 'them'} too.`);
  const said = String(why === undefined ? '' : why).replace(/\s+/g, ' ').trim();
  if (!said) throw usage('--compared needs --why: why it stands alone.', 'Write --why "<one reason>".');
  const and = ids.length === 1 ? ids[0] : `${ids.slice(0, -1).join(', ')} and ${ids[ids.length - 1]}`;
  return { ids, log: `Compared with ${and}, and stands alone: ${said.replace(/\.$/, '')}.` };
}
// The meeting a transcript ref is of: its folder.
const meetingOf = (ref, core) => { const p = ref ? core.v2.refs.parse(ref) : null; return p ? p.path.split('/').slice(0, -1).join('/') : ''; };

// A record can say it's team-facing only with a source known to be shared, none private or unknown, and no quote.
function teamFacingWhy(sources, hooks, body, prompts) {
  if (prompts && prompts.length) return 'it cites his prompt, and no prompt goes on a team-facing record';
  const classOf = hooks && typeof hooks.classOf === 'function' ? (r) => { try { return hooks.classOf(r); } catch (e) { return null; } } : () => null;
  if (/^> \[!quote\]/m.test(body || '')) return 'it carries a quote, and no quote goes on a team-facing record';
  if (!sources.length) return 'it has no source known to be shared';
  return sources.map(classOf).every((c) => c === 'shared') ? null : "its sources aren't all known to be shared";
}

module.exports = { need, conceptIn, noConcept, checkNew, stands, fold, meetingOf, teamFacingWhy, addStep, stepFrom, quote, changeStep, stepsLines, stepsWrite, section, given, refused, HEADINGS, FEEDBACK, SECTION_ORDER, STAMPED, STAMPED_HINT, CLOSED };
