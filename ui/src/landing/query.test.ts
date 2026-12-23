import { describe, expect, it } from 'vitest';

import { queryOf, without } from './query';

// The search of the page of all the connections read as terms (`query.ts`): what each form says, which tokens are alternatives, what taking a term out of the text leaves, and that no text is an error.

const read = (text: string) => {
  const { tokens, free } = queryOf(text);
  return { tokens: tokens.map(({ rule: { field, op, value } }) => `${field} ${op} ${value}`), free: free.map(({ text: said }) => said) };
};

describe('the terms of a search', () => {
  it('reads field:value over the facts the folders\' rules read as a token that contains the value (a closed choice: equals), -field:value as its negation, a field in any case and a double quote as what keeps spaces in a value (one never closed runs to the end); all the rest is free text as typed and never an error; the positive tokens of one field are alternatives, any other token a group of its own, and the fields no rule reads are said once each', () => {
    const FREE = ['foo:bar', 'tag:', 'tag:""', ':x', '-', '-prod', '--tag:x', 'status:failed', 'env:prod', 'arn:aws:eks:us-east-1:123456789012:cluster/prod', '"tag:prod"'];
    const table: ReadonlyArray<readonly [string, readonly string[], readonly string[]]> = [
      ['platform:eks region:us-east-1 name:Prod TAG:Prod', ['platform contains eks', 'region contains us-east-1', 'name contains Prod', 'tag contains Prod'], []],
      ['-tag:prod -status:Connected status:"not connected"', ['tag not-contains prod', 'status not-equals connected', 'status equals not connected'], []],
      ['env:Production -ENV:staging environment:testing', ['environment equals production', 'environment not-equals staging', 'environment equals testing'], []],
      ['tag:"team a" -tag:"team b" "east coast" tag:"open end', ['tag contains team a', 'tag not-contains team b', 'tag contains open end'], ['east coast']],
      ['tag:" team a " name:" "', ['tag contains team a'], ['name:']],
      ['foo:bar tag:x  \t a\u00a0b', ['tag contains x'], ['foo:bar', 'a', 'b']],
      ...FREE.map((text) => [text, [], [text.replaceAll('"', '')]] as const),
    ];
    for (const [text, tokens, free] of table) {
      expect(read(text)).toEqual({ tokens, free });
    }

    const said = queryOf('platform:eks region:a platform:gke -platform:aks -tag:x -tag:y platform:kind foo:bar Foo:x -foo:y tag: "baz:quoted"');
    expect(said.groups.map((group) => group.map(({ value }) => value))).toEqual([['eks', 'gke', 'kind'], ['a'], ['aks'], ['x'], ['y']]);
    expect(said.unknownFields).toEqual(['foo', 'Foo']);
    // `env:` is `environment:`: the same field, so that the positive tokens of the two are alternatives, and a value that is none of the closed choices is text of a field that is known.
    expect(queryOf('env:production ENVIRONMENT:staging -env:testing env:prod').groups.map((group) => group.map(({ value }) => value))).toEqual([['production', 'staging'], ['testing']]);
    expect(queryOf('env:prod').unknownFields).toEqual([]);
  });
});

describe('taking terms out of the text', () => {
  const text = ' platform:eks   -tag:"team a"  prod  "east coast" ';
  const { tokens, free } = queryOf(text);

  it('takes out exactly the terms given, quotes and all, keeps the spacing of the rest and closes the gap with one space', () => {
    expect(without(text, [tokens[1]])).toBe('platform:eks prod  "east coast"');
    expect(without(text, free)).toBe('platform:eks   -tag:"team a"');
  });

  it('holds for any text: none throws, and what is left when the tokens are taken out reads as the same free text and no token, and when every term is taken out nothing is left', () => {
    let seed = 7;
    const pick = (count: number) => {
      seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
      return (seed >>> 16) % count;
    };
    const pieces = ['tag:prod', '-region:us-east-1', 'status:connected', 'platform:"eks a"', '-tag:"open', 'foo:bar', 'tag:', '-', '"', 'prod', 'é', "'", ':', '\ud800', ' ', '  ', '\t'];
    for (let round = 0; round < 400; round += 1) {
      const typed = Array.from({ length: pick(10) }, () => pieces[pick(pieces.length)]).join('');
      const said = queryOf(typed);
      const all = [...said.tokens, ...said.free].sort((a, b) => a.start - b.start);
      const rest = queryOf(without(typed, said.tokens));
      expect(rest.tokens).toEqual([]);
      expect(rest.free.map(({ text: kept }) => kept)).toEqual(said.free.map(({ text: kept }) => kept));
      expect(without(typed, all)).toBe('');
    }
  });
});
