import type { DataViewState } from '@omniviewdev/kit';

import { plural } from './views/words';

// How much is known of what a page counts. A number without a word beside it, and every `No …`, says that all of it is known. So both are made here and nowhere else.

/** `partly`: something is missing, or what is there is not of now. `unread`: nobody answered. `denied`: the person may not see it. */
export type Grasp = 'known' | 'partly' | 'reading' | 'unread' | 'denied';

/** Of several parts together: what is known of the whole. Nobody asked is nobody who answered. */
export function graspOf(parts: readonly Grasp[]): Grasp {
  const [first] = parts;
  if (first === undefined) return 'unread';
  if (parts.every(part => part === first)) return first;
  return parts.includes('reading') ? 'reading' : parts.includes('known') || parts.includes('partly') ? 'partly' : 'unread';
}
/** What is missing, in place of a number or of a list. */
const missing = { partly: 'Not known', reading: 'Loading…', unread: 'Not known', denied: 'No access' } as const;
/** `59 releases`, `59 releases known`, or why there is no number. None is told only where all is known. */
export function countWord(grasp: Grasp, count: number, one: string, many?: string): string {
  return grasp === 'known' ? plural(count, one, many) : count > 0 ? `${plural(count, one, many)} known` : missing[grasp];
}
const silence = { partly: 'Incomplete answer', unread: 'No answer', denied: 'No access' } as const;
/** What stands where a list has no row. `none` is said only where all is known, and what leads to the rest where it is not. */
export function emptyState(grasp: Grasp, none: Extract<DataViewState, { kind: 'empty' }>, rest?: Extract<DataViewState, { kind: 'empty' }>['action']): DataViewState {
  return grasp === 'known' ? none : grasp === 'reading' ? { kind: 'loading' } : { kind: 'empty', title: silence[grasp], action: rest };
}
