import { LinkProvider, type DataTableColumn } from '@omniviewdev/kit';
import type { FilterListPageV1 } from '@omniviewdev/runtime/ui/pages/v1';
import type { HostRecord } from '@omniviewdev/runtime/ui/v2';
import { cleanup, render } from '@testing-library/react';

import { nothingAsked, unnamedReads, watched } from './bodyReads';
import type { ListRecords } from './list';
import { cut } from './objects.testing';

// Test support only: whether the host can draw a page's list from records alone, as the page says (`records`). It knows no kind, so that it can move to the runtime's test kit as it is.

/** A runtime whose hooks and calls throw: a cell or a row that asks for data has none in a list over several connections. */
export function noData<T extends object>(runtime: T): T {
  return Object.fromEntries(
    Object.entries(runtime).map(([name, member]) => [
      name,
      typeof member === 'function' && /^(?:use|call|run|fetch|open|read)[A-Z]/.test(name)
        ? () => { throw new Error(`${name} asks the runtime for data`); }
        : member as unknown,
    ]),
  ) as T;
}

type Page<TRow> = Pick<FilterListPageV1<TRow>, 'definition'> & { readonly records?: ListRecords<TRow> };

/** What a person sees and finds of a row: each cell as it is drawn, what it sorts by, the search, the label, each filter and the page the row opens. */
type Seen = { readonly cells: ReadonlyMap<string, { readonly html: string; readonly text: string }>; readonly rest: ReadonlyMap<string, string> };

/** Where a link goes is part of what a person sees. The host gives each row the links of its own connection. */
const LINKS = { hrefOf: (target: unknown) => `#${encodeURIComponent(JSON.stringify(target))}`, onOpen: () => undefined };

const said = (value: unknown): string => JSON.stringify(value) ?? 'undefined';

function see<TRow>({ definition }: Page<TRow>, columns: ReadonlyArray<DataTableColumn<TRow>>, row: TRow): Seen {
  const mounted = render(
    <LinkProvider handler={LINKS}>{columns.map((column) => <div key={column.id} data-column={column.id}>{column.cell(row)}</div>)}</LinkProvider>,
  );
  const cells = new Map([...mounted.container.querySelectorAll(':scope > [data-column]')].map((cell) => [
    (cell as HTMLElement).dataset.column ?? '',
    // React numbers the ids that it makes.
    { html: cell.innerHTML.replaceAll(/_r_[\da-z]+_/g, '_'), text: cell.textContent },
  ]));
  cleanup();
  const rest = new Map<string, string>();
  for (const column of columns) {
    rest.set(`what ${column.id} sorts by`, said('sortKey' in column ? column.sortKey?.(row) : undefined));
  }

  rest.set('the search', said(definition.searchText(row)));
  rest.set('the label', said(definition.rowLabel?.(row)));
  rest.set('the page of a row', said(definition.rowDetail?.(row)));
  for (const field of definition.filters.fields) {
    rest.set(`the filter ${field.id}`, said(field.kind === 'keyed' ? [...(field.keys(row)?.names ?? [])].map((name) => [name, field.read(row, name)]) : field.read(row)));
  }

  return { cells, rest };
}

const DASH = /^[\u2010-\u2015-]?$/;

/**
 * What keeps the host from drawing the page's list from `records` alone, in words: nothing when it can. `objects` are records as an API served them, with whole bodies; the caller holds the clock and mocks the runtime with `noData`.
 * What no object shows is `not proven`: give an object that does, or waive it by its id, in the test, where it is seen.
 */
export function checkListRecords<TRow>(page: Page<TRow>, objects: readonly HostRecord[], notProven: readonly string[] = []): readonly string[] {
  const { definition, records } = page;
  if (records === undefined) {
    return ['the page has no records'];
  }

  const faults = new Set<string>();
  const columns = records.columns.flatMap((id) => definition.columns.find((column) => column.id === id) ?? []);
  for (const id of records.columns) {
    if (!columns.some((column) => column.id === id)) {
      faults.add(`the definition has no column ${id}`);
    }
  }

  const asked = nothingAsked();
  const blank = new Set(records.columns);
  const unmatched = new Set(definition.filters.fields.flatMap((field) => (field.kind === 'choice' ? field.options.map(({ value }) => `${field.id}:${value}`) : [])));
  const withBody = (record: HostRecord, body: unknown): HostRecord => ({ ...record, record: { ...record.record, body: body as HostRecord['record']['body'] } });
  for (const whole of objects) {
    const { body } = whole.record;
    try {
      see(page, columns, records.row(withBody(whole, watched(body, asked))));
      const seen = see(page, columns, records.row(whole));
      const sent = withBody(whole, cut(body, records.reads));
      const fromCut = see(page, columns, records.row(sent));
      for (const [id, { html, text }] of seen.cells) {
        if (fromCut.cells.get(id)?.html !== html) {
          faults.add(`the cell ${id} is another from the fields that are sent`);
        }

        if (!DASH.test(text.trim())) {
          blank.delete(id);
        }
      }

      for (const [what, value] of seen.rest) {
        if (fromCut.rest.get(what) !== value) {
          faults.add(`${what} is another from the fields that are sent`);
        }
      }

      const elsewhere = records.row({ ...whole, key: `${whole.key}:elsewhere`, addressKey: `${whole.addressKey}:elsewhere`, route: { ...whole.route, connection: 'another' } });
      if (said({ ...elsewhere, key: '' }) !== said({ ...records.row(whole), key: '' })) {
        faults.add('a row is another in another connection');
      }

      for (const field of definition.filters.fields) {
        if (field.kind === 'choice') {
          unmatched.delete(`${field.id}:${String(field.read(records.row(whole)))}`);
        }
      }
    } catch (error) {
      cleanup();
      faults.add(error instanceof Error ? error.message : String(error));
    }
  }

  for (const pointer of unnamedReads(asked, records.reads)) {
    faults.add(`reads ${pointer}, which "reads" does not name`);
  }

  const open = [...blank, ...unmatched];
  return [
    ...faults,
    ...open.filter((id) => !notProven.includes(id)).map((id) => `not proven: ${id}`),
    ...notProven.filter((id) => !open.includes(id)).map((id) => `proven, and need not be waived: ${id}`),
  ];
}
