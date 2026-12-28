import { Status } from '@omniviewdev/kit';

import { VALIDITY_ROLES, VALIDITY_WORDS, type ValidityState } from './validity';

/** A validity as a state: the glyph of its role and the word. A certificate that is not valid yet waits to start, which the clock says. */
export function ValidityStatus({ state }: { readonly state: ValidityState }) {
  const role = VALIDITY_ROLES[state];
  return role === 'progress' ? <Status role="progress" queued>{VALIDITY_WORDS[state]}</Status> : <Status role={role}>{VALIDITY_WORDS[state]}</Status>;
}
