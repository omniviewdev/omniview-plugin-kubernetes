import { describe, expect, it } from 'vitest';

import listed from '../../../pkg/plugin/resource/paged_types.json';

import { PAGED_KINDS } from './index';

// Every kind has either a page of the plugin's own, which says Deleting by itself (leaving.ts), or the host draws it and is told where the time is at which it was asked to go. The backend declares that time for every
// type but the ones this list names (pkg/plugin/resource/native_type_presentation.go), so the list has to be the pages.
describe('the list of types that have a page of the plugin\'s own', () => {
  it('is the types of the kinds with pages', () => {
    expect(listed).toEqual(PAGED_KINDS.map(({ type }) => type).sort());
  });
});
