import { describe, expect, it } from 'vitest';

import { blank } from '../display';
import { tlsRows } from '../ingresses/detail';
import { ruleRow } from '../networkpolicies/detail';
import { rulesMatrix } from '../roles/matrix';

import { notesFirst, tagsFact } from './overview';
import { firstOf } from './text';

// What a bound says: a list that is cut says how many it left out, in words the reader sees, and never loses the part that restricts (a port, a verb's names).

describe('the first of a list, and how many were left out', () => {
  it('says all of a short list, and the first with the count of the rest for a long one', () => {
    expect(firstOf(['a', 'b'], 3, 'ports')).toBe('a, b');
    expect(firstOf(['a', 'b', 'c', 'd', 'e'], 3, 'ports')).toBe('a, b, c, +2 more ports');
    expect(firstOf(['a', 'b'], 1, 'port', '; ')).toBe('a; +1 more port');
  });
});

describe('a list that is cut', () => {
  const row = (id: string) => ({ id, title: { kind: 'text' as const, text: id } });
  const items = Array.from({ length: 250 }, (_, index) => row(`r${String(index)}`));

  it('says the exact total only of a whole answer, and "at least" when the total is a lower bound', () => {
    const whole = notesFirst([], items, true);
    expect(whole.at(-1)).toMatchObject({ id: 'cap', title: { text: 'Showing 189 of 250' } });
    expect(notesFirst([], items, false).at(-1)).toMatchObject({ id: 'cap', title: { text: 'Showing 189 of at least 250' } });
  });

  it('is not cut at all when it fits', () => {
    expect(notesFirst([row('n')], items.slice(0, 10), true)).toHaveLength(11);
  });
});

describe('the first of a list, in the room of a text', () => {
  it('keeps whole items and the suffix inside 512 units', () => {
    const items = Array.from({ length: 40 }, (_, index) => `${'h'.repeat(60)}${String(index)}`);
    const said = firstOf(items, 40, 'hosts');
    expect(said.length).toBeLessThanOrEqual(512);
    expect(said).toMatch(/, \+\d+ more hosts$/u);
    const kept = said.split(', ').filter((part) => part.startsWith('h')).length;
    expect(kept + Number(/\+(\d+) more/u.exec(said)?.[1])).toBe(40);
  });
});

describe('a label key of 128 units', () => {
  it('is shortened so that the `=""` mark of an empty value survives the host\'s clip', () => {
    const key = 'k'.repeat(128);
    const cell = tagsFact('selector', 'Selector', [{ key, value: '' }])?.cell;
    const text = cell?.kind === 'tags' ? cell.items[0]?.text ?? '' : '';
    expect(text.length).toBeLessThanOrEqual(128);
    expect(text.endsWith('=""')).toBe(true);
    expect(text).toContain('…');
  });
});

describe('a blank cell', () => {
  it('is the contract\'s mark of none, which draws nothing, and not an empty set of tags, which draws a dash', () => {
    expect(blank).toEqual({ kind: 'mark', state: 'none' });
  });
});

describe('a selector', () => {
  it('says a key that holds an empty value in the words of its text, for the host drops an empty value: `app=""` is not `app`', () => {
    const row = tagsFact('selector', 'Selector', [{ key: 'app', value: '' }, { key: 'tier', value: undefined }, { key: 'env', value: 'prod' }]);
    expect(row?.cell).toEqual({ kind: 'tags', items: [{ text: 'app=""' }, { text: 'tier' }, { text: 'env', value: 'prod' }] });
  });
});

describe('the rule of a network policy', () => {
  const port = (n: number) => ({ protocol: 'TCP', port: String(n), endPort: undefined });
  const peer = (n: number) => ({ kind: 'range' as const, cidr: `10.0.${String(n)}.0/24`, except: [] });

  it('says every port of a short rule and, for a long one, the first and how many more: a port restriction is never lost without a word', () => {
    const many = Array.from({ length: 40 }, (_, index) => port(8000 + index));
    const row = ruleRow({ peers: [], ports: many }, 0, 'from');
    expect(row.detail).toContain('TCP 8000');
    expect(row.detail).toMatch(/\+\d+ more ports$/u);
    const kept = Number(/TCP 80\d\d/gu.exec('') ?? 0) + (row.detail?.match(/TCP \d+/gu)?.length ?? 0);
    expect(kept + Number(/\+(\d+) more ports$/u.exec(row.detail ?? '')?.[1])).toBe(40);
    expect(ruleRow({ peers: [], ports: [port(80)] }, 0, 'from').detail).toBe('On TCP 80');
  });

  it('says the first peers and how many more, in the title', () => {
    const row = ruleRow({ peers: Array.from({ length: 20 }, (_, index) => peer(index)), ports: [] }, 0, 'to');
    expect(row.title).toMatchObject({ kind: 'text', text: expect.stringMatching(/^To 10\.0\.0\.0\/24; .*\+\d+ more peers$/u) });
  });
});

describe('the hosts of a TLS entry', () => {
  it('says the first hosts and how many more', () => {
    const hosts = Array.from({ length: 30 }, (_, index) => `h${String(index)}.example.com`);
    const [row] = tlsRows([{ hosts, secretName: 's' }], 'shop');
    expect(row?.detail).toMatch(/^h0\.example\.com, .*\+\d+ more hosts$/u);
  });
});

describe('the names a verb is limited to', () => {
  it('keep the some mark and say how many names the tip leaves out', () => {
    const names = Array.from({ length: 60 }, (_, index) => `secret-${String(index).padStart(3, '0')}`);
    const matrix = rulesMatrix([{ apiGroups: [''], resources: ['secrets'], verbs: ['get'], resourceNames: names }]);
    const row = matrix?.rows[0];
    const cell = row === undefined ? undefined : matrix?.columns.find((column) => column.id === 'get')?.cell(row);
    expect(cell).toMatchObject({ kind: 'mark', state: 'some' });
    const tip = cell?.kind === 'mark' ? cell.tip ?? '' : '';
    expect(tip.length).toBeLessThanOrEqual(512);
    expect(tip).toContain('secret-000');
    expect(tip).toMatch(/\+\d+ more names$/u);
  });
});
