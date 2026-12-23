import { describe, expect, it } from 'vitest';

import { hostRecord } from '../testing';

import { facts, listOf, momentFact, overviewModel, presentSections, refFact, runningFact, tagsFact, textFact, card, type KindOverview } from './overview';

// The data a kind's page is made of, and the small builders a kind writes it with: a fact that has nothing to say is not a fact, so the Details card never draws an empty row.

const EMPTY: KindOverview = { state: undefined, createdAt: undefined, details: [], conditions: [], labels: [], annotations: [] };

describe('textFact', () => {
  it('is a row with its text, in the code face or with its whole in the tip when asked', () => {
    expect(textFact('ip', 'Cluster IP', '10.96.0.1', { mono: true })).toEqual({ id: 'ip', label: 'Cluster IP', cell: { kind: 'text', text: '10.96.0.1', mono: true } });
    expect(textFact('cause', 'Change cause', 'rollout', { tip: 'rollout the new image', wide: true })).toEqual({
      id: 'cause',
      label: 'Change cause',
      cell: { kind: 'text', text: 'rollout', tip: 'rollout the new image' },
      wide: true,
    });
  });

  it('is nothing for text that is missing or empty: the object does not say, so no row says so', () => {
    expect(textFact('a', 'A', undefined)).toBeUndefined();
    expect(textFact('a', 'A', '')).toBeUndefined();
  });
});

describe('tagsFact', () => {
  it('is a row of chips, and nothing for none', () => {
    expect(tagsFact('selector', 'Selector', [{ key: 'app', value: 'cart-api' }], { wide: true })).toEqual({ id: 'selector', label: 'Selector', cell: { kind: 'tags', items: [{ text: 'app', value: 'cart-api' }] }, wide: true });
    expect(tagsFact('selector', 'Selector', [])).toBeUndefined();
  });
});

describe('refFact', () => {
  it('is a row that names another object, with the words it is drawn with', () => {
    expect(refFact('owner', 'Owner', { kind: 'CronJob', name: 'nightly', namespace: 'batch' })).toEqual({ id: 'owner', label: 'Owner', cell: { kind: 'ref', text: 'CronJob nightly' } });
    expect(refFact('sa', 'Service account', { kind: 'ServiceAccount', name: 'builder', namespace: 'ci' }, { text: 'builder' })?.cell).toEqual({ kind: 'ref', text: 'builder' });
  });

  it('is a link where the plugin has a page for the kind, and plain text where it has none: the resolver is asked for the object and its answer is the cell\'s destination', () => {
    const resolve = (ref: { readonly kind: string; readonly name: string }) => (ref.kind === 'CronJob' ? { page: 'cronjob', params: { name: ref.name } } : undefined);
    expect(refFact('owner', 'Owner', { kind: 'CronJob', name: 'nightly', namespace: 'batch' }, { resolve })?.cell).toEqual({ kind: 'ref', text: 'CronJob nightly', to: { page: 'cronjob', params: { name: 'nightly' } } });
    expect(refFact('sa', 'Service account', { kind: 'ServiceAccount', name: 'builder' }, { resolve })?.cell).toEqual({ kind: 'ref', text: 'ServiceAccount builder' });
  });

  it('is nothing for an object that is not named', () => {
    expect(refFact('owner', 'Owner', undefined)).toBeUndefined();
  });
});

describe('momentFact and runningFact', () => {
  it('are rows with an instant, which the view keeps current', () => {
    expect(momentFact('last', 'Last schedule', Date.UTC(2026, 10, 20))).toEqual({ id: 'last', label: 'Last schedule', cell: { kind: 'age', at: Date.UTC(2026, 10, 20) } });
    expect(runningFact('duration', 'Duration', Date.UTC(2026, 10, 20))).toEqual({ id: 'duration', label: 'Duration', cell: { kind: 'elapsed', since: Date.UTC(2026, 10, 20) } });
  });

  it('are nothing for an instant the object does not state', () => {
    expect(momentFact('last', 'Last schedule', undefined)).toBeUndefined();
    expect(runningFact('duration', 'Duration', undefined)).toBeUndefined();
  });
});

describe('facts', () => {
  it('keeps the rows that exist, in the order given', () => {
    const rows = facts(textFact('a', 'A', 'x'), undefined, textFact('b', 'B', 'y'), textFact('c', 'C', undefined));
    expect(rows.map((row) => row.id)).toEqual(['a', 'b']);
  });
});

describe('card and listOf', () => {
  it('make the contract\'s sections: a card is a key-value section beside the Details, a list is counted by its rows unless it says another count or none', () => {
    const rows = [{ id: 'a', title: { kind: 'text' as const, text: 'A' } }, { id: 'b', title: { kind: 'text' as const, text: 'B' } }];
    expect(card('c', 'Card', [textFact('r', 'R', 'x')], { columns: 2 })).toMatchObject({ kind: 'kv', id: 'c', title: 'Card', columns: 2, placement: 'main', priority: 20 });
    expect(card('c', 'Card', [undefined])).toBeUndefined();
    expect(listOf('l', 'List', rows)).toMatchObject({ kind: 'list', count: 2, priority: 50 });
    expect(listOf('l', 'List', rows, { count: 9 })?.count).toBe(9);
    expect(listOf('l', 'List', rows, { count: null })).not.toHaveProperty('count');
    expect(listOf('l', 'List', [])).toBeUndefined();
    expect(presentSections(card('c', 'Card', [textFact('r', 'R', 'x')]), undefined, listOf('l', 'List', rows))?.map((section) => section.id)).toEqual(['c', 'l']);
  });
});

describe('overviewModel: one overview per record, built once', () => {
  it('gives the same overview for the same record, and builds it once', () => {
    let built = 0;
    const model = overviewModel(() => {
      built += 1;
      return EMPTY;
    });
    const record = hostRecord({ metadata: { name: 'a', namespace: 'n' } });

    expect(model(record)).toBe(model(record));
    expect(built).toBe(1);
  });

  it('builds again for another resolver, which is a different answer to where a page is, and keeps what it built for the same one', () => {
    let built = 0;
    const model = overviewModel(() => {
      built += 1;
      return { ...EMPTY };
    });
    const record = hostRecord({ metadata: { name: 'a', namespace: 'n' } });
    const resolve = () => undefined;

    expect(model(record, resolve)).toBe(model(record, resolve));
    expect(model(record)).not.toBe(model(record, resolve));
    expect(built).toBe(3);
  });

  it('builds another for another record, even one of the same object: a live update hands the page a new record, and the page reads it again', () => {
    let built = 0;
    const model = overviewModel(() => {
      built += 1;
      return { ...EMPTY };
    });
    const object = { metadata: { name: 'a', namespace: 'n' } };
    const first = hostRecord(object);
    const second = hostRecord(object);

    expect(model(first)).not.toBe(model(second));
    expect(built).toBe(2);
  });
});
