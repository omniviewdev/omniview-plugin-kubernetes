import type { ActionOutcome } from '@omniviewdev/runtime/ui/v2';

// What a save that did not go well says, the same for every save of this plugin (the YAML editor's and the data tab's).

const NOTHING_WRITTEN: Readonly<Record<string, true>> = { CONFIRMATION_UNAVAILABLE: true, CONFLICT: true, DECLINED: true, FORBIDDEN: true, INVALID_REQUEST: true, NOT_FOUND: true, RESOURCE_LIMIT: true, UNAUTHORIZED: true, UNSUPPORTED: true };

type Failed = Extract<ActionOutcome, { readonly status: 'error' }>;

/** Whether the sentence of an error says that nobody knows how the write ended (`editorSafeError`). The window is given no mark of that, and the class can be one of a refusal. */
export const saysUnknown = (message: string): boolean => message.startsWith('It is not known whether');

/** Whether an `error` outcome says that nothing was written. Of any other, what the cluster holds is not known. */
export const saysNothingWritten = (outcome: Failed): boolean => Object.hasOwn(NOTHING_WRITTEN, outcome.code) && !saysUnknown(outcome.message);

export const NOT_CONFIRMED = 'Save not confirmed';
export const MAY_BE_SAVED = 'It may have been saved.';
export const NOT_PERMITTED = 'You may not update this';

/** Whether a save was not run because permission was refused before anything was sent, so that nobody was asked. A host that predates the code says `denied` alone. */
export const lacksPermission = (outcome: ActionOutcome): boolean => outcome.status === 'denied' && 'code' in outcome && (outcome.code as string | undefined) === 'FORBIDDEN';
