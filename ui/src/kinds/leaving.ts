import { member, text } from './object';
import type { KindStatus } from './status';

// An object that was asked to go stays until its finalizers, its drain or its grace time let it, and what its report says meanwhile ("Ready") is of an object that is leaving. So every kind that says no word of its own
// for this says `Deleting` over its state. The word is about the object and is never what a sum is made from: whether a Node is ready, how long a Job took and what has failed are read from what the object reports (`reportOf`).

export const DELETING = 'Deleting';

/** How long an object may take to go before it is a warning: what the check of a Pod that does not go away gives (`checks/workloads.yaml`, `pod.stuck-terminating`). */
export const STUCK_LEAVING_MS = 5 * 60_000;

/** When an object was asked to go, or nothing for one that was not. */
export function leavingSince(body: unknown): number | undefined {
  const at = Date.parse(text(member(member(body, 'metadata'), 'deletionTimestamp')) ?? '');
  return Number.isNaN(at) ? undefined : at;
}

export const leavingStatus = (since: number, now: number): KindStatus => ({ word: DELETING, role: now - since > STUCK_LEAVING_MS ? 'attention' : 'info', since });

/** The state the object reports of itself, under the word of its deletion. */
export const reportOf = (row: { readonly status?: KindStatus | undefined; readonly reported?: KindStatus | undefined; readonly leaving?: number | undefined }): KindStatus | undefined => (row.leaving === undefined ? row.status : row.reported);

/** The choice a status filter has for it, the id it is read as, and what a filter has to be sent of an object to tell. */
export const DELETING_CHOICE = 'deleting';
export const deletingOption = { value: DELETING_CHOICE, label: DELETING, visual: { role: 'info' } } as const;
export const DELETION_PATH = '/metadata/deletionTimestamp';
