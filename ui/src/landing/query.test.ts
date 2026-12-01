import { describe, expect, it } from 'vitest';

import { queryOf, without } from './query';

// The search of the page of all the connections read as terms (`query.ts`): what each form says, what taking a term out of the text leaves, and that no text is an error.

/** What a text says, in short: each token as `field op value`, and the free text. */
const read = (text: string) => {
  const { tokens, free } = queryOf(text);
  return { tokens: tokens.map(({ rule: { field, op, value } }) => `${field} ${op} ${value}`), free: free.map(({ text: said }) => said) };
};

describe('the terms of a search', () => {
  it('reads field:value over the facts the folders\' rules read as a token that contains the value (a closed choice: equals), -field:value as its negation, a field in any case, and a double quote as what keeps spaces in a value; a quote never closed runs to the end', () => {
    expect(read('platform:eks region:us-east-1 name:Prod TAG:Prod')).toEqual({ tokens: ['platform contains eks', 'region contains us-east-1', 'name contains Prod', 'tag contains Prod'], free: [] });
    expect(read('-tag:prod -status:Connected status:"not connected"')).toEqual({ tokens: ['tag not-contains prod', 'status not-equals connected', 'status equals not connected'], free: [] });
    expect(read('tag:"team a" -tag:"team b" "east coast" tag:"open end')).toEqual({ tokens: ['tag contains team a', 'tag not-contains team b', 'tag contains open end'], free: ['east coast'] });
    expect(read('tag:" team a " name:" "')).toEqual({ tokens: ['tag contains team a'], free: ['name:'] });
  });

  it('reads all the rest as free text, as typed and never as an error: an unknown field, an empty value, a value no rule could hold, a minus with no field, a quoted field, and the words of a context\'s ARN', () => {
    for (const text of ['foo:bar', 'tag:', 'tag:""', ':x', '-', '-prod', '--tag:x', 'status:failed', 'arn:aws:eks:us-east-1:123456789012:cluster/prod', '"tag:prod"']) {
      expect(read(text)).toEqual({ tokens: [], free: [text.replaceAll('"', '')] });
    }

    expect(read('foo:bar tag:x  \t a\u00a0b')).toEqual({ tokens: ['tag contains x'], free: ['foo:bar', 'a', 'b'] });
    expect(read(' \t ')).toEqual({ tokens: [], free: [] });

    // The names before a colon that no rule reads are said, once each and as typed; a field a rule reads with no value is not one of them, and a quoted term is only text.
    expect(queryOf('foo:bar Foo:x -foo:y tag:z tag: arn:aws "baz:quoted"').unknownFields).toEqual(['foo', 'Foo', 'arn']);
  });
});

describe('taking terms out of the text', () => {
  const text = ' platform:eks   -tag:"team a"  prod  "east coast" ';
  const { tokens, free } = queryOf(text);

  it('takes out exactly the terms given, quotes and all, keeps the spacing of the rest and closes the gap with one space', () => {
    expect(without(text, [tokens[1]])).toBe('platform:eks prod  "east coast"');
    expect(without(text, [tokens[0]])).toBe('-tag:"team a"  prod  "east coast"');
    expect(without(text, free)).toBe('platform:eks   -tag:"team a"');
    expect(without(text, [...tokens, ...free].sort((a, b) => a.start - b.start))).toBe('');
  });

  it('holds for any text: none throws; the terms it is made of read back one by one as they were; what is left when the tokens are taken out reads as the same free text and no token; and when every term is taken out nothing is left', () => {
    let seed = 7;
    const pick = (count: number) => {
      seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
      return (seed >>> 16) % count;
    };
    const pieces = ['tag:prod', '-region:us-east-1', 'status:connected', 'platform:"eks a"', '-tag:"open', 'foo:bar', 'tag:', '-', '"', 'prod', 'é', "'", ':', '\ud800'];
    const gaps = [' ', '  ', '\t', ''];
    for (let round = 0; round < 400; round += 1) {
      const typed = Array.from({ length: pick(8) }, () => `${pieces[pick(pieces.length)]}${gaps[pick(gaps.length)]}`).join('');
      const said = queryOf(typed);
      const all = [...said.tokens, ...said.free].sort((a, b) => a.start - b.start);
      for (const term of all) {
        const alone = queryOf(typed.slice(term.start, term.end));
        const there = { ...term, start: 0, end: term.end - term.start };
        expect([alone.tokens, alone.free]).toEqual('rule' in term ? [[there], []] : [[], [there]]);
      }

      const rest = queryOf(without(typed, said.tokens));
      expect(rest.tokens).toEqual([]);
      expect(rest.free.map(({ text: kept }) => kept)).toEqual(said.free.map(({ text: kept }) => kept));
      expect(without(typed, all)).toBe('');
    }
  });
});
