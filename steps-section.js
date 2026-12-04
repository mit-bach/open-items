'use strict';
/*
 * An open item's "## Steps" section, rendered from its steps property (Work Journal's form, 2026-11-25). Pure: the
 * property is the record, and this is how it reads in the note. Every write of a record renders it again.
 */

const MARK = { done: '☑' };
const OPEN = '☐';
const CLOSED = new Set(['done', 'dropped']);
const NONE = 'No steps yet.';

/**
 * The section's lines for steps as the core parses them. you: the name his own steps carry. Days are whole, so the
 * lines are the same whenever they're rendered (Work Journal, 2026-11-25).
 */
function renderSteps(steps, { you = 'Dom' } = {}) {
  if (!steps.length) return [NONE];
  const byId = new Map(steps.map((s) => [s.id, s]));
  const name = (n) => (n === you ? 'you' : n);
  const line = (s) => {
    // Who it's to is said whatever the step's state (Work Journal, 2026-11-25): "ask them" without it reads as his own.
    const people = s.who.map(name).join(', ') + (s.to.length ? ` → ${s.to.map(name).join(', ')}` : '');
    const moved = s.moved;
    const parts = [s.id, `**${people}**`, s.what];
    if (s.state === 'done' || s.state === 'sent') parts.push(moved ? `${s.state} ${moved}` : s.state);
    else if (s.state === 'doing') parts.push(moved ? `moving since ${moved}` : 'doing');
    else if (s.state === 'scheduled') parts.push(`scheduled ${s.by}`.trim());
    const held = CLOSED.has(s.state) ? [] : s.after.filter((a) => { const b = byId.get(a); return !b || !CLOSED.has(b.state); });
    if (held.length) parts.push(`blocked by ${held.join(', ')}`);
    if (s.by && !CLOSED.has(s.state) && s.state !== 'scheduled') parts.push(`by ${s.by}`);
    const text = parts.join(' · ');
    // A dropped step has no box (an empty one reads as still to do) and is struck through; its own ~~ can't end the
    // strike early.
    return s.state === 'dropped' ? `- ~~${text.replace(/~/g, '\\~')}~~${moved ? ` · dropped ${moved}` : ''}` : `- ${MARK[s.state] || OPEN} ${text}`;
  };
  return [...steps.filter((s) => s.state !== 'dropped'), ...steps.filter((s) => s.state === 'dropped')].map(line);
}

module.exports = { renderSteps, NONE };
