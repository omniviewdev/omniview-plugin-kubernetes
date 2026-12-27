import type { Cell, StatusRole, UnitId } from '@omniviewdev/kit';

import type { Ratio, Resolve } from './definition';
import type { ObjectRef } from './detail/overview';
import { namesText } from './fields';
import type { KindStatus } from './status';

// The cells of the closed vocabulary (`definition.ts`), made the way every kind makes them: a count in the code face and grouped, a ratio, a state with its role, an age, and a dash that says
// why where the object states nothing (ch13 D7: never 0, an empty string or a word). A kind's fields are these, applied to what its row holds.

export const none = (reason: string): Cell => ({ kind: 'none', reason });

/** A cell that draws nothing: the row of a table that says nothing in a column (the other mounts of a volume, the verbs a rule does not name). It is the contract's mark of none, not a dash: a dash says a value is missing. */
export const blank: Cell = { kind: 'mark', state: 'none' };

export const mono = (text: string): Cell => ({ kind: 'text', text, mono: true });

/** A text, or a dash that says why where the object states none. `code` draws it in the code face: an address, a port. */
export const textCell = (text: string | undefined, reason: string, code = false): Cell =>
  text === undefined ? none(reason) : { kind: 'text', text, ...(code ? { mono: true as const } : {}) };

/** A reference to another object, drawn as a link when its kind has a page; a dash that says why where there is none. */
export function refCell(ref: ObjectRef | undefined, text: string | undefined, reason: string, resolve: Resolve | undefined, tip?: string): Cell {
  if (ref === undefined || text === undefined) {
    return none(reason);
  }

  const to = resolve?.(ref);
  return { kind: 'ref', text, ...(to === undefined ? {} : { to }), ...(tip === undefined ? {} : { tip }) };
}

/** The first `max` names of a list, how many more there are, and every name in the tip; a dash that says why for a list with no name. */
export function namesCell(names: readonly string[] | undefined, max: number, reason: string, code = false): Cell {
  if (names === undefined || names.length === 0) {
    return none(reason);
  }

  const { text, tip } = namesText(names, max);
  return { kind: 'text', text, ...(code ? { mono: true as const } : {}), ...(tip === undefined ? {} : { tip }) };
}

/** A yes or no as the mock says it (`Cell.text(value === true ? 'Yes' : 'No')`): plain words, never a glyph (K61.1). Undefined is a dash that says why. */
export const flagCell = (value: boolean | undefined, reason: string): Cell => (value === undefined ? none(reason) : { kind: 'text', text: value ? 'Yes' : 'No' });

/** A count as the mock draws a number (`Cell.mono(integerText(value))`): grouped, in the code face. */
export const countCell = (value: number | undefined, reason: string): Cell => (value === undefined ? none(reason) : mono(value.toLocaleString('en-US')));

/** A count over a total, in the code face: `2/3`. */
export const ratioCell = (ratio: Ratio | undefined, reason: string): Cell => (ratio === undefined ? none(reason) : mono(`${ratio.ready}/${ratio.total}`));

/**
 * A ratio that is watched (the mock's `watch`): below the wanted count it is a state of its own, `attention`, with the sentence in its tip, because a Deployment that wants three and
 * has one ready is not a number to read past. At the wanted count (or with none wanted) it is the plain ratio.
 */
export function watchedRatioCell(ratio: Ratio | undefined, reason: string): Cell {
  if (ratio === undefined) {
    return none(reason);
  }

  const text = `${ratio.ready}/${ratio.total}`;
  return ratio.ready < ratio.total ? { kind: 'status', label: text, role: 'attention', tip: `${ratio.ready} of ${ratio.total} ready` } : mono(text);
}

const BOOLEAN_WORD = /^(?:yes|no|true|false)$/i;

/** A state with its role: work that waits to start (`Pending`) is drawn with the clock, work under way with the loader (design 13 SR1; plan E8). No state is a dash that says why. */
export function stateCell(state: { readonly word: string; readonly role: StatusRole; readonly tip?: string | undefined } | undefined, reason: string): Cell {
  if (state === undefined) {
    return none(reason);
  }

  const { word, role, tip } = state;
  // The kit's status draws a bare boolean as plain words and drops its tip (a condition named `Yes` or `False`), so the words keep their message as a text cell.
  if (tip !== undefined && BOOLEAN_WORD.test(word)) {
    return { kind: 'text', text: word, tip };
  }

  return { kind: 'status', label: word, role, ...(role === 'progress' && word === 'Pending' ? { queued: true as const } : {}), ...(tip === undefined ? {} : { tip }) };
}

/** A state: the glyph of its role and the platform's word; a word the table has no role for is plain text, never guessed (SR1). */
export function statusCell(status: KindStatus | undefined, reason: string): Cell {
  if (status === undefined) {
    return none(reason);
  }

  const tip = status.since === undefined ? undefined : `${status.word} since ${new Date(status.since).toLocaleString()}`;
  return status.role === undefined ? { kind: 'text', text: status.word } : stateCell({ word: status.word, role: status.role, tip }, reason);
}

export const ageCell = (createdAt: number | undefined, reason: string): Cell => (createdAt === undefined ? none(reason) : { kind: 'age', at: createdAt });

/** An amount in an SDK unit (`bytes`), said by the kit's `formatUnit`; a dash that says why where the object states none. */
export const quantityCell = (value: number | undefined, unit: UnitId, reason: string): Cell => (value === undefined ? none(reason) : { kind: 'quantity', value, unit });
