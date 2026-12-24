import { describe, expect, it } from 'vitest';

import { contributionV1 } from '../entry';

import { typeKeyOf } from './definition';

import { KINDS } from './index';

// Every kind the plugin lists has a page of one object with the Editor tab, which holds its YAML. A kind added later gets it from the generic page; one that cannot have it is named here with the reason.
const WITHOUT_YAML: Readonly<Record<string, string>> = {
  Secret: 'Its record holds no value, and the editor needs the whole object.',
};

const tabsOf = new Map<string, readonly string[]>(Object.values(contributionV1.pages).flatMap((page) => (
  page.kind === 'detail' ? [[page.resourceType, page.definition.tabs.map((tab) => tab.id)] as const] : []
)));

describe('the YAML of every kind', () => {
  it('is on the page of one object of every kind that is not on the short list', () => {
    const without = KINDS.filter((kind) => !(tabsOf.get(typeKeyOf(kind))?.includes('editor') ?? false)).map(({ kind }) => kind);
    expect(without).toEqual(Object.keys(WITHOUT_YAML));
  });
});
